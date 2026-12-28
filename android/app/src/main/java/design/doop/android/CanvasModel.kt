package design.doop.android

import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import okhttp3.*
import okio.ByteString
import okio.utf8Size
import org.json.JSONObject
import java.util.UUID

private const val JOIN_TIMEOUT_MS = 12_000L
private const val INITIAL_RETRY_MS = 2_000L
private const val MAX_RETRY_MS = 30_000L
private const val CANVAS_NOT_FOUND = "This canvas no longer exists."
internal val maxEventBytes =
    (Runtime.getRuntime().maxMemory() / 16).coerceAtMost(64L * 1024 * 1024).toInt()

class CanvasModel(val id:String,val client:DoopClient,private val userName:String,parent:CoroutineScope) {
    private val scope=CoroutineScope(parent.coroutineContext+SupervisorJob(parent.coroutineContext[Job]))
    var board by mutableStateOf<Board?>(null);private set
    var tasks by mutableStateOf<List<JSONObject>>(emptyList());private set
    var comments by mutableStateOf<List<JSONObject>>(emptyList());private set
    var presences by mutableStateOf<List<JSONObject>>(emptyList());private set
    var streams by mutableStateOf<Map<String,JSONObject>>(emptyMap());private set
    var activePage by mutableStateOf("$id:page1");private set
    var selectedId by mutableStateOf<String?>(null);private set
    var element by mutableStateOf<ElementSelection?>(null)
    var connected by mutableStateOf(false);private set
    var connecting by mutableStateOf(false);private set
    var connectionError by mutableStateOf<String?>(null);private set
    var error by mutableStateOf<String?>(null)
    var previewError by mutableStateOf<String?>(null)
    internal var closedReason by mutableStateOf<String?>(null)
        private set
    var busy by mutableStateOf(false);private set
    internal var selectionBusy by mutableStateOf(false)
        private set
    internal val checkingElement get() = element != null && selected?.content == FrameContent.Pending
    var viewportCommand by mutableIntStateOf(0)
    var modelAccount by mutableStateOf(JSONObject());private set
    private var history by mutableStateOf<List<Undo>>(emptyList())
    private data class Undo(val type:String,val frameId:String,val body:JSONObject,val expectedUpdatedAt:Long)
    private var socket:WebSocket?=null
    private var generation=0
    private var active=false
    internal var waitingForRetry by mutableStateOf(false)
        private set
    private var reconnect:Job?=null
    private var joinTimeout:Job?=null
    private var accountRefresh:Job?=null
    private var retryDelay=INITIAL_RETRY_MS
    private var slowJoin = false
    private val clientId="android-${UUID.randomUUID()}"
    internal var inspector by mutableStateOf<InspectorTarget?>(null)
    internal val prompt = TextFieldState()
    internal var references by mutableStateOf(listOf<String>())
    internal var assignment by mutableStateOf<String?>(null)
    internal var sendingPrompt by mutableStateOf(false)
    private enum class PromptScope { Selection, Canvas, NeedsConfirmation }
    private var promptScope by mutableStateOf(PromptScope.Selection)
    internal val promptUsesSelection get() = promptScope == PromptScope.Selection
    internal val promptTargetChanged get() = promptScope == PromptScope.NeedsConfirmation
    internal fun askAboutCanvas() {
        promptScope = PromptScope.Canvas
    }
    internal fun useCurrentPromptTarget() {
        promptScope = PromptScope.Selection
    }

    private data class CommentTarget(val page: String, val frame: String?, val selector: String?)
    private data class CommentDraft(val target: CommentTarget, val text: String)
    private val commentTarget get() = CommentTarget(activePage, selectedId, element?.selector)
    private var draft by mutableStateOf<CommentDraft?>(null)
    internal val commentTargetChanged get() = draft?.let { it.target != commentTarget } == true
    internal var commentDraft: String
        get() = draft?.text.orEmpty()
        set(value) {
            draft = if (value.isEmpty()) null else CommentDraft(draft?.target ?: commentTarget, value)
        }
    internal fun useCurrentCommentTarget() {
        draft = draft?.copy(target = commentTarget)
    }
    internal suspend fun postDraft() {
        val pending = draft ?: return
        if (pending.text.isBlank() || commentTargetChanged) return
        comment(pending.text, selected, element)
        if (draft === pending) draft = null
    }

    internal var postingComment by mutableStateOf(false)
    private val pendingMoves=mutableMapOf<String,Pair<Float,Float>>()
    private var paged = false
    private var viewport: Viewport? = null
    private var wanted = emptyList<String>()
    private var viewJob: Job? = null
    private var viewGeneration = 0

    private fun cancelViews() {
        viewGeneration++
        viewJob?.cancel()
        viewJob = null
    }

    internal fun showViewport(next: Viewport) {
        if (next.page != activePage || next == viewport) return
        viewport = next
        refreshViews()
    }

    internal fun retryViews() {
        if (!paged) return
        board = board?.let { b ->
            b.copy(frames = b.frames.map { if (it.content == FrameContent.Failed) it.withoutView() else it })
        }
        refreshViews(force = true)
    }

    private fun refreshViews(force: Boolean = false) {
        if (!paged || !connected) return
        val priority = viewPriority(pageFrames, selectedId, viewport?.takeIf { it.page == activePage })
        if (!force && priority == wanted) return
        wanted = priority
        cancelViews()
        val run = viewGeneration
        viewJob = scope.launch {
            // Coalesce a pinch, page change or burst of room notifications.
            delay(60)
            try {
                var misses = 0
                while (isActive && viewGeneration == run) {
                    val initial = board ?: return@launch
                    val window = viewWindow(initial.frames, priority)
                    if (initial.frames != window.frames) board = initial.copy(frames = window.frames)
                    if (window.pending.isEmpty()) return@launch
                    val items = withContext(Dispatchers.IO) {
                        readViews(client.json(viewPath(id, window.pending)), window.pending)
                    }
                    if (viewGeneration != run) return@launch
                    val current = board ?: return@launch
                    val next = current.frames.map { f -> items[f.id]?.let(f::withView) ?: f }
                    if (next == current.frames) {
                        // The actor can be ahead of the room. Wait briefly for metadata.
                        if (++misses < 3) { delay(150); continue }
                        throw IllegalStateException("Frame changed while loading")
                    }
                    misses = 0
                    board = current.copy(frames = next)
                    if (next.any { it.id in items && it.content == FrameContent.Failed })
                        previewError = "Some frame previews are unavailable."
                    reconcile()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (run == viewGeneration) previewError = "Couldn’t load frame previews."
            }
        }
    }

    val pages get()=board?.pages ?: listOf(Page("$id:page1","Page 1"))
    val pageFrames get()=board?.let { b -> b.frames.filter { b.pageOf(it)==activePage } } ?: emptyList()
    val selected get()=pageFrames.find { it.id==selectedId }
    private var role by mutableStateOf<String?>(null)
    internal val hasEditAccess get() = role == "edit"
    internal val hasCommentAccess get() = hasEditAccess || role == "comment"
    internal val canComment get() = connected && hasCommentAccess
    val canEdit get() = connected && hasEditAccess && !busy
    val hasHistory get()=history.isNotEmpty()
    val canUndo get()=canEdit && hasHistory
    val pageComments get():List<JSONObject> {
        val ids=pageFrames.map { it.id }.toSet()
        val roots=comments.filter { it.string("parentId")==null && (it.string("frameId")?.let(ids::contains) ?: (it.string("pageId")==activePage)) }.map { it.getString("id") }.toSet()
        return comments.filter { (it.string("parentId") ?: it.getString("id")) in roots }
    }
    internal fun runSelectionAction(actionScope: CoroutineScope = scope, block: suspend () -> Unit) {
        if (selectionBusy) return
        selectionBusy = true
        // Enter try before a rotation can cancel a queued copy or export.
        actionScope.launch(start = CoroutineStart.UNDISPATCHED) {
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message
            } finally {
                selectionBusy = false
            }
        }
    }

    fun action(block:suspend ()->Unit) { scope.launch { try { block() } catch(e:CancellationException) { throw e } catch(e:Exception) { error=e.message } } }
    fun start() {
        if(active || waitingForRetry || !scope.isActive) return
        active=true
        retryDelay=INITIAL_RETRY_MS
        connectionError=null
        connect()
    }
    fun stop() {
        active=false
        reconnect?.cancel()
        reconnect=null
        disconnect()
        paged=false
        wanted=emptyList()
    }
    fun retryConnection() {
        if (connecting) return
        stop()
        waitingForRetry=false
        start()
    }
    private fun waitForRetry(message:String) {
        stop()
        waitingForRetry=true
        connectionError=message
    }
    fun dispose() { stop();scope.cancel() }
    private fun disconnect() {
        cancelViews()
        generation++
        joinTimeout?.cancel()
        joinTimeout=null
        accountRefresh?.cancel()
        accountRefresh=null
        val previous=socket
        socket=null
        connected=false
        connecting=false
        if(previous!=null) client.cancelSocket(previous)
    }
    private fun connect() {
        if(!active) return
        val current=++generation;connecting=true
        var probing = false
        fun unsupported() = waitForRetry("This server can’t confirm canvas size limits. Update the server or open Doop on the web.")
        fun armTimeout(timeout: Long) {
            joinTimeout?.cancel()
            joinTimeout = scope.launch {
                delay(timeout)
                if (probing) waitForRetry("The server didn’t confirm canvas size limits in time. Check your connection and retry.")
                else {
                    slowJoin = true
                    failed(current, retryMessage = "The canvas took too long to load. Retrying…")
                }
            }
        }
        armTimeout(JOIN_TIMEOUT_MS)
        // A WebSocket pong can queue behind the initial snapshot.
        val transport = if (slowJoin) {
            client.http.newBuilder().pingInterval(70, java.util.concurrent.TimeUnit.SECONDS).build()
        } else client.http
        socket=transport.newWebSocket(client.request("/ws"),object:WebSocketListener() {
            @Volatile private var joined = false

            private fun join(webSocket: WebSocket) {
                probing = false
                armTimeout(if (slowJoin) 120_000L else JOIN_TIMEOUT_MS)
                val request = obj("type" to "join", "canvasId" to id, "clientId" to clientId,
                    "name" to userName, "kind" to "user", "maxEventBytes" to maxEventBytes,
                    "frameViews" to obj("mode" to "composed", "version" to 1, "ifEnabled" to true))
                joined = true
                if (!webSocket.send(request.toString())) failed(current)
            }
            override fun onOpen(webSocket:WebSocket,response:Response) {
                scope.launch {
                    if(current!=generation || !active) return@launch
                    when (response.headers("Doop-Room-Limits")) {
                        listOf("1") -> join(webSocket)
                        emptyList<String>() -> {
                            probing = true
                            armTimeout(JOIN_TIMEOUT_MS)
                            if (!webSocket.send(obj("type" to "room:limits").toString())) failed(current)
                        }
                        else -> unsupported()
                    }
                }
            }
            override fun onMessage(webSocket:WebSocket,text:String) {
                if (text.utf8Size() > maxEventBytes) return failed(current, 1009)
                if (joined) return receive(current, text)
                val reply = if (text.length <= 128) runCatching { JSONObject(text) }.getOrNull() else null
                scope.launch {
                    if (current != generation || !active || joined) return@launch
                    if (probing && reply?.opt("type") == "room:limits" && reply.opt("version") == 1)
                        join(webSocket)
                    else unsupported()
                }
            }
            override fun onMessage(webSocket:WebSocket,bytes:ByteString) {
                if(bytes.size>maxEventBytes) failed(current,1009)
                else onMessage(webSocket, bytes.utf8())
            }
            override fun onClosing(webSocket:WebSocket,code:Int,reason:String) {
                webSocket.close(1000,null)
                failed(current,code)
            }
            override fun onFailure(webSocket:WebSocket,t:Throwable,response:Response?) { failed(current,when(response?.code) {401->4401;403->4403;404->4404;else->0}) }
        })
    }
    private fun receive(current:Int,text:String) {
        try {
            val event=JSONObject(text)
            val snapshot=if(event.getString("type")=="init") Board.parse(event.getJSONObject("canvas")) else null
            scope.launch {
                if(current!=generation || !active) return@launch
                try {
                    if(snapshot!=null) acceptSnapshot(snapshot,event)
                    else if(connected) apply(event)
                } catch(e:CancellationException) { throw e }
                catch(_:Exception) { failed(current,1007) }
            }
        } catch(_:Exception) { failed(current,1007) }
    }
    private fun acceptSnapshot(next:Board,event:JSONObject) {
        require(next.id==id)
        cancelViews()
        paged=event.optJSONObject("frameViews")?.let {
            it.optInt("version")==1 && it.optString("mode") in setOf("composed","fallback")
        } == true
        joinTimeout?.cancel()
        joinTimeout=null
        retryDelay=INITIAL_RETRY_MS
        slowJoin = false
        board=if(pendingMoves.isEmpty()) next else next.copy(frames=next.frames.map { f ->
            pendingMoves[f.id]?.let { f.copy(x=it.first,y=it.second) } ?: f
        })
        role = event.getJSONObject("canvas").string("role")
        tasks=event.objects("tasks")
        comments=event.objects("comments")
        presences=event.objects("presences")
        streams=emptyMap()
        connected=true
        connecting=false
        connectionError=null
        reconcile()
        refreshViews(force = true)
        refreshModelAccount()
    }
    internal fun refreshModelAccount() {
        accountRefresh?.cancel()
        accountRefresh=scope.launch {
            try { modelAccount=client.json("/api/model-account") }
            catch(e:CancellationException) { throw e }
            catch(e:Exception) { error=e.message }
        }
    }
    private fun closeFromServer(reason: String) {
        closedReason = reason
        dispose()
        role = null
        board = null
        selectedId = null
        element = null
        comments = emptyList()
        tasks = emptyList()
        presences = emptyList()
        streams = emptyMap()
        history = emptyList()
    }

    private fun failed(current:Int,code:Int=0,retryMessage:String="Connection interrupted. Retrying…") {
        scope.launch {
            if(current!=generation || !active) return@launch
            when (code) {
                4401 -> return@launch closeFromServer("Your session expired. Sign in again.")
                4403 -> return@launch closeFromServer("You no longer have access to this canvas.")
                4404 -> return@launch closeFromServer(CANVAS_NOT_FOUND)
                1009 -> return@launch waitForRetry("This canvas is too large to load live. Open it in the web app.")
                1007 -> {
                    stop()
                    connectionError = "This canvas update couldn’t be read. Try again."
                    return@launch
                }
            }
            disconnect()
            connectionError = retryMessage
            val wait=retryDelay
            retryDelay=(retryDelay*2).coerceAtMost(MAX_RETRY_MS)
            reconnect=scope.launch { delay(wait);connect() }
        }
    }
    private fun send(o:JSONObject) { if(connected) socket?.send(o.toString()) }
    fun presence(x:Float,y:Float,zoom:Float,width:Float,height:Float,cursorX:Float?=null,cursorY:Float?=null) {
        send(obj("type" to "viewport","viewport" to obj("pageId" to activePage,"x" to x,"y" to y,"zoom" to zoom,"width" to width,"height" to height)))
        if(cursorX!=null && cursorY!=null) send(obj("type" to "cursor","x" to cursorX,"y" to cursorY))
    }
    fun select(id:String?) {
        useCurrentPromptTarget()
        setSelection(id)
    }
    private fun setSelection(id:String?) {
        board?.frames?.find { it.id==id }?.let { activePage=board!!.pageOf(it) }
        selectedId = id
        element = null
        refreshViews()
        if (hasEditAccess) send(obj("type" to "editing", "frameId" to id))
    }
    fun selectPage(id:String) {
        if(id==activePage || pages.none { it.id==id }) return
        activePage=id;select(null);viewportCommand++
    }
    private fun reconcile() {
        val b=board ?: return
        if(pages.none { it.id==activePage }) { activePage=pages.first().id;viewportCommand++ }
        val lostFrame = selectedId != null && pageFrames.none { it.id == selectedId }
        val lostElement = element?.let { e ->
            b.frames.none {
                it.id == e.frameId && (it.content == FrameContent.Pending || (it.html == e.html && it.canPreview))
            }
        } == true
        if (lostFrame || lostElement) {
            if (promptUsesSelection && prompt.text.isNotBlank()) promptScope = PromptScope.NeedsConfirmation
            if (lostFrame) setSelection(null) else element = null
        }
    }
    private fun upsert(frame:Frame) {
        val b=board ?: return
        val f=pendingMoves[frame.id]?.let { frame.copy(x=it.first,y=it.second) } ?: frame
        board=b.copy(frames=if(b.frames.any { it.id==f.id }) b.frames.map { if(it.id==f.id) f else it } else b.frames+f)
    }
    private fun items(list:List<JSONObject>,item:JSONObject,key:String="id")=if(list.any { it.optString(key)==item.optString(key) }) list.map { if(it.optString(key)==item.optString(key)) item else it } else list+item
    private fun apply(e:JSONObject) {
        when(e.getString("type")) {
            "role" -> role = e.string("role")
            "frame:created","frame:updated"->{
                val incoming=Frame.parse(e.getJSONObject("frame"))
                val old=board?.frames?.find { it.id==incoming.id }
                if (old==null || incoming.updatedAt>old.updatedAt ||
                    (incoming.updatedAt==old.updatedAt && incoming.rendered>=old.rendered)) upsert(incoming)
            }
            "views:invalidate" -> if (paged) board=board?.let { it.copy(frames=it.frames.map(Frame::withoutView)) }
            "frame:deleted"->{ val fid=e.getString("frameId");board=board?.copy(frames=board!!.frames.filter { it.id!=fid });streams=streams-fid }
            "frame:drag"->{
                val fid=e.optString("frameId")
                if(fid !in pendingMoves) board?.frames?.find { it.id==fid }?.let { f ->
                    val preview=f.copy(x=e.optDouble("x",f.x.toDouble()).toFloat(),y=e.optDouble("y",f.y.toDouble()).toFloat(),
                        width=e.optDouble("width",f.width.toDouble()).toFloat(),height=e.optDouble("height",f.height.toDouble()).toFloat())
                    if(preview.validGeometry) upsert(preview)
                }
            }
            "canvas:renamed"->board=board?.copy(name=e.getString("name"))
            "canvas:pages"->board?.let { b ->
                val pages=e.objects("pages").map { Page(it.getString("id"),it.getString("name")) }
                if(pages.isNotEmpty()) board=b.copy(pages=pages,frames=b.frames.map { it.copy(pageId=b.pageOf(it)) })
            }
            "canvas:deleted" -> closeFromServer(CANVAS_NOT_FOUND)
            "task"->tasks=items(tasks,e.getJSONObject("task"))
            "comment"->comments=items(comments,e.getJSONObject("comment"))
            "presence:join"->presences=items(presences,e.getJSONObject("presence"),"clientId")
            "presence:leave"->presences=presences.filter { it.optString("clientId")!=e.optString("clientId") }
            "editing","viewport","cursor"->{
                presences=presences.map { p -> if(p.optString("clientId")!=e.optString("clientId")) p else JSONObject(p.toString()).apply {
                    when(e.optString("type")) {
                        "editing"->put("activeFrameId",e.opt("frameId"))
                        "viewport"->put("viewport",e.opt("viewport"))
                        "cursor"->put("cursor",obj("x" to e.optDouble("x"),"y" to e.optDouble("y")))
                    }
                } }
            }
            "frame:streaming"->{val fid=e.getString("frameId");streams=if(e.optBoolean("active")) streams+(fid to e.getJSONObject("actor")) else streams-fid}
        }
        reconcile()
        when (e.getString("type")) {
            "views:invalidate", "canvas:pages" -> refreshViews(force = true)
            "frame:created", "frame:updated" -> refreshViews(e.getJSONObject("frame").optString("id") in wanted)
            "frame:deleted" -> refreshViews()
            "frame:streaming" -> if (!e.optBoolean("active") && paged) {
                val fid = e.getString("frameId")
                board = board?.let { b -> b.copy(frames = b.frames.map { if(it.id == fid) it.withoutView() else it }) }
                refreshViews(force = fid in wanted)
            }
        }
    }
    private suspend fun <T> edit(block:suspend ()->T):T {
        check(hasEditAccess) { "You no longer have permission to edit this canvas." }
        check(canEdit) { "Connect to the canvas and wait for the current edit to finish." }
        busy=true
        try { return block() } catch(e:ApiException) {
            if(e.status==409) e.frame?.let { upsert(Frame.parse(it)) }
            throw e
        } finally { busy=false;reconcile() }
    }
    private fun record(entry: Undo, baseVersion: Long? = null) {
        val previous = history.lastOrNull { it.frameId == entry.frameId }
        val valid = if (previous != null && previous.expectedUpdatedAt != baseVersion)
            history.filterNot { it.frameId == entry.frameId }
        else history
        history = (valid + entry).takeLast(100)
    }
    suspend fun addFrame(source:Frame?=null) = edit {
        val page=activePage
        val right=pageFrames.maxOfOrNull { it.x+it.width } ?: -80f
        source?.requireDocument()
        val body=source?.body()?.put("name",source.name+" copy")?.apply { remove("z") } ?: obj("name" to "Untitled frame","width" to 390,"height" to 844,
            "html" to "<!doctype html><html><body style='margin:0;background:white;display:grid;place-items:center;height:100vh;font-family:system-ui;color:#777'><p>What will you make?</p></body></html>")
        body.put("x",right+80).put("y",0).put("pageId",page)
        val f=Frame.parse(client.json("/api/canvases/$id/frames","POST",body));upsert(f)
        record(Undo("create",f.id,JSONObject(),f.updatedAt));if(activePage==page) {select(f.id);viewportCommand++}
    }
    suspend fun patchFrame(frame:Frame,patch:JSONObject) = edit {
        val current=board?.frames?.find { it.id==frame.id } ?: error("This frame was deleted.")
        check(!current.locked || patch.keys().asSequence().toList()==listOf("locked")) { "Unlock the frame before editing it." }
        if(patch.has("html")) { frame.requireDocument();current.requireDocument() }
        if(patch.has("html")) check(current.html==frame.html) { "This design changed. Select it again before editing." }
        val inverse=JSONObject();val before=(if(frame.id in pendingMoves) frame else current).body()
        patch.keys().forEach { key -> inverse.put(key,before.opt(key) ?: JSONObject.NULL) }
        val saved=Frame.parse(client.json("/api/frames/${frame.id}","PATCH",JSONObject(patch.toString()).put("expectedUpdatedAt",frame.updatedAt)))
        if(board?.frames?.any { it.id==frame.id }==true) upsert(saved)
        record(Undo("update",frame.id,inverse,saved.updatedAt), frame.updatedAt)
        return@edit saved
    }
    fun moveFrame(frame:Frame,x:Float,y:Float) = action {
        if(!canEdit || frame.locked || !x.isFinite() || !y.isFinite() || kotlin.math.abs(x)>1_000_000 || kotlin.math.abs(y)>1_000_000) return@action
        pendingMoves[frame.id]=x to y;upsert(frame.copy(x=x,y=y))
        try { patchFrame(frame,obj("x" to x,"y" to y)) }
        catch(e:Exception) {
            pendingMoves.remove(frame.id)
            if (paged) {
                if (active) { stop();start() }
            } else runCatching { board=Board.parse(client.json("/api/canvases/$id"));reconcile() }
            throw e
        }
        finally { pendingMoves.remove(frame.id) }
    }
    suspend fun deleteFrame(frame:Frame) = edit {
        val current=board?.frames?.find { it.id==frame.id } ?: error("This frame was deleted.")
        check(!current.locked) { "Unlock the frame before deleting it." }
        frame.requireDocument();current.requireDocument()
        check(current.html==frame.html) { "This design changed. Select it again before deleting it." }
        client.data("/api/frames/${frame.id}","DELETE",obj("expectedUpdatedAt" to frame.updatedAt))
        record(Undo("delete",frame.id,current.body(),current.updatedAt), frame.updatedAt)
        board=board?.copy(frames=board!!.frames.filter { it.id!=frame.id });select(null)
    }
    suspend fun undo() = edit {
        while(history.isNotEmpty()) {
            val e=history.last()
            try {
                when(e.type) {
                    "create"->{ client.data("/api/frames/${e.frameId}","DELETE",obj("expectedUpdatedAt" to e.expectedUpdatedAt));board=board?.copy(frames=board!!.frames.filter { it.id!=e.frameId }) }
                    "update"->{val frame=Frame.parse(client.json("/api/frames/${e.frameId}","PATCH",JSONObject(e.body.toString()).put("expectedUpdatedAt",e.expectedUpdatedAt)));upsert(frame);select(frame.id)
                        history=history.map { if(it.frameId==e.frameId) it.copy(expectedUpdatedAt=frame.updatedAt) else it }}
                    "delete"->{
                        val body=JSONObject(e.body.toString())
                        if(pages.none { it.id==body.string("pageId") }) body.put("pageId",pages.first().id)
                        val saved=try {client.json("/api/canvases/$id/frames","POST",body)} catch(ex:ApiException) {
                            if(ex.status!=400 || ex.message!="page not found") throw ex
                            body.remove("pageId");client.json("/api/canvases/$id/frames","POST",body)
                        }
                        val frame=Frame.parse(saved);upsert(frame)
                        history=history.map { if(it.frameId==e.frameId) it.copy(frameId=frame.id,expectedUpdatedAt=frame.updatedAt) else it };select(frame.id);viewportCommand++
                    }
                }
                history=history.dropLast(1);reconcile();viewportCommand++;break
            } catch(ex:ApiException) {
                if(ex.status==409) {
                    // A collaborator owns the newer version. Skip this frame's
                    // stale history so unrelated, older edits remain undoable.
                    history=history.filter { it.frameId!=e.frameId }
                    throw ex
                }
                if(ex.status!=404 || e.type=="delete") throw ex
                history=history.filter { it.frameId!=e.frameId || it.type=="delete" }
                board=board?.copy(frames=board!!.frames.filter { it.id!=e.frameId })
            }
        }
    }
    suspend fun queue(prompt:String,assignment:String?,references:List<String>) {
        check(!promptTargetChanged) { "Your selection changed. Choose a target for this prompt." }
        check(connected && hasEditAccess) { "You need edit access to send a prompt." }
        val body=obj("title" to (prompt.trim()+if(references.isEmpty()) "" else "\n\nReferenced canvas context:\n"+references.joinToString("\n")))
        assignment?.let { body.put("agents",org.json.JSONArray(listOf(it))) }
        if (promptUsesSelection && selectedId != null) {
            val frame = checkNotNull(selected) { "This frame changed. Select it again." }
            val target = obj("frameId" to frame.id)
            element?.let {
                check(!checkingElement) { "Wait for the selection to load." }
                check(it.frameId == frame.id && it.html == frame.html) { "This element changed. Select it again." }
                target.put("selector", it.selector)
            }
            body.put("scope", target)
        }
        client.data("/api/canvases/$id/cards","POST",body)
    }
    suspend fun comment(text:String,frame:Frame?,selection:ElementSelection?) {
        check(canComment) { "You need comment access to post a comment." }
        val body=obj("text" to text.trim())
        val path=if(frame!=null) {
            check(selection == null || !checkingElement) { "Wait for the selection to load." }
            check(selection==null || board?.frames?.find { it.id==frame.id }?.html==selection.html) { "This element changed. Select it again." }
            body.put("selector",selection?.selector ?: "body").put("snippet",selection?.text ?: "")
            "/api/frames/${frame.id}/comments"
        } else { body.put("pageId",activePage).put("x",0).put("y",0);"/api/canvases/$id/comments" }
        comments=items(comments,client.json(path,"POST",body))
    }
    internal fun updateModelAccount(view: JSONObject) {
        accountRefresh?.cancel()
        modelAccount = view
    }
}
