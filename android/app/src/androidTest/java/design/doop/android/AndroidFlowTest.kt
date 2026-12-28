package design.doop.android

import android.content.Context
import android.content.Intent
import androidx.compose.ui.test.*
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.width
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.mockwebserver.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@RunWith(AndroidJUnit4::class)
class AndroidFlowTest {
    @get:Rule val compose=createEmptyComposeRule()
    private lateinit var server:MockWebServer
    private var scenario:ActivityScenario<MainActivity>?=null
    private val context get()=ApplicationProvider.getApplicationContext<Context>()
    private val frames=CopyOnWriteArrayList<JSONObject>()
    private val framePatches = CopyOnWriteArrayList<JSONObject>()
    private val sockets=CopyOnWriteArrayList<WebSocket>()
    private val comments=CopyOnWriteArrayList<JSONObject>()
    private val tasks=CopyOnWriteArrayList<JSONObject>()
    private var paged=false
    private val reads=CopyOnWriteArrayList<List<String>>()
    private fun metadata(f:JSONObject)=JSONObject().apply {
        f.keys().forEach { key -> if (key!="html") put(key,f.get(key)) }
    }
    private val accountRequests=CopyOnWriteArrayList<String>()
    private val submittedReports=CopyOnWriteArrayList<JSONObject>()
    private val safetyRequests=CopyOnWriteArrayList<String>()
    private val collaborator=obj("id" to "other","name" to "Sam")
    @Volatile private var termsAccepted=true
    @Volatile private var safetyFailure:Int?=null
    @Volatile private var safetyBody:String?=null
    @Volatile private var acceptanceFailure=false
    @Volatile private var reportFailure=false
    @Volatile private var blocked=false
    private fun safetyState()=obj(
        "termsVersion" to "1", "termsAccepted" to termsAccepted,
        "blockedUsers" to JSONArray(if(blocked) listOf(collaborator) else emptyList()),
    )
    private val canvasDeletes=AtomicInteger()
    @Volatile private var deleteGate: CountDownLatch? = null
    @Volatile private var libraryUnavailable = false
    @Volatile private var canvasDeleteForbidden=false
    @Volatile private var deleteAccountResponse=response(obj("message" to "Incorrect password.")).setResponseCode(400)
    @Volatile private var sharedWorkspaceRole:String?=null
    @Volatile private var accountCheckGate:CountDownLatch?=null
    @Volatile private var providerGate:CountDownLatch?=null
    @Volatile private var providerConfig = obj("google" to true)
    @Volatile private var signOutResponse=response(obj("success" to true))
    @Volatile private var accountsResponse=response(JSONArray(listOf(obj("providerId" to "credential"))))
    @Volatile private var sendCanvasInit=true
    @Volatile private var postGate: CountDownLatch? = null
    @Volatile private var oversizedCanvas=false
    @Volatile private var viewportZoom=0.0
    @Volatile private var signupVerificationDelay: Long? = null
    @Volatile private var registered = false
    @Volatile private var sessionFailure:Int?=null
    private val localSignOutNotice="Signed out on this device. The server couldn’t confirm sign-out."
    private var created=false
    private val createRequests = AtomicInteger()
    private val createRequested = CountDownLatch(1)
    @Volatile private var createGate: CountDownLatch? = null
    private var serial=0
    private var version=2000L
    @Volatile private var runnerGate: CountDownLatch? = null
    @Volatile private var rejectRunner = false
    @Volatile private var loseRunnerResponse = false
    private val unconfirmedModel = "Couldn’t confirm the change. Check Model accounts before trying again."
    private val runnerRequested = CountDownLatch(1)
    @Volatile private var defaultRunner = "openai-key"
    private var chosenModel="fast"
    private fun accountView()=obj("accounts" to JSONArray(listOf(
        obj("kind" to "chatgpt","enabled" to true,"signedOut" to true,"model" to "gpt"),
        obj("kind" to "anthropic-key","enabled" to true,"model" to "other"),
        obj("kind" to "openai-key","enabled" to true,"model" to chosenModel))),
        "default" to defaultRunner,"menus" to obj(
            "chatgpt" to JSONArray(listOf(obj("id" to "gpt","name" to "GPT model"))),
            "anthropic-key" to JSONArray(listOf(obj("id" to "other", "name" to "Other model"))),
            "openai-key" to JSONArray(listOf(
            obj("id" to "fast","name" to "Fast model"),obj("id" to "careful","name" to "Careful model")))))
    private var queued:JSONObject?=null
    private val user=obj("id" to "test-user","name" to "Android Tester","email" to "android@example.test")
    private fun board()=obj("id" to "board","role" to "edit","name" to "Android test canvas","frames" to JSONArray(frames.toList()),"pages" to JSONArray(listOf(obj("id" to "page-one","name" to "Page 1"),obj("id" to "page-two","name" to "Page 2"))))
    private fun broadcast(o:JSONObject) {
        if (paged) o.optJSONObject("frame")?.let { o.put("frame",metadata(it)) }
        sockets.forEach {it.send(o.toString())}
    }
    private fun response(value:Any)=MockResponse().setHeader("Content-Type","application/json").setBody(value.toString())
    @Before fun setup() {
        context.getSharedPreferences("settings",0).edit().clear().commit()
        context.getSharedPreferences("sessions",0).edit().clear().commit()
        server=MockWebServer()
        server.dispatcher=object:okhttp3.mockwebserver.Dispatcher() {
            override fun dispatch(request:RecordedRequest):MockResponse {
                val path=request.requestUrl!!.encodedPath
                val method=request.method
                android.util.Log.i("DoopFixture","$method $path")
                if (path == "/plan-required")
                    return response(obj("message" to "Upgrade now at https://example.test/checkout")).setResponseCode(402)
                if(path=="/api/oidc-config") {
                    providerGate?.await(15, TimeUnit.SECONDS)
                    return response(providerConfig)
                }
                if (path == "/api/auth/sign-up/email" && signupVerificationDelay != null) {
                    registered = true
                    return response(obj("user" to user, "token" to null))
                }
                if (path == "/api/auth/get-session" && registered && request.getHeader("Cookie") == null)
                    return response("null").setBodyDelay(checkNotNull(signupVerificationDelay), TimeUnit.MILLISECONDS)
                if(path=="/api/auth/sign-in/email" || path=="/api/auth/sign-up/email" || path=="/api/auth/one-time-token/verify") {
                    if(path.endsWith("/verify") && JSONObject(request.body.readUtf8()).optString("token")!="test-exchange")
                        return MockResponse().setResponseCode(400)
                    return response(obj("user" to user)).setHeader("Set-Cookie","doop_test=session; Path=/; HttpOnly")
                }
                if(path=="/api/auth/get-session") sessionFailure?.let {return MockResponse().setResponseCode(it)}
                if(path=="/api/auth/get-session") return response(if(request.getHeader("Cookie")?.contains("doop_test=session")==true) obj("user" to user) else "null")
                if(request.getHeader("Cookie")?.contains("doop_test=session")!=true) return response(obj("error" to "unauthorized")).setResponseCode(401)
                if(path.startsWith("/api/auth/")) accountRequests.add("$method $path")
                if(path.startsWith("/api/safety")) {
                    if(request.getHeader("X-Doop-Client")!="android") return MockResponse().setResponseCode(400)
                    safetyRequests.add("$method $path")
                    if(path=="/api/safety" && method=="GET") {
                        safetyFailure?.let { return MockResponse().setResponseCode(it) }
                        safetyBody?.let { return response(it) }
                        return response(safetyState())
                    }
                    if(path=="/api/safety/terms" && method=="POST") {
                        if(acceptanceFailure || JSONObject(request.body.readUtf8()).optString("version")!="1")
                            return response(obj("error" to "Please review the latest terms.")).setResponseCode(409)
                        termsAccepted=true
                        return response(safetyState())
                    }
                    if(path=="/api/safety/reports" && method=="POST") {
                        if(reportFailure) return response(obj("error" to "Couldn’t send report.")).setResponseCode(503)
                        submittedReports.add(JSONObject(request.body.readUtf8()))
                        return response(obj("id" to "report-${submittedReports.size}")).setResponseCode(201)
                    }
                    if(path=="/api/safety/blocks" && method=="POST") {
                        val body=JSONObject(request.body.readUtf8())
                        if(body.optString("canvasId")!="board" || body.optString("userId")!="other")
                            return MockResponse().setResponseCode(400)
                        blocked=true
                        return response(obj("ok" to true))
                    }
                    if(path=="/api/safety/blocks/other" && method=="DELETE") {
                        blocked=false
                        return response(obj("ok" to true))
                    }
                }
                if(path=="/api/canvases/board/people") return response(JSONArray(listOf(user,collaborator)))
                if(path=="/api/auth/sign-out" && method=="POST") return signOutResponse
                if(path=="/api/auth/list-accounts") {
                    accountCheckGate?.await(10,TimeUnit.SECONDS)
                    return accountsResponse
                }
                if(path=="/api/auth/delete-user" && method=="POST") return deleteAccountResponse
                if(path=="/api/workspaces") {
                    val spaces=JSONArray()
                    sharedWorkspaceRole?.let { spaces.put(obj("id" to "team","name" to "Team","role" to it)) }
                    return response(obj("workspaces" to spaces))
                }
                if (path == "/api/auth/update-user" && method == "POST") {
                    user.put("name", JSONObject(request.body.readUtf8()).getString("name"))
                    return response(obj("status" to true))
                }
                if (path == "/api/agent-runners" && method == "GET") {
                    val runners = JSONArray().put(obj("provider" to "openai-key", "name" to "OpenAI", "model" to chosenModel))
                        .put(obj("provider" to "anthropic-key", "name" to "Anthropic", "model" to "other"))
                    runners.put(obj("provider" to "claude-local", "name" to "Claude Plan", "online" to false))
                    runners.put(obj("provider" to "chatgpt", "name" to "ChatGPT", "signedOut" to true))
                    return response(obj("default" to defaultRunner, "runners" to runners))
                }
                if (path == "/api/agent-runners/default" && method == "PUT") {
                    runnerRequested.countDown()
                    runnerGate?.let {
                        it.await(10, TimeUnit.SECONDS)
                        if (rejectRunner) return MockResponse().setResponseCode(503)
                    }
                    defaultRunner = JSONObject(request.body.readUtf8()).getString("provider")
                    if (loseRunnerResponse) return MockResponse().setResponseCode(502)
                    return response(accountView())
                }
                if(path=="/api/model-account" && method=="GET") return response(accountView())
                if(path=="/api/model-account/openai-key" && method=="PATCH") {
                    runnerRequested.countDown()
                    runnerGate?.await(10, TimeUnit.SECONDS)
                    chosenModel=JSONObject(request.body.readUtf8()).getString("model")
                    return response(accountView())
                }
                if(path=="/api/canvases") {
                    if (method == "POST") {
                        createRequests.incrementAndGet()
                        createRequested.countDown()
                        createGate?.await(10, TimeUnit.SECONDS)
                        created = true
                        return response(board())
                    }
                    if(libraryUnavailable || canvasDeletes.get()>0 && !created) return MockResponse().setResponseCode(503)
                    val canvas=obj("id" to "board","name" to "Android test canvas","ownerId" to "test-user",
                        "updatedAt" to 1,"frameCount" to frames.size, "activeTasks" to JSONArray(tasks.toList()))
                    if(sharedWorkspaceRole!=null)
                        canvas.put("ownerId","someone-else").put("shared",true).put("workspaceId","team")
                    return response(JSONArray(if(created) listOf(canvas) else emptyList()))
                }
                if (path == "/api/canvases/board/duplicate" && method == "POST")
                    return response(board()).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
                if(path=="/api/canvases/board" && method=="DELETE") {
                    canvasDeletes.incrementAndGet()
                    if(canvasDeleteForbidden) return MockResponse().setResponseCode(403)
                    created=false
                    deleteGate?.await(10, TimeUnit.SECONDS)
                    return response(obj("ok" to true))
                }
                if(path=="/api/canvases/board") return response(board())
                if(path=="/api/canvases/board/frame-views") {
                    val url=request.requestUrl!!
                    if(url.queryParameter("mode")!="composed") return MockResponse().setResponseCode(400)
                    val ids=url.queryParameterValues("frameId").filterNotNull()
                    reads.add(ids)
                    // A short prefix leaves the other requested IDs for the next read.
                    val views=ids.take(2).map { id ->
                        val f=frames.first { it.getString("id")==id }
                        obj("kind" to "composed","frameId" to id,"updatedAt" to f.optLong("updatedAt"),
                            "rendered" to 0,"html" to f.getString("html"))
                    }
                    return response(obj("version" to 1,"views" to JSONArray(views)))
                }
                if(path=="/api/canvases/board/frames" && method=="POST") {
                    val frame=JSONObject(request.body.readUtf8()).put("id","frame-${++serial}").put("canvasId","board").put("updatedAt",++version)
                    if(!frame.has("z")) frame.put("z",version)
                    frames.add(frame);broadcast(obj("type" to "frame:created","frame" to frame));return response(frame)
                }
                if(path.startsWith("/api/frames/") && !path.endsWith("/comments")) {
                    val id=path.substringAfterLast('/');val frame=frames.find {it.getString("id")==id} ?: return MockResponse().setResponseCode(404)
                    val patch=JSONObject(request.body.readUtf8())
                    if (method == "PATCH") framePatches.add(JSONObject(patch.toString()))
                    if(!patch.has("expectedUpdatedAt")) return response(obj("error" to "expectedUpdatedAt required")).setResponseCode(400)
                    if(patch.getLong("expectedUpdatedAt")!=frame.optLong("updatedAt"))
                        return response(obj("error" to "The frame changed while you were editing. Please try again.","frame" to frame)).setResponseCode(409)
                    if(method=="DELETE") {frames.remove(frame);broadcast(obj("type" to "frame:deleted","frameId" to id));return response(obj("ok" to true))}
                    patch.remove("expectedUpdatedAt");patch.keys().forEach {frame.put(it,patch.get(it))};frame.put("updatedAt",++version)
                    broadcast(obj("type" to "frame:updated","frame" to frame));return response(frame)
                }
                if(path.endsWith("/comments") && method=="POST") {
                    val body=JSONObject(request.body.readUtf8())
                    val comment=body.put("id","comment-${comments.size}").put("from","Android Tester").put("at",System.currentTimeMillis())
                    if(path.startsWith("/api/frames/")) comment.put("frameId",path.split('/')[3])
                    comments.add(comment);broadcast(obj("type" to "comment","comment" to comment));return response(comment)
                }
                if(path=="/api/canvases/board/cards") {
                    queued=JSONObject(request.body.readUtf8())
                    postGate?.await(15, TimeUnit.SECONDS)
                    val task=obj("id" to "task","agentName" to "Doop","status" to "working","startedAt" to System.currentTimeMillis())
                    tasks.add(task);broadcast(obj("type" to "task","task" to task));return response(obj("id" to "card"))
                }
                if(path=="/ws") return MockResponse().withWebSocketUpgrade(object:WebSocketListener() {
                    override fun onOpen(webSocket:WebSocket,response:Response) {sockets.add(webSocket)}
                    override fun onMessage(webSocket:WebSocket,text:String) {
                        val event = JSONObject(text)
                        when (event.optString("type")) {
                            "viewport" -> viewportZoom = event.getJSONObject("viewport").getDouble("zoom")
                            "join" -> if (oversizedCanvas) webSocket.close(1009,"canvas event too large")
                                else if (sendCanvasInit) {
                                    val canvas=board()
                                    val message=obj("type" to "init","canvas" to canvas,"tasks" to JSONArray(tasks.toList()),
                                        "comments" to JSONArray(comments.toList()),"presences" to JSONArray())
                                    if(paged && event.getJSONObject("frameViews").getString("mode")=="composed") {
                                        canvas.put("frames",JSONArray(frames.map(::metadata)))
                                        message.put("frameViews",obj("mode" to "composed","version" to 1))
                                    }
                                    webSocket.send(message.toString())
                                }
                        }
                    }
                }).setHeader("Doop-Room-Limits","1")
                return response(obj("error" to "unhandled $method $path")).setResponseCode(404)
            }
        }
        server.start()
        context.getSharedPreferences("settings",0).edit().putString("server",server.url("/").toString()).commit()
    }
    @After fun teardown() {
        context.stopService(Intent(context,AgentFollowService::class.java))
        scenario?.close();sockets.forEach {it.close(1000,null)};server.shutdown()
    }
    private fun awaitText(text:String) {
        try {compose.waitUntil(20000) {compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()}}
        catch(e:Throwable) {
            compose.onRoot().printToLog("DoopUiTest")
            androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()?.let { bitmap ->
                java.io.File(context.cacheDir,"android-failure.png").outputStream().use {bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG,100,it)}
                bitmap.recycle()
            }
            throw e
        }
    }
    private fun awaitEditableCanvas() {
        val addFrame=hasContentDescription("Add frame") and isEnabled()
        compose.waitUntil(20000) {compose.onAllNodes(addFrame).fetchSemanticsNodes().isNotEmpty()}
    }

    @Test fun rotatingDuringCreationKeepsCreateDisabledUntilTheCanvasOpens() {
        launchSignedIn()
        val gate = CountDownLatch(1)
        createGate = gate
        try {
            compose.onNodeWithText("New canvas").performClick()
            compose.onNodeWithText("Canvas name").performTextInput("Only once")
            Espresso.closeSoftKeyboard()
            compose.onNodeWithText("Create").performClick()
            assertTrue(createRequested.await(5, TimeUnit.SECONDS))
            checkNotNull(scenario).recreate()
            awaitText("Create")
            compose.onNodeWithText("Create").assertIsNotEnabled()
        } finally { gate.countDown() }
        awaitEditableCanvas()
        assertEquals(1, createRequests.get())
        compose.onNodeWithContentDescription("Back to library").performClick()
        awaitText("New canvas")
        compose.onNodeWithText("New canvas").performClick()
        compose.onNodeWithText("Canvas name").assertTextContains("")
    }

    @Test fun canvasCreatedAfterStopWaitsForForegroundBeforeJoining() = runBlocking {
        launchSignedIn()
        val activity = checkNotNull(scenario)
        lateinit var app: AppModel
        activity.onActivity { app = androidx.lifecycle.ViewModelProvider(it)[AppModel::class.java] }
        val gate = CountDownLatch(1)
        createGate = gate
        val creation = async(Dispatchers.Main) { app.createCanvas("Android test canvas", null) }
        try {
            assertTrue(createRequested.await(5, TimeUnit.SECONDS))
            activity.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
        } finally { gate.countDown() }
        creation.await()
        withContext(Dispatchers.Main) {
            val board = checkNotNull(app.board)
            assertFalse(board.connecting || board.connected)
        }
        assertTrue(sockets.isEmpty())
        activity.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        awaitEditableCanvas()
        assertEquals(1, sockets.size)
    }

    private fun openCanvas() {
        scenario=ActivityScenario.launch(Intent(context,MainActivity::class.java))
        awaitText("Email")
        compose.onNodeWithText("Email").performTextInput("android@example.test")
        compose.onNodeWithText("Password").performTextInput("fixture-password")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithText("Sign in").performScrollTo().assertIsEnabled().performClick()
        awaitText("New canvas")
        compose.onNodeWithText("New canvas").performClick()
        compose.onNodeWithText("Canvas name").performTextInput("Android test canvas")
        compose.onNodeWithText("Create").performClick()
        awaitEditableCanvas()
    }

    @Test fun frameListWaitsForEditableHTML() {
        paged=true
        frames.add(obj("id" to "hidden","canvasId" to "board","updatedAt" to ++version,
            "name" to "Hidden","hidden" to true,"x" to 0,"y" to 0,"width" to 200,
            "height" to 300,"html" to "<body>Original</body>"))
        openCanvas()
        openCanvasPanel("Frames")
        awaitText("Hidden")
        compose.onNodeWithContentDescription("Properties for Hidden").assertIsNotEnabled()
        compose.onNodeWithText("Hidden").performClick()
        compose.waitUntil(15000) {
            compose.onAllNodes(hasContentDescription("Frame properties") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        openCanvasPanel("Frames")
        awaitText("Hidden")
        compose.onNodeWithContentDescription("Properties for Hidden").assertIsEnabled().performClick()
        awaitText("<body>Original</body>")
    }

    @Test fun signInCreateEditUndoCommentAndPromptOverAuthenticatedWebSocket() {
        openCanvas()
        awaitText("Fast model")
        val prompt = compose.onNodeWithContentDescription("Prompt")
        val send = compose.onNodeWithContentDescription("Send prompt")
        prompt.performTextInput("Draft")
        Espresso.closeSoftKeyboard()
        send.assertIsEnabled()
        val gate = CountDownLatch(1)
        runnerGate = gate
        try {
            compose.onNodeWithText("Fast model").performClick()
            compose.onNodeWithText("Careful model").performClick()
            assertTrue(runnerRequested.await(5, TimeUnit.SECONDS))
            send.assertIsNotEnabled()
            compose.onNodeWithText("Switching…").assertIsNotEnabled()
        } finally { gate.countDown() }
        awaitText("Careful model")
        send.assertIsEnabled()
        prompt.performTextClearance()
        Espresso.closeSoftKeyboard()
        compose.onNodeWithContentDescription("Add frame").performClick()
        compose.waitUntil(15000) {frames.size==1}
        compose.onNodeWithContentDescription("Frame properties").performClick()
        awaitText("Frame HTML")
        compose.onNodeWithText("Name").performTextReplacement("First Android frame")
        compose.onNodeWithContentDescription("Frame HTML").performTextReplacement("<body style='margin:0;background:#ff0000'><h1>Hello Android</h1></body>")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithContentDescription("Save changes").assertIsDisplayed().performClick()
        compose.waitUntil(15000) {frames.first().optString("name")=="First Android frame"}
        compose.onNodeWithContentDescription("Duplicate selection").performClick()
        compose.waitUntil(15000) {frames.size==2}
        compose.onNodeWithContentDescription("Undo").performClick()
        compose.waitUntil(15000) {frames.size==1}
        compose.onNodeWithContentDescription("Canvas menu").performClick()
        awaitText("Share canvas link")
        compose.onNodeWithText("Open in browser").assertDoesNotExist()
        compose.onNodeWithText("Comments").performScrollTo().performClick()
        awaitText("Write a comment")
        compose.onNodeWithText("Write a comment").performTextInput("Android comment")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithContentDescription("Post comment").performClick()
        val posted = hasText("Android comment") and !hasSetTextAction()
        compose.waitUntil(10000) {comments.size==1 && compose.onAllNodes(posted).fetchSemanticsNodes().isNotEmpty()}
        compose.onNode(posted).assertIsDisplayed()
        compose.onNodeWithText("Couldn’t finish").assertDoesNotExist()
        Espresso.pressBack()
        compose.onNodeWithContentDescription("Prompt").performTextInput("Make a friendly landing page")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithContentDescription("Send prompt").performClick()
        compose.waitUntil(10000) {queued!=null}
        assertEquals("Make a friendly landing page",queued!!.getString("title"))
        compose.waitUntil(10000) {compose.onAllNodesWithText("Make a friendly landing page").fetchSemanticsNodes().isEmpty()}
        androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()?.let { bitmap ->
            java.io.File(context.cacheDir,"android-canvas.png").outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG,100,it) }
            bitmap.recycle()
        }
        // The session cookie survives a new client, and remains unavailable to another server.
        runBlocking {
            val restored=DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
            assertEquals("test-user",restored.json("/api/auth/get-session").getJSONObject("user").getString("id"))
            assertTrue(restored.cookies.loadForRequest(ServerAddress.parse("https://example.com").url).isEmpty())
            assertTrue(restored.cookies.loadForRequest(server.url("/").newBuilder().port(server.port+1).build()).isEmpty())
            restored.close()
        }
    }

    @Test fun livePagesReconnectAndStaleSelectionsStayConsistent()=runBlocking {
        created=true
        val f=obj("id" to "f","canvasId" to "board","name" to "Frame","width" to 200,"height" to 300,"x" to 0,"y" to 0,"html" to "<body>Before</body>")
        frames.add(f)
        val client=DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
        client.data("/api/auth/sign-in/email","POST",obj("email" to "android@example.test","password" to "fixture"))
        val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
        val model=withContext(Dispatchers.Main) {CanvasModel("board",client,"Test",scope).also {it.start()}}
        suspend fun await(predicate:()->Boolean)=withTimeout(15000) {withContext(Dispatchers.Main) {while(!predicate()) delay(25)}}
        try {
            await {model.connected}
            withContext(Dispatchers.Main) {
                assertEquals("page-one",model.activePage)
                model.select("f")
                model.element=ElementSelection("f",f.getString("html"),"body","body","",0f,0f,200f,300f)
                model.commentDraft = "Keep this"
                model.prompt.edit { append("Make this bold") }
            }
            f.put("html","<body>Changed remotely</body>")
            broadcast(obj("type" to "frame:updated","frame" to f))
            await {model.element==null && model.selected?.html==f.getString("html")}
            withContext(Dispatchers.Main) {
                assertTrue(model.promptTargetChanged)
                assertTrue(runCatching { model.queue("Make this bold", null, emptyList()) }.isFailure)
                assertNull(queued)
                model.askAboutCanvas()
                assertFalse(model.promptTargetChanged)
                model.select("f")
                model.element = ElementSelection("f", f.getString("html"), "p", "p", "", 0f, 0f, 200f, 300f)
                model.queue("Make this bold", null, emptyList())
                assertEquals("p", queued!!.getJSONObject("scope").getString("selector"))
                model.commentDraft += " draft"
                assertEquals("Keep this draft", model.commentDraft)
                assertTrue(model.commentTargetChanged)
                model.postDraft()
                assertTrue(comments.isEmpty())
                model.useCurrentCommentTarget()
                assertFalse(model.commentTargetChanged)
            }
            broadcast(obj("type" to "canvas:pages","pages" to JSONArray(listOf(obj("id" to "page-two","name" to "Page 2"),obj("id" to "page-one","name" to "Page 1")))))
            await {model.pages.first().id=="page-two"}
            withContext(Dispatchers.Main) {assertEquals("page-one",model.board!!.pageOf(model.board!!.frames.first()));model.selectPage("page-two")}
            sockets.last().close(1011,"retry fixture")
            await {sockets.size>=2 && model.connected}
            withContext(Dispatchers.Main) {
                assertEquals("page-two",model.activePage)
                model.stop();model.start()
            }
            await {sockets.size>=3 && model.connected}
            broadcast(obj("type" to "canvas:pages","pages" to JSONArray(listOf(obj("id" to "page-one","name" to "Page 1")))))
            await {model.activePage=="page-one"}
        } finally {withContext(Dispatchers.Main) {model.dispose()};scope.cancel();client.close()}
    }

    @Test fun pagedHtmlFollowsSelectionEditsUndoCommentsAndReconnect() = runBlocking {
        paged=true
        // Over 64 MiB as a single live message. The room sends only geometry.
        val padding=" ".repeat(70_000)
        frames.addAll((0..999).map { index ->
            obj("id" to "f$index","canvasId" to "board","updatedAt" to ++version,
                "x" to index*240,"y" to 0,"width" to 200,"height" to 300,
                "html" to "<body>Frame $index</body>$padding")
        })
        val client=DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
        client.data("/api/auth/sign-in/email","POST",obj("email" to "android@example.test","password" to "fixture"))
        val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
        val model=withContext(Dispatchers.Main) {CanvasModel("board",client,"Test",scope).also {it.start()}}
        suspend fun await(predicate:()->Boolean)=withTimeout(20000) {withContext(Dispatchers.Main) {while(!predicate()) delay(25)}}
        try {
            await {model.connected}
            withContext(Dispatchers.Main) {
                model.showViewport(Viewport("page-one",0f,0f,940f,500f))
                model.select("f999")
            }
            await {model.selected?.editableDocument==true && model.pageFrames[3].editableDocument}
            assertTrue(reads.all { it.size<=12 })
            assertTrue(reads.none { it.contains("f500") })
            assertTrue(reads.size>=2)
            val f=frames.last()
            withContext(Dispatchers.Main) {
                val selected=model.selected!!
                model.comment("Check this",selected,null)
                val pasted=SelectionActions.edit(context,selected,null,"paste","<p>Added</p>")
                model.patchFrame(selected,obj("html" to pasted))
            }
            await {model.selected?.html?.contains("Added")==true && model.comments.isNotEmpty()}
            withContext(Dispatchers.Main) {model.undo()}
            await {model.selected?.html?.startsWith("<body>Frame 999</body>")==true}
            f.put("updatedAt",++version).put("html","<body>Remote</body>")
            broadcast(obj("type" to "frame:updated","frame" to f))
            await {model.selected?.html=="<body>Remote</body>"}
            f.put("html","<body>New theme</body>")
            broadcast(obj("type" to "views:invalidate"))
            await {model.selected?.html=="<body>New theme</body>"}
            withContext(Dispatchers.Main) {
                model.element = ElementSelection("f999", f.getString("html"), "body", "body", "", 0f, 0f, 200f, 300f)
                model.prompt.edit { append("Change this") }
                model.commentDraft = "Question"
            }
            sockets.last().close(1011,"reconnect fixture")
            await {sockets.size>=2 && model.connected && model.selected?.html=="<body>New theme</body>"}
            withContext(Dispatchers.Main) {
                assertEquals("body", model.element?.selector)
                assertFalse(model.promptTargetChanged || model.commentTargetChanged)
            }
            f.put("html","<body>Changed theme</body>")
            broadcast(obj("type" to "views:invalidate"))
            await {model.selected?.html == f.getString("html")}
            withContext(Dispatchers.Main) {
                assertNull(model.element)
                assertTrue(model.promptTargetChanged && model.commentTargetChanged)
                model.selectPage("page-two")
                assertTrue(model.pageFrames.isEmpty())
            }
            await {model.board!!.frames.none { it.hasPreview }}
        } finally {withContext(Dispatchers.Main) {model.dispose()};scope.cancel();client.close()}
    }

    @Test fun versionedEditsAndUndoPreserveRemoteChangesAndLayout()=runBlocking {
        val f=obj("id" to "f","canvasId" to "board","name" to "Rotated frame","width" to 200,"height" to 300,
            "x" to 0,"y" to 0,"html" to "Before","updatedAt" to 1234,"z" to 42.5,"rotation" to -33.5,"pageId" to "page-one")
        frames.add(f)
        val client=DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
        client.data("/api/auth/sign-in/email","POST",obj("email" to "android@example.test","password" to "fixture"))
        val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
        val model=withContext(Dispatchers.Main) {CanvasModel("board",client,"Test",scope).also {it.start()}}
        try {withContext(Dispatchers.Main) {
            withTimeout(15000) {while(!model.connected) delay(25)}
            model.select("f")
            val stale=model.selected!!
            // Do not deliver a WebSocket event: the write must detect the server race.
            f.put("html","Collaborator HTML").put("updatedAt",++version)
            val conflict=runCatching {model.patchFrame(stale,obj("html" to "Stale overwrite"))}.exceptionOrNull()
            assertEquals(409,(conflict as ApiException).status)
            assertEquals("Collaborator HTML",frames.first().getString("html"))
            assertEquals("Collaborator HTML",model.selected!!.html)
            assertFalse(model.canUndo)

            model.patchFrame(model.selected!!,obj("html" to "Local first"))
            model.patchFrame(model.selected!!,obj("html" to "Local second"))
            model.undo();assertEquals("Local first",model.selected!!.html)
            model.undo();assertEquals("Collaborator HTML",model.selected!!.html)

            val beforeDelete=model.selected!!
            f.put("name","Remote name").put("updatedAt",++version)
            assertEquals(409,(runCatching {model.deleteFrame(beforeDelete)}.exceptionOrNull() as ApiException).status)
            assertEquals(1,frames.size)
            model.deleteFrame(model.selected!!)
            assertTrue(frames.isEmpty())
            model.undo()
            assertEquals(1,frames.size)
            assertEquals(42.5,frames.first().getDouble("z"),0.0)
            assertEquals(-33.5,frames.first().getDouble("rotation"),0.0)
            assertEquals("Remote name",model.selected!!.name)
            assertEquals("page-one",model.selected!!.pageId)

            val restoredId=model.selected!!.id
            model.addFrame()
            val unrelatedId=model.selected!!.id
            val unrelatedName=model.selected!!.name
            model.patchFrame(model.selected!!,obj("name" to "Unrelated edit"))
            model.select(restoredId)
            model.patchFrame(model.selected!!,obj("html" to "Local third"))
            frames.first {it.getString("id")==restoredId}.put("html","New collaborator HTML").put("updatedAt",++version)
            assertEquals(409,(runCatching {model.undo()}.exceptionOrNull() as ApiException).status)
            assertEquals("New collaborator HTML",model.selected!!.html)
            assertTrue(model.canUndo)
            model.undo()
            assertEquals(unrelatedId,model.selected!!.id)
            assertEquals(unrelatedName,model.selected!!.name)
            model.undo()
            assertEquals(1,frames.size)
            assertEquals("New collaborator HTML",frames.first().getString("html"))
            assertFalse(model.canUndo)
        }} finally {withContext(Dispatchers.Main) {model.dispose()};scope.cancel();client.close()}
    }

    @Test fun cancelledSelectionActionReleasesToolsAndIgnoresDoubleTaps() = runBlocking {
        val client = DoopClient(context, ServerAddress.parse(server.url("/").toString(), true))
        val model = CanvasModel("c", client, "Designer", this)
        val screen = Job()
        val actions = CoroutineScope(coroutineContext + screen)
        try {
            var starts = 0
            repeat(2) { model.runSelectionAction(actions) { starts++; awaitCancellation() } }
            screen.cancelAndJoin()
            assertFalse(model.selectionBusy)
            assertEquals(1, starts)
        } finally {
            screen.cancel()
            model.dispose()
            client.close()
        }
    }

    @Test fun isolatedElementEditorKeepsScriptsInertAndRemapsDuplicateIds()=runBlocking {
        val f=Frame("f","c","Frame",0f,0f,200f,200f,"<html><body><script>document.body.innerHTML='EXECUTED'</script><div id='card'><label for='input'>Name</label><input id='input'></div></body></html>")
        val e=ElementSelection(f.id,f.html,"#card","div#card","",0f,0f,100f,100f)
        val copy=SelectionActions.edit(context,f,e,"copy")
        assertTrue(copy.contains("id=\"card\""));assertFalse(copy.contains("EXECUTED"))
        val duplicate=SelectionActions.edit(context,f,e,"duplicate")
        assertTrue(duplicate.contains("id=\"card-copy\""));assertTrue(duplicate.contains("for=\"input-copy\""))
        val locked=f.copy(html="<body><div data-doop-locked id='card'>Locked</div></body>")
        val lockedSelection=e.copy(html=locked.html)
        assertTrue(runCatching {SelectionActions.edit(context,locked,lockedSelection,"delete")}.isFailure)
    }

    @Test fun pngExportProducesReadableContentUriWithTemporaryPermission()=runBlocking {
        var shared:Intent?=null
        val exportContext=object:android.content.ContextWrapper(context) {override fun startActivity(intent:Intent) {shared=intent}}
        val client=DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
        val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main)
        val model=CanvasModel("board",client,"Test",scope)
        val frame=Frame("f","board","Export",0f,0f,100f,100f,"<body style='margin:0;width:100px;height:100px;background:#00ff00'></body>")
        try {
            withContext(Dispatchers.Main) {SelectionActions.export(exportContext,model,frame,null,true)}
            @Suppress("DEPRECATION") val send=shared!!.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)!!
            @Suppress("DEPRECATION") val uri=send.getParcelableExtra<android.net.Uri>(Intent.EXTRA_STREAM)!!
            assertEquals("content",uri.scheme)
            assertTrue(send.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
            val bitmap=context.contentResolver.openInputStream(uri).use {android.graphics.BitmapFactory.decodeStream(it)}!!
            assertEquals(200,bitmap.width);assertEquals(android.graphics.Color.GREEN,bitmap.getPixel(100,100));bitmap.recycle()
        } finally {withContext(Dispatchers.Main) {model.dispose()};scope.cancel();client.close()}
    }

    @Test fun signInValidationAndServerSettings() {
        scenario=ActivityScenario.launch(Intent(context,MainActivity::class.java))
        awaitText("Email")
        val settings=compose.onNodeWithContentDescription("Server settings")
        settings.assertIsDisplayed().assertHasClickAction().assertHeightIsAtLeast(48.dp).assertWidthIsAtLeast(48.dp)
        compose.onNodeWithText("Sign in").performScrollTo().performClick()
        compose.onNodeWithText("Fill in the highlighted fields.").assertExists()
        compose.onNodeWithContentDescription("Show password").performScrollTo().performClick()
        compose.onNodeWithContentDescription("Hide password").performClick()
        compose.onNodeWithText("Create an account",substring=true).performScrollTo().performClick()
        awaitText("Name")
        compose.onNodeWithText("Name").performScrollTo().performTextInput("Draft name")
        compose.onNodeWithText("Email").performScrollTo().performTextInput("draft@example.test")
        compose.onNodeWithText("Password").performScrollTo().performTextInput("fixture-password")
        Espresso.closeSoftKeyboard()
        settings.performScrollTo().performTouchInput { click() }
        awaitText("Server address")
        compose.onNodeWithText("Server address").performClick()
        compose.onNodeWithText("Use this server").assertExists()
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithContentDescription("Back").performClick()
        awaitText("Email")
        compose.onNodeWithText("Name").assertTextContains("Draft name")
        compose.onNodeWithText("Email").assertTextContains("draft@example.test")
        compose.onNodeWithText("Password").assertTextContains("")
    }

    private fun launchSignedIn(expected:String="New canvas",intent:Intent=Intent(context,MainActivity::class.java)) {
        runBlocking {
            val client=DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
            try {
                client.data("/api/auth/sign-in/email","POST",obj("email" to "android@example.test","password" to "fixture"))
            } finally { client.close() }
        }
        scenario=ActivityScenario.launch(intent)
        awaitText(expected)
    }

    private fun openAccountSettings() {
        launchSignedIn()
        compose.onNodeWithContentDescription("Settings").performClick()
        awaitText("Manage account")
    }

    private fun relaunch() {
        scenario?.close()
        scenario=ActivityScenario.launch(Intent(context,MainActivity::class.java))
    }

    private fun registerByEmail() {
        scenario=ActivityScenario.launch(Intent(context, MainActivity::class.java))
        awaitText("Email")
        compose.onNodeWithText("Create an account",substring=true).performScrollTo().performClick()
        awaitText("Name")
        compose.onNodeWithText("Terms of service").assertExists()
        compose.onNodeWithText("Privacy policy").assertExists()
        compose.onNodeWithText("Name").performScrollTo().performTextInput("Test designer")
        compose.onNodeWithText("Email").performScrollTo().performTextInput("designer@example.test")
        compose.onNodeWithText("Password").performScrollTo().performTextInput("fixture-password")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithText("Create account").performScrollTo().performClick()
    }

    private fun verifyEmailPrompt(delayMs: Long) {
        signupVerificationDelay = delayMs
        registerByEmail()
        val prompt = "Check your email to verify your account, then sign in."
        awaitText(prompt)
        compose.onNodeWithText("Sign in").assertExists()
        compose.onNodeWithText("designer@example.test").assertExists()
        checkNotNull(scenario).recreate()
        awaitText(prompt)
        compose.onNodeWithText("Name").assertDoesNotExist()
        compose.onNodeWithText("Password").performScrollTo().performTextInput("fixture-password")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithText("Sign in").performScrollTo().performClick()
        awaitText("New canvas")
        compose.onNodeWithContentDescription("Settings").performClick()
        compose.onNodeWithText("Sign out").performScrollTo().performClick()
        awaitText("Email")
        compose.onNodeWithText(prompt).assertDoesNotExist()
        compose.onNodeWithText("Name").assertDoesNotExist()
    }

    @Test fun delayedEmailVerificationSurvivesLoadingAndRecreation() = verifyEmailPrompt(1_250)
    @Test fun immediateEmailVerificationReturnsToSignIn() = verifyEmailPrompt(0)

    @Test fun newEmailAccountCannotContributeBeforeAgreement() {
        termsAccepted=false
        registerByEmail()
        awaitText("Community guidelines")
        compose.onNodeWithText("By continuing, you agree to these community guidelines.").assertExists()
        compose.onNodeWithText("New canvas").assertDoesNotExist()
        compose.onNodeWithText("Agree and continue").performScrollTo().performClick()
        awaitText("New canvas")
        assertTrue(termsAccepted)
    }

    @Test fun providerCallbackAlsoRequiresAgreementBeforeOpeningTheLibrary() {
        termsAccepted=false
        scenario=ActivityScenario.launch(Intent(context, MainActivity::class.java))
        awaitText("Email")
        checkNotNull(scenario).onActivity { activity ->
            val app=androidx.lifecycle.ViewModelProvider(activity)[AppModel::class.java]
            val challenge=checkNotNull(app.providerUrl("google").getQueryParameter("challenge"))
            app.handleAuth(android.net.Uri.parse("doop://auth?challenge=$challenge&token=test-exchange"))
        }
        awaitText("Community guidelines")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
        assertFalse(termsAccepted)
        assertFalse(context.getSharedPreferences("settings",0).contains("authChallenge"))
    }

    @Test fun submittedPromptSurvivesRotationWithoutResendingOrClearingNewText() {
        openCanvas()
        val gate = CountDownLatch(1)
        postGate = gate
        val prompt = compose.onNodeWithContentDescription("Prompt")
        try {
            prompt.performTextInput("First draft")
            Espresso.closeSoftKeyboard()
            compose.onNodeWithContentDescription("Send prompt").performClick()
            compose.waitUntil(5000) { queued != null }
            checkNotNull(scenario).recreate()
            awaitEditableCanvas()
            prompt.assertTextContains("First draft").performTextReplacement("Next draft")
        } finally { gate.countDown() }
        compose.waitUntil(10000) { tasks.isNotEmpty() }
        compose.waitUntil(10000) { compose.onAllNodesWithContentDescription("Send prompt").fetchSemanticsNodes().isNotEmpty() }
        prompt.assertTextContains("Next draft")
        assertEquals(1, tasks.size)
    }

    @Test fun notificationForTheCurrentCanvasKeepsTheCommentDraft() {
        openCanvas()
        openCanvasPanel("Comments")
        awaitText("Write a comment")
        compose.onNodeWithText("Write a comment").performTextInput("Unsent draft")
        Espresso.closeSoftKeyboard()
        val tap = Intent().setClassName(context, "${context.packageName}.FollowedCanvas").putExtra("canvasId", "board")
        checkNotNull(scenario).onActivity { it.startActivity(tap) }
        androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        compose.onNodeWithText("Unsent draft").assertExists()
    }

    @Test fun providerSignInCanRecoverWithoutAnInstalledBrowser() {
        val noBrowser = object : android.content.ContextWrapper(context) {
            override fun startActivity(intent: Intent, options: android.os.Bundle?) {
                throw android.content.ActivityNotFoundException()
            }
        }
        assertFalse(openBrowser(noBrowser, "https://example.test"))
    }

    @Test fun notificationForAnotherCanvasProtectsUnsavedProperties() {
        openNewFrameProperties()
        val draft = "<body>In progress</body>"
        compose.onNodeWithContentDescription("Frame HTML").performTextReplacement(draft)
        Espresso.closeSoftKeyboard()
        val tap = Intent().setClassName(context, "${context.packageName}.FollowedCanvas").putExtra("canvasId", "other")
        checkNotNull(scenario).onActivity { it.startActivity(tap) }
        awaitText("Switch canvases?")
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithContentDescription("Frame HTML").assertTextContains(draft)
        assertEquals(1, sockets.size)
    }

    @Test fun contentRulesGateNotificationAndSurviveFailedAcceptance() {
        termsAccepted=false
        acceptanceFailure=true
        created=true
        val tap = Intent().setClassName(context, "${context.packageName}.FollowedCanvas").putExtra("canvasId", "board")
        launchSignedIn("Community guidelines", tap)
        compose.onNodeWithText("New canvas").assertDoesNotExist()
        compose.onNodeWithContentDescription("Add frame").assertDoesNotExist()
        compose.onNodeWithText("Terms of service").assertExists()
        compose.onNodeWithText("Privacy policy").assertExists()
        compose.onNodeWithText("Agree and continue").performScrollTo().performClick()
        awaitText("Please review the latest terms.")
        assertFalse(termsAccepted)
        assertTrue(sockets.isEmpty())
        acceptanceFailure=false
        compose.onNodeWithText("Agree and continue").performScrollTo().performClick()
        awaitEditableCanvas()
        assertTrue(termsAccepted)
        relaunch()
        awaitText("New canvas")
        compose.onNodeWithText("Agree and continue").assertDoesNotExist()
        assertEquals(2,safetyRequests.count { it=="POST /api/safety/terms" })
    }

    @Test fun safetyOutageRequiresRetryAndGuidelinesAllowSignOut() {
        termsAccepted=false
        safetyFailure=503
        launchSignedIn("Retry")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
        compose.onNodeWithText("Agree and continue").assertDoesNotExist()
        safetyFailure=null
        compose.onNodeWithText("Retry").performScrollTo().performClick()
        awaitText("Community guidelines")
        compose.onNodeWithContentDescription("Settings").performScrollTo().performClick()
        awaitText("Manage account")
        compose.onNodeWithText("Sign out").performScrollTo().performClick()
        awaitText("Email")
        assertFalse(termsAccepted)
    }

    @Test fun unsupportedServersRequireAnUpdateAndUnknownRulesCannotBeAccepted() {
        termsAccepted=false
        safetyFailure=404
        launchSignedIn("Server update needed")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
        compose.onNodeWithText("Agree and continue").assertDoesNotExist()
        safetyFailure=null
        safetyBody=" <!DOCTYPE html><html><body>Doop</body></html>"
        relaunch()
        awaitText("Server update needed")
        safetyBody=safetyState().put("termsVersion","2").toString()
        compose.onNodeWithText("Retry").performScrollTo().performClick()
        awaitText("Update Doop")
        compose.onNodeWithText("Agree and continue").assertDoesNotExist()
        assertFalse(safetyRequests.contains("POST /api/safety/terms"))
        safetyBody="{}"
        relaunch()
        awaitText("Retry")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
        safetyBody=null
        relaunch()
        awaitText("Community guidelines")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
    }

    private fun openCanvasPanel(title:String) {
        compose.onNodeWithContentDescription("Canvas menu").performClick()
        compose.onNodeWithText(title).performScrollTo().performClick()
    }

    private fun closeReportedPanel(title: String) {
        compose.onNodeWithContentDescription("Close").performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText(title).fetchSemanticsNodes().isEmpty() }
    }

    private fun report(kind:String,id:String,count:Int) {
        awaitText("Harassment or bullying")
        compose.onNodeWithText("Harassment or bullying")
            .performScrollTo().assertIsDisplayed().performClick().assertIsSelected()
        compose.onNodeWithText("Send report").assertIsEnabled().assertIsDisplayed().performClick()
        compose.waitUntil(10000) { submittedReports.size==count &&
            compose.onAllNodesWithText("Send report").fetchSemanticsNodes().isEmpty() }
        val report=submittedReports.last()
        assertEquals("board",report.getString("canvasId"))
        assertEquals(kind,report.getString("kind"))
        assertEquals(id,report.getString("targetId"))
        assertEquals("Harassment or bullying",report.getString("reason"))
    }

    @Test fun reportFrameAndAiTaskKeepTheRightTargetAfterRetry() {
        tasks.add(obj("id" to "ai","agentName" to "Doop","status" to "done"))
        addFrameToTestCanvas()
        openCanvasPanel("Frames")
        compose.onNodeWithContentDescription("Report frame Untitled frame").performClick()
        reportFailure=true
        compose.onNodeWithText("Spam or scams").performScrollTo().performClick()
        compose.onNodeWithText("Send report").performClick()
        awaitText("Couldn’t send report.")
        assertTrue(submittedReports.isEmpty())
        reportFailure=false
        report("frame",frames.single().getString("id"),1)
        closeReportedPanel("Frames")
        openCanvasPanel("Agent tasks")
        compose.onNodeWithContentDescription("Report task by Doop").performClick()
        report("task","ai",2)
    }

    @Test fun reportOfflineMemberAndCommentThenBlockUpcomingComments() {
        created=true
        fun incoming(id:String)=obj("id" to id,"pageId" to "page-one","from" to "Sam",
            "fromUserId" to "other","text" to id,"at" to 100)
        comments.add(incoming("first"))
        comments.add(incoming("reply").put("from", "Design agent").put("parentId", "first").put("authorKind", "agent"))
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitEditableCanvas()
        openCanvasPanel("People")
        awaitText("Sam")
        compose.onNodeWithContentDescription("Actions for Sam").performClick()
        compose.onNodeWithText("Report person").performClick()
        report("user","other",1)
        closeReportedPanel("People on this canvas")
        openCanvasPanel("Comments")
        awaitText("first")
        compose.onNodeWithContentDescription("Comment actions for Design agent").performClick()
        compose.onNodeWithText("Block person").assertDoesNotExist()
        compose.onNodeWithText("Report person").assertDoesNotExist()
        compose.onNodeWithText("Report comment").assertExists()
        androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()
            .sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
        compose.waitUntil(5000) { compose.onAllNodesWithText("Report comment").fetchSemanticsNodes().isEmpty() }
        compose.onNodeWithContentDescription("Comment actions for Sam").performClick()
        compose.onNodeWithText("Report comment").performClick()
        report("comment","first",2)
        compose.onNodeWithContentDescription("Comment actions for Sam").performClick()
        compose.onNodeWithText("Block person").performClick()
        compose.onNodeWithText("Block").performClick()
        awaitText("No open comments on this page.")
        assertTrue(blocked)
        broadcast(obj("type" to "comment","comment" to incoming("second")))
        broadcast(obj("type" to "comment","comment" to incoming("visible").put("fromUserId","test-user")))
        awaitText("visible")
        compose.onNodeWithText("second").assertDoesNotExist()
        relaunch()
        awaitText("New canvas")
        compose.onNodeWithContentDescription("Settings").performClick()
        compose.onNodeWithText("Blocked people").performScrollTo().performClick()
        awaitText("Sam")
        compose.onNodeWithText("Unblock").performClick()
        awaitText("Unblock Sam?")
        compose.onNode(hasText("Unblock") and hasAnyAncestor(hasAnyDescendant(hasText("Unblock Sam?")))).performClick()
        awaitText("No blocked people")
        assertFalse(blocked)
    }

    @Test fun expiredSessionShowsSignInInsteadOfNetworkError() {
        sessionFailure=401
        scenario=ActivityScenario.launch(Intent(context,MainActivity::class.java))
        awaitText("Email")
        compose.onNodeWithText("Retry").assertDoesNotExist()
    }

    @Test fun failedStartupCanClearASavedSessionWithoutOpeningLibrary() {
        launchSignedIn()
        sessionFailure=503
        signOutResponse=MockResponse().setResponseCode(503)
        relaunch()
        awaitText("Retry")
        compose.onNodeWithText("Sign out").performScrollTo().performClick()
        awaitText(localSignOutNotice)
        sessionFailure=null
        relaunch()
        awaitText("Email")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
    }

    @Test fun signOutRevokesSessionAndRejectsLateCookiesFromBackgroundClient() {
        openAccountSettings()
        val address=ServerAddress.parse(server.url("/").toString(),true)
        val backgroundCookies=SessionCookies(context,address)
        val oldCookies=backgroundCookies.loadForRequest(address.url)
        assertTrue(oldCookies.isNotEmpty())
        compose.onNodeWithText("Sign out").performScrollTo().performClick()
        awaitText("Email")
        compose.onNodeWithText(localSignOutNotice).assertDoesNotExist()
        assertEquals(listOf("POST /api/auth/sign-out"),accountRequests)

        backgroundCookies.saveFromResponse(address.url,oldCookies)
        assertTrue(backgroundCookies.loadForRequest(address.url).isEmpty())
        relaunch()
        awaitText("Email")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
    }

    @Test fun stalledSignOutHasFeedbackAndDoesNotBlockLocalLogout() {
        signOutResponse=MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
        openAccountSettings()
        compose.onNodeWithText("Sign out").performScrollTo().performClick()
        compose.onNodeWithText("Signing out…").assertIsDisplayed().assertHasNoClickAction()
        val address = ServerAddress.parse(server.url("/").toString(), true)
        assertFalse(SessionCookies(context, address).hasSavedSession)
        compose.onNodeWithText("Sign out").assertDoesNotExist()
        compose.waitUntil(10000) {compose.onAllNodesWithText(localSignOutNotice).fetchSemanticsNodes().isNotEmpty()}
        compose.onNodeWithText("Email").assertExists()
        assertEquals(listOf("POST /api/auth/sign-out"),accountRequests)
    }

    @Test fun profileAndDefaultModelStayNative() {
        openAccountSettings()
        compose.onNodeWithText("Manage account").performClick()
        awaitText("Edit display name")
        compose.onNodeWithText("Plan and billing").assertDoesNotExist()
        compose.onNodeWithText("Profile and security").assertDoesNotExist()
        compose.onNodeWithText("Edit display name").performClick()
        awaitText("Display name")
        compose.onNodeWithText("Display name").performTextReplacement("New name")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithText("Save").performClick()
        awaitText("Delete account")
        compose.onNodeWithContentDescription("Close").performClick()
        awaitText("New name")
        assertEquals(listOf("POST /api/auth/update-user"), accountRequests)
        compose.onNodeWithText("Model accounts").performScrollTo().performClick()
        awaitText("Anthropic")
        compose.onNodeWithText("OpenAI").assertIsSelected()
        compose.onNodeWithText("ChatGPT").assertIsNotEnabled()
        compose.onNodeWithText("Signed out · Reconnect in Doop on the web or desktop.").assertExists()
        compose.onNodeWithText("Anthropic").performClick()
        compose.waitUntil(5_000) { defaultRunner == "anthropic-key" }
        compose.onNodeWithText("Model accounts").performScrollTo().performClick()
        awaitText("Anthropic")
        compose.onNodeWithText("Anthropic").assertIsSelected()
    }

    @Test fun signedOutDefaultHidesItsModelsAndCanSwitchAccounts() {
        defaultRunner = "chatgpt"
        created = true
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Signed out")
        lateinit var app: AppModel
        checkNotNull(scenario).onActivity { app = androidx.lifecycle.ViewModelProvider(it)[AppModel::class.java] }
        val refused = runBlocking(Dispatchers.Main) { runCatching { app.chooseModel("chatgpt", "gpt") } }
        assertTrue(refused.exceptionOrNull() is IllegalStateException)
        compose.onNodeWithText("Signed out").performClick()
        awaitText("Model accounts")
        compose.onNodeWithText("GPT model").assertDoesNotExist()
        compose.onNodeWithText("Model accounts").performClick()
        awaitText("Anthropic")
        compose.onNodeWithText("Anthropic").performClick()
        awaitText("Other model")
        assertEquals("anthropic-key", defaultRunner)
    }

    @Test fun closingDuringModelSaveAllowsReopeningAndOfflineDesktopIsDisabled() {
        rejectRunner = true
        defaultRunner = "claude-local"
        created = true
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Claude Plan")
        compose.onNodeWithText("Claude Plan").performClick()
        awaitText("Model accounts")
        compose.onNodeWithText("Model accounts").performClick()
        awaitText("Anthropic")
        compose.onNode(isSelectable() and hasText("Claude Plan")).assertIsSelected().assertIsNotEnabled()
        val gate = CountDownLatch(1)
        runnerGate = gate
        try {
            compose.onNodeWithText("Anthropic").performClick()
            assertTrue(runnerRequested.await(5, TimeUnit.SECONDS))
            compose.onNodeWithContentDescription("Close").performClick()
            compose.waitUntil(5_000) { compose.onAllNodesWithText("Anthropic").fetchSemanticsNodes().isEmpty() }
        } finally { gate.countDown() }
        awaitText(unconfirmedModel)
        compose.onNodeWithText("OK").performClick()
        compose.onNodeWithText("Claude Plan").performClick()
        awaitText("Model accounts")
        compose.onNodeWithText("Model accounts").performClick()
        awaitText("Anthropic")
        compose.onNodeWithText("Anthropic").assertIsEnabled()
    }

    @Test fun dismissedModelSheetStillAppliesDelayedAccountChange() {
        created = true
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Fast model")
        compose.onNodeWithText("Fast model").performClick()
        awaitText("Model accounts")
        compose.onNodeWithText("Connect a model account").assertDoesNotExist()
        compose.onNodeWithText("Model accounts").performClick()
        awaitText("Anthropic")
        val gate = CountDownLatch(1)
        runnerGate = gate
        try {
            compose.onNodeWithText("Anthropic").performClick()
            assertTrue(runnerRequested.await(5, TimeUnit.SECONDS))
            Espresso.pressBack()
            compose.waitUntil(5_000) { compose.onAllNodesWithText("Anthropic").fetchSemanticsNodes().isEmpty() }
            compose.onNodeWithText("Switching…").assertIsNotEnabled()
        } finally { gate.countDown() }
        compose.waitUntil(5_000) { defaultRunner == "anthropic-key" }
        compose.waitUntil(5_000) { compose.onAllNodesWithText("Other model").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("Other model").performClick()
        compose.onNode(hasText("Other model") and isSelectable()).assertIsSelected()
        compose.onNodeWithText("Careful model").assertDoesNotExist()
    }

    @Test fun signOutWhileChangingModelDiscardsLateFailure() {
        openAccountSettings()
        compose.onNodeWithText("Model accounts").performScrollTo().performClick()
        awaitText("Anthropic")
        val gate = CountDownLatch(1)
        rejectRunner = true
        runnerGate = gate
        try {
            compose.onNodeWithText("Anthropic").performClick()
            assertTrue(runnerRequested.await(5, TimeUnit.SECONDS))
            compose.onNodeWithContentDescription("Close").performClick()
            awaitText("Saving…")
            compose.onNodeWithText("Sign out").performScrollTo().performClick()
            awaitText("Email")
        } finally { gate.countDown() }
        compose.onNodeWithText(unconfirmedModel).assertDoesNotExist()
        compose.onNodeWithText("Saving…").assertDoesNotExist()
    }

    @Test fun lostConfirmationReloadsTheCommittedAccount() {
        loseRunnerResponse = true
        created = true
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Fast model")
        compose.onNodeWithText("Fast model").performClick()
        awaitText("Model accounts")
        compose.onNodeWithText("Model accounts").performClick()
        awaitText("Anthropic")
        compose.onNodeWithText("Anthropic").performClick()
        awaitText(unconfirmedModel)
        compose.onNodeWithText("OK").performClick()
        awaitText("Other model")
        assertEquals("anthropic-key", defaultRunner)
        compose.onNodeWithText("Fast model").assertDoesNotExist()
    }

    @Test fun paymentRequiredDoesNotDisplayPurchaseInstructions() = runBlocking {
        val client = DoopClient(context, ServerAddress.parse(server.url("/").toString(), true))
        try {
            val error = runCatching { client.data("/plan-required") }.exceptionOrNull()
            assertEquals("Your current plan doesn’t include this action.", error?.message)
        } finally { client.close() }
    }

    @Test fun billingCancellationFailureKeepsAccountSignedIn() {
        accountsResponse = response(JSONArray(listOf(obj("providerId" to "google"))))
        val message = "We couldn’t confirm cancellation of your workspace plan. Your account is still active. Try again or contact support."
        deleteAccountResponse = response(obj("message" to message)).setResponseCode(409)
        openAccountSettings()
        compose.onNodeWithText("Manage account").performClick()
        awaitText("Delete account")
        compose.onNodeWithText("Delete account").performClick()
        awaitText("Delete account?")
        compose.onNodeWithText("Check workspace ownership and billing first.", substring = true).assertExists()
        compose.onNodeWithText("Delete").performClick()
        awaitText(message)
        compose.onNodeWithText("Cancel").performClick()
        relaunch()
        awaitText("New canvas")
    }

    @Test fun deleteIsSeparateFromSignOutAndFailuresKeepTheAccountSignedIn() {
        openAccountSettings()
        compose.onNodeWithText("Sign out").assertExists()
        compose.onNodeWithText("Delete account").assertDoesNotExist()
        compose.onNodeWithText("Manage account").performClick()
        awaitText("Delete account")
        compose.onNodeWithText("Edit display name").assertExists()
        val credentials=accountsResponse
        accountsResponse=MockResponse().setResponseCode(503)
        compose.onNodeWithText("Delete account").performClick()
        awaitText("Couldn’t check your account. Try again.")
        compose.onNodeWithText("Delete account?").assertDoesNotExist()

        accountsResponse=credentials
        compose.onNodeWithText("Delete account").performClick()
        awaitText("Delete account?")
        val confirm=compose.onNode(hasText("Delete") and
            hasAnyAncestor(hasAnyDescendant(hasText("Delete account?"))))
        confirm.performClick()
        awaitText("Enter your password.")
        assertEquals(listOf("GET /api/auth/list-accounts","GET /api/auth/list-accounts"),accountRequests)
        compose.onNodeWithText("Password").performTextInput("wrong-fixture-password")
        compose.onNodeWithText("Password").performImeAction()
        Espresso.closeSoftKeyboard()
        assertFalse("Keyboard Done must not delete the account",accountRequests.any {it.startsWith("POST")})
        confirm.performClick()
        awaitText("Incorrect password.")
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithContentDescription("Close").performClick()
        assertEquals("POST /api/auth/delete-user",accountRequests.single {it.startsWith("POST")})
        relaunch()
        awaitText("New canvas")
    }

    @Test fun providerOnlyAccountShowsPendingCheckAndCanCancelWithoutDeleting() {
        accountsResponse=response(JSONArray(listOf(obj("providerId" to "google"))))
        val gate=CountDownLatch(1)
        accountCheckGate=gate
        openAccountSettings()
        compose.onNodeWithText("Manage account").performClick()
        awaitText("Delete account")
        try {
            compose.onNodeWithText("Delete account").performScrollTo().performClick()
            compose.onNodeWithText("Checking account…").assertIsDisplayed()
                .assert(!(hasClickAction() and isEnabled()))
            compose.onNodeWithText("Delete account?").assertDoesNotExist()
        } finally { gate.countDown() }
        awaitText("Delete account?")
        compose.onNode(hasText("android@example.test",substring=true) and hasAnyAncestor(isDialog())).assertIsDisplayed()
        compose.onNodeWithText("Password").assertDoesNotExist()
        compose.onNodeWithText("Cancel").performClick()
        awaitText("Delete account")
        compose.onNodeWithContentDescription("Close").performClick()
        compose.onNodeWithText("Sign out").assertExists()
        assertEquals(listOf("GET /api/auth/list-accounts"),accountRequests)
    }

    @Test fun expiredProviderConfirmationKeepsTheSessionAndExplainsHowToRetry() {
        accountsResponse=response(JSONArray(listOf(obj("providerId" to "google"))))
        deleteAccountResponse=response(obj("message" to "Session is not fresh")).setResponseCode(400)
        openAccountSettings()
        compose.onNodeWithText("Manage account").performClick()
        awaitText("Delete account")
        compose.onNodeWithText("Delete account").performScrollTo().performClick()
        awaitText("Delete account?")
        compose.onNodeWithText("Delete").performClick()
        awaitText("Sign out and sign in again before deleting your account.")
        compose.onNodeWithText("Cancel").performClick()
        awaitText("Delete account")
        assertEquals(1,accountRequests.count {it=="POST /api/auth/delete-user"})
        relaunch()
        awaitText("New canvas")
    }

    @Test fun successfulAccountDeletionClearsOnlyTheConfirmedSession() {
        deleteAccountResponse=response(obj("success" to true))
        openAccountSettings()
        compose.onNodeWithText("Manage account").performClick()
        awaitText("Delete account")
        compose.onNodeWithText("Delete account").performScrollTo().performClick()
        awaitText("Delete account?")
        compose.onNodeWithText("Password").performTextInput("fixture-password")
        Espresso.closeSoftKeyboard()
        assertFalse(accountRequests.any {it.startsWith("POST")})
        compose.onNodeWithText("Delete").performClick()
        awaitText("Email")
        assertEquals("POST /api/auth/delete-user",accountRequests.single {it.startsWith("POST")})
        relaunch()
        awaitText("Email")
        compose.onNodeWithText("New canvas").assertDoesNotExist()
    }

    @Test fun switchingServersSurvivesSettingsDismissalAndCanRetryFailedRestore() {
        MockWebServer().use { next ->
            val sessionChecks = AtomicInteger()
            next.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
                override fun dispatch(request: RecordedRequest) = when (request.path) {
                    "/api/auth/get-session" ->
                        if (sessionChecks.incrementAndGet() == 1)
                            MockResponse().setHeadersDelay(250, TimeUnit.MILLISECONDS).setResponseCode(503)
                        else response("null")
                    "/api/oidc-config" -> response(obj("microsoft" to true))
                    else -> MockResponse().setResponseCode(404)
                }
            }
            next.start()
            openAccountSettings()
            compose.onNodeWithText("Server address").performScrollTo().performClick()
            awaitText("Use this server")
            compose.onNode(hasSetTextAction()).performTextReplacement(next.url("/").toString())
            Espresso.closeSoftKeyboard()
            compose.onNodeWithText("Use this server").performClick()
            awaitText("Retry")
            compose.onNodeWithText("Retry").performClick()
            awaitText("Email")
            compose.waitUntil(10000) {compose.onAllNodesWithText("Microsoft",substring=true).fetchSemanticsNodes().isNotEmpty()}
            assertEquals(2, sessionChecks.get())
            compose.onNodeWithText("Sign in with Google").assertDoesNotExist()
        }
    }

    @Test fun liveRoleChangesLimitEditsAndCommentsWithoutClosingTheCanvas() {
        openNewFrameProperties()
        broadcast(obj("type" to "role", "role" to "view"))
        awaitText("You no longer have permission to edit this canvas.")
        Espresso.pressBack()
        awaitText("View only")
        compose.onNodeWithContentDescription("Prompt").assertDoesNotExist()
        compose.onNodeWithContentDescription("Add frame").assertDoesNotExist()
        compose.onNodeWithContentDescription("Comments").performClick()
        awaitText("Comments")
        compose.onNodeWithText("Write a comment").assertDoesNotExist()
        broadcast(obj("type" to "role", "role" to "comment"))
        awaitText("Write a comment")
        Espresso.pressBack()
        awaitText("Can comment")
        broadcast(obj("type" to "role", "role" to "edit"))
        awaitEditableCanvas()
    }

    @Test fun revocationClosesTheEditorAndItsOpenInspector() {
        openNewFrameProperties()
        created = false
        sockets.single().close(4403, "no access")
        awaitText("You no longer have access to this canvas.")
        compose.onNodeWithText("OK").performClick()
        awaitText("New canvas")
        compose.onNodeWithText("Frame HTML").assertDoesNotExist()
        compose.onNodeWithText("Android test canvas").assertDoesNotExist()
    }

    @Test fun oversizedCanvasOffersSharingAndRetryWithoutAnEmptyEditor() {
        oversizedCanvas=true
        created=true
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Can’t open this canvas")
        compose.onNodeWithText("Share canvas link").assertIsEnabled()
        compose.onNodeWithText("Open in browser").assertDoesNotExist()
        compose.onNodeWithContentDescription("Add frame").assertDoesNotExist()
        compose.onNodeWithContentDescription("Back to library").performClick()
        awaitText("New canvas")
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Can’t open this canvas")
        oversizedCanvas=false
        compose.onNodeWithText("Retry").performScrollTo().performClick()
        awaitEditableCanvas()
        compose.onNodeWithContentDescription("Add frame").assertIsEnabled()
    }

    @Test fun missingCanvasInitAllowsManualRetryAndRestoresEditing() {
        sendCanvasInit=false
        created=true
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Retry")
        compose.onNodeWithContentDescription("Add frame").assertIsNotEnabled()
        sendCanvasInit=true
        compose.onNodeWithText("Retry").performClick()
        awaitEditableCanvas()
        compose.onNodeWithText("Retry").assertDoesNotExist()
        compose.onNodeWithContentDescription("Add frame").assertIsEnabled()
    }

    @Test fun lateProviderButtonsKeepTheEmailDraftAndFocus() {
        val discovery = CountDownLatch(1)
        providerConfig = obj("github" to true, "emailPasswordSignup" to false)
        providerGate = discovery
        try {
            scenario = ActivityScenario.launch(Intent(context, MainActivity::class.java))
            awaitText("Email")
            compose.onNodeWithText("Create an account", substring = true).performScrollTo().performClick()
            awaitText("Name")
            compose.onNodeWithText("Email").performTextInput("design@example.test")
        } finally {
            discovery.countDown()
        }
        awaitText("Sign in with GitHub")
        compose.onNodeWithText("Create an account", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Create account").assertDoesNotExist()
        compose.onNodeWithText("design@example.test").assertIsFocused().assertIsDisplayed()
    }

    @Test fun doubleTapZoomsAndFitPublishesTheRestingViewport() {
        created = true
        frames.add(obj(
            "id" to "frame-1", "canvasId" to "board", "pageId" to "page-one",
            "name" to "Poster", "width" to 390, "height" to 844, "x" to 0, "y" to 0,
            "z" to 1, "updatedAt" to 2000, "html" to "<body>Poster</body>",
        ))
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitEditableCanvas()
        val fit = compose.onNodeWithContentDescription("Fit canvas")
        compose.waitForIdle()
        viewportZoom = 0.0
        fit.performClick()
        compose.waitUntil(5000) { viewportZoom > 0 }
        val initial = viewportZoom
        compose.onRoot().performTouchInput {
            doubleClick(androidx.compose.ui.geometry.Offset(center.x, height * .36f))
        }
        compose.waitUntil(5000) { viewportZoom > initial * 1.8 }
        compose.onNodeWithContentDescription("Copy selection").assertIsDisplayed()
        fit.performClick()
        compose.waitUntil(5000) { viewportZoom in (initial * .5)..(initial * 1.01) }

        compose.onNodeWithContentDescription("Ask about the whole canvas").performClick()
        compose.onNodeWithContentDescription("Prompt").performTextInput("Update every frame")
        Espresso.closeSoftKeyboard()
        compose.onRoot().performTouchInput {
            doubleClick(androidx.compose.ui.geometry.Offset(center.x, height * .36f))
        }
        compose.waitUntil(5000) { viewportZoom > initial * 1.8 }
        compose.onNodeWithContentDescription("Send prompt").performClick()
        compose.waitUntil(5000) { queued != null }
        assertFalse(queued!!.has("scope"))
    }

    @Test fun motionKeepsOneAccessibleActionAndPreservesThePromptDraft() {
        created=true
        launchSignedIn()
        val library=compose.onNodeWithText("Android test canvas")
        repeat(2) {
            compose.onNodeWithContentDescription("List view").performClick()
            compose.onNodeWithContentDescription("List view").assertDoesNotExist()
            library.assertIsDisplayed()
            compose.onNodeWithContentDescription("Grid view").performClick()
            compose.onNodeWithContentDescription("Grid view").assertDoesNotExist()
        }
        library.performClick()
        awaitEditableCanvas()
        val prompt=compose.onNodeWithContentDescription("Prompt")
        prompt.performTextInput("Keep this draft with @media queries")
        Espresso.closeSoftKeyboard()
        repeat(2) {
            compose.onNodeWithContentDescription("Hide prompt").performClick()
            prompt.assertDoesNotExist()
            compose.onNodeWithContentDescription("Add frame").assertIsDisplayed()
            compose.onNodeWithContentDescription("Show prompt").performClick()
            prompt.assertTextContains("Keep this draft with @media queries")
            compose.onNodeWithContentDescription("Show prompt").assertDoesNotExist()
        }
        compose.onNodeWithContentDescription("Add context").performClick()
        awaitText("Agents")
        compose.onNodeWithText("People").performClick()
        compose.onNodeWithText("UX Lead").assertDoesNotExist()
        compose.onNodeWithText("Frames").performClick()
        compose.onNodeWithText("Android Tester").assertDoesNotExist()
        compose.onNodeWithText("Agents").performClick().assertIsSelected()
        compose.onNodeWithText("UX Lead").assertIsDisplayed()
        compose.onNodeWithText("People").performClick()
        compose.onNodeWithText("Android Tester").performClick()
        prompt.assertTextContains("Keep this draft with @media queries")
        assertNull(queued)
    }

    @Test fun selectorsKeepLargeTouchTargets() {
        created=true
        launchSignedIn()
        fun checkTarget(target:SemanticsNodeInteraction) {
            target.assertHasClickAction().assertHeightIsAtLeast(48.dp).assertWidthIsAtLeast(48.dp)
        }
        checkTarget(compose.onNodeWithText("All workspaces"))
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Fast model")
        checkTarget(compose.onNodeWithContentDescription("Pages"))
        val model=compose.onNodeWithText("Fast model")
        checkTarget(model)
        model.performTouchInput { click() }
        awaitText("Choose a model")
        compose.onNode(hasText("Fast model") and isSelectable()).assertIsSelected()
    }

    @Test fun sharedCanvasDeleteFollowsWorkspaceRole() {
        created=true
        sharedWorkspaceRole="member"
        launchSignedIn()
        compose.onNodeWithContentDescription("Canvas actions").performClick()
        awaitText("Rename")
        compose.onNodeWithText("Delete canvas").assertDoesNotExist()
        Espresso.pressBack()
        sharedWorkspaceRole="admin"
        relaunch()
        awaitText("Android test canvas")
        compose.onNodeWithContentDescription("Canvas actions").performClick()
        awaitText("Delete canvas")
        compose.onNodeWithText("Delete canvas").assertHasClickAction()
        assertEquals(0,canvasDeletes.get())
    }

    @Test fun revokedCanvasPermissionKeepsTheTileAndShowsAnInlineError() {
        created=true
        canvasDeleteForbidden=true
        launchSignedIn()
        compose.onNodeWithContentDescription("Canvas actions").performClick()
        awaitText("Delete canvas")
        compose.onNodeWithText("Delete canvas").performScrollTo().performClick()
        awaitText("Delete canvas?")
        compose.onNodeWithText("Delete").performClick()
        val error="You don’t have permission to delete this canvas."
        awaitText(error)
        compose.onNode(hasText(error) and hasAnyAncestor(isDialog())).assertIsDisplayed()
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithText("Android test canvas").assertIsDisplayed()
        assertEquals(1,canvasDeletes.get())
    }

    @Test fun duplicateUsesTheSuccessfulStatusEvenIfTheUnusedBodyIsInterrupted() {
        created = true
        launchSignedIn()
        compose.onNodeWithContentDescription("Canvas actions").performClick()
        awaitText("Duplicate")
        libraryUnavailable = true
        compose.onNodeWithText("Duplicate").performClick()
        awaitText("Canvas duplicated. Pull down to refresh.")
    }

    @Test fun canvasDeleteCanCancelThenCommitsOnceEvenIfRefreshFails() {
        created=true
        launchSignedIn()
        fun openConfirmation() {
            compose.onNodeWithContentDescription("Canvas actions").performClick()
            awaitText("Delete canvas")
            compose.onNodeWithText("Delete canvas").performScrollTo().assertHeightIsAtLeast(48.dp).performClick()
            awaitText("Delete canvas?")
            compose.onNode(hasText("Android test canvas",substring=true) and hasAnyAncestor(isDialog())).assertIsDisplayed()
        }
        openConfirmation()
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithText("Delete canvas?").assertDoesNotExist()
        assertEquals(0,canvasDeletes.get())
        openConfirmation()
        val gate = CountDownLatch(1)
        deleteGate = gate
        try {
            compose.onNodeWithText("Delete").performClick()
            compose.waitUntil(5000) { canvasDeletes.get() == 1 }
            checkNotNull(scenario).recreate()
        } finally { gate.countDown() }
        awaitText("Your next idea starts here")
        compose.onNodeWithText("Android test canvas").assertDoesNotExist()
        compose.onNodeWithText("Delete canvas?").assertDoesNotExist()
        assertEquals(1,canvasDeletes.get())
    }

    @Test fun searchExpandsKeepsFocusOnClearAndBackRemovesCommittedFilter() {
        created=true
        launchSignedIn()
        val field=compose.onNode(hasSetTextAction())
        compose.onNodeWithContentDescription("List view").assertIsDisplayed()
        field.assertIsNotFocused()
        val restingWidth=field.getUnclippedBoundsInRoot().width
        field.performClick().assertIsFocused()
        compose.onNodeWithContentDescription("Exit search").assertIsDisplayed()
        field.performTextInput("missing")
        awaitText("No canvases found")
        field.assertIsFocused()
        val editingWidth=field.getUnclippedBoundsInRoot().width
        assertTrue("Search width $restingWidth → $editingWidth",editingWidth>restingWidth)
        compose.onNodeWithContentDescription("Clear search").performClick()
        field.assertIsFocused()
        compose.onNodeWithText("Android test canvas").assertIsDisplayed()
        field.performTextInput("missing")
        field.performImeAction()
        Espresso.closeSoftKeyboard()
        field.assertIsNotFocused().assertTextContains("missing")
        compose.onNodeWithContentDescription("Exit search").assertDoesNotExist()
        compose.onNodeWithText("No canvases found").assertIsDisplayed()
        Espresso.pressBack()
        compose.onNodeWithText("Android test canvas").assertIsDisplayed()
        compose.onNodeWithContentDescription("Clear search").assertDoesNotExist()
        field.performTextInput("missing")
        compose.onNodeWithContentDescription("Exit search").performClick()
        field.assertIsNotFocused()
        compose.onNodeWithText("Android test canvas").assertIsDisplayed()
    }

    @Test fun wholeCanvasPromptSurvivesRotationWithASelectedFrame() {
        addFrameToTestCanvas()
        compose.onNodeWithText("Untitled frame").performClick()
        compose.onNodeWithContentDescription("Ask about the whole canvas").performClick()
        compose.onNodeWithContentDescription("Duplicate selection").assertIsDisplayed()
        compose.onNodeWithContentDescription("Prompt").performTextInput("Update every frame")
        Espresso.closeSoftKeyboard()
        checkNotNull(scenario).recreate()
        awaitEditableCanvas()
        compose.onNodeWithContentDescription("Prompt").assertTextContains("Update every frame")
        compose.onNodeWithContentDescription("Send prompt").performClick()
        compose.waitUntil(10000) {queued!=null}
        assertFalse(queued!!.has("scope"))
    }

    private fun addFrameToTestCanvas() {
        created = true
        launchSignedIn()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitEditableCanvas()
        compose.onNodeWithContentDescription("Add frame").performClick()
        awaitText("Untitled frame")
    }

    private fun openNewFrameProperties() {
        addFrameToTestCanvas()
        compose.onNodeWithContentDescription("Frame properties").performClick()
        awaitText("Frame HTML")
    }

    @Test fun propertiesKeepUnsavedHtmlAndNameAcrossRotation() {
        openNewFrameProperties()
        val draft = "<body>Keep this draft</body>"
        compose.onNodeWithText("Name").performTextReplacement("Unpublished")
        compose.onNodeWithContentDescription("Frame HTML").performTextReplacement(draft)
        Espresso.closeSoftKeyboard()
        checkNotNull(scenario).recreate()
        awaitText("Unpublished")
        compose.onNodeWithContentDescription("Frame HTML").assertTextContains(draft)
        assertTrue(framePatches.isEmpty())
        compose.onNodeWithContentDescription("Close").performClick()
        awaitText("Discard changes?")
        compose.onNodeWithText("Discard").performClick()
        awaitEditableCanvas()
        compose.onNodeWithContentDescription("Frame properties").performClick()
        awaitText("Frame HTML")
        compose.onNodeWithText("Name").assertTextContains("Untitled frame")
        compose.onNodeWithContentDescription("Save changes").assertIsNotEnabled()
    }

    @Test fun frameLockAndUnlockStayInPropertiesAndSaveAgainstTheLatestVersion() {
        openNewFrameProperties()
        val initialVersion = frames.single().getLong("updatedAt")
        val toggle = hasText("Lock frame") and isToggleable()
        val lock = compose.onNode(toggle)
        val name = compose.onNodeWithText("Name")
        lock.performScrollTo().assertHeightIsAtLeast(48.dp).assertIsOff().performClick()
        compose.waitUntil(5000) {
            compose.onAllNodes(toggle and isOn() and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        name.assert(!isEditable())
        compose.onNodeWithContentDescription("Frame HTML").assert(!isEditable())
        lock.performClick()
        compose.waitUntil(5000) {
            compose.onAllNodes(toggle and isOff() and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
        name.performTextReplacement("Poster")
        Espresso.closeSoftKeyboard()
        lock.assertIsNotEnabled()
        compose.onNodeWithContentDescription("Save changes").performClick()
        compose.waitUntil(5000) { compose.onAllNodes(toggle).fetchSemanticsNodes().isEmpty() }
        assertEquals("Poster", frames.single().getString("name"))
        assertEquals(3, framePatches.size)
        framePatches.forEachIndexed { index, patch ->
            assertEquals(initialVersion + index, patch.getLong("expectedUpdatedAt"))
            assertEquals(2, patch.length())
        }
        assertTrue(framePatches[0].getBoolean("locked"))
        assertFalse(framePatches[1].getBoolean("locked"))
        assertEquals("Poster", framePatches[2].getString("name"))
    }

    @Test fun collaboratorChangesProtectTheDraftAndBlockStaleSaves() {
        openNewFrameProperties()
        compose.onNodeWithText("Name").performTextReplacement("Local draft")
        Espresso.closeSoftKeyboard()
        val remote = JSONObject(frames.single().toString())
            .put("name", "Updated elsewhere")
            .put("updatedAt", ++version)
        frames[0] = remote
        broadcast(obj("type" to "frame:updated", "frame" to remote))
        awaitText("This frame changed. Reopen properties to see the latest version.")
        compose.onNodeWithText("Name").assertTextContains("Local draft")
        compose.onNodeWithContentDescription("Save changes").assertIsNotEnabled()
        compose.onNodeWithText("Lock frame").assertIsNotEnabled()
        compose.onNodeWithContentDescription("Close").performClick()
        awaitText("Discard changes?")
        compose.onNodeWithText("Discard").performClick()
        compose.onNodeWithContentDescription("Frame properties").performClick()
        awaitText("Frame HTML")
        compose.onNodeWithText("Name").assertTextContains("Updated elsewhere")
        assertTrue(framePatches.isEmpty())
    }

    @Test fun expandingAndCollapsingTheEditorPreservesTheDraftUntilDiscard() {
        openNewFrameProperties()
        val original = frames.single().getString("html")
        val draft = "<body><p>Updated artwork</p></body>"
        val expand = compose.onNodeWithContentDescription("Expand editor")
        val code = compose.onNodeWithContentDescription("Frame HTML")
        expand.performScrollTo().performClick()
        code.performTextReplacement(draft)
        Espresso.closeSoftKeyboard()
        Espresso.pressBack()
        code.assertTextContains(draft)
        expand.performScrollTo().performClick()
        code.assertTextContains(draft)
        compose.onNodeWithContentDescription("Collapse editor").performClick()
        compose.onNodeWithContentDescription("Close").performClick()
        awaitText("Discard changes?")
        compose.onNodeWithText("Discard").performClick()
        code.assertDoesNotExist()
        assertEquals(original, frames.single().getString("html"))
        assertTrue(framePatches.isEmpty())
    }

    @Test fun invalidFrameDimensionsStayLocalUntilCorrected() {
        openNewFrameProperties()
        val save = compose.onNodeWithContentDescription("Save changes")
        val message = "Use a value from 1 to 10,000 px."
        for ((label, input) in listOf("Width" to "NaN", "Width" to "0", "Height" to "10001")) {
            val field = compose.onNodeWithText(label)
            field.performTextReplacement(input)
            Espresso.closeSoftKeyboard()
            save.assertIsEnabled().performClick()
            awaitText(message)
            compose.onNodeWithText(message).assertIsDisplayed()
            field.performTextReplacement(if (label == "Width") "480,5" else "10000")
            compose.onNodeWithText(message).assertDoesNotExist()
        }
        assertTrue(framePatches.isEmpty())
        Espresso.closeSoftKeyboard()
        save.performClick()
        compose.waitUntil(5000) { compose.onAllNodesWithText("Frame HTML").fetchSemanticsNodes().isEmpty() }
        assertEquals(480.5, frames.single().getDouble("width"), 0.0)
        assertEquals(10000, frames.single().getInt("height"))
    }

    @Test fun elementPropertiesIdentifyTheSelectionAndKeepFrameControlsInScope() {
        addFrameToTestCanvas()
        scenario!!.onActivity { activity ->
            val app = androidx.lifecycle.ViewModelProvider(activity)[AppModel::class.java]
            val model = checkNotNull(app.board)
            val frame = checkNotNull(model.selected)
            model.element = ElementSelection(
                frame.id, frame.html, "body > p", "p", "What will you make?", 120f, 410f, 150f, 24f,
            )
        }
        compose.onNodeWithContentDescription("Element properties").performClick()
        awaitText("Selected element")
        compose.onNodeWithText("Selected element").assertIsDisplayed()
        compose.onNodeWithText("150 × 24 px").assertIsDisplayed()
        compose.onNodeWithText("Name").assertTextContains("Untitled frame")
        compose.onNode(isToggleable() and hasText("Lock frame")).performScrollTo().assertIsOff()
        compose.onNodeWithContentDescription("Close").performClick()
        compose.onNodeWithContentDescription("Canvas menu").performClick()
        compose.onNodeWithText("Frames").performScrollTo().performClick()
        compose.onNodeWithContentDescription("Properties for Untitled frame").performClick()
        awaitText("Frame HTML")
        compose.onNodeWithText("Selected element").assertDoesNotExist()
    }

    @Test fun contextPickerAndUnsavedFrameChanges() {
        created=true
        launchSignedIn()
        compose.onNodeWithText("New canvas").performClick()
        awaitText("Canvas name")
        compose.onNodeWithText("Canvas name").assertIsFocused().performImeAction()
        awaitText("Enter a name.")
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithText("Android test canvas").performClick()
        awaitText("Fast model")
        compose.onNodeWithContentDescription("Add context").performClick()
        awaitText("Agents")
        compose.onNodeWithText("Agents").assertIsSelected()
        compose.onNodeWithText("People").performClick().assertIsSelected()
        compose.onNodeWithText("Android Tester").assertIsDisplayed()
        compose.onNodeWithText("Frames").performClick().assertIsSelected()
        awaitText("No frames yet")
        Espresso.pressBack()
        compose.waitUntil(5000) {compose.onAllNodesWithContentDescription("Add frame").fetchSemanticsNodes().isNotEmpty()}
        compose.onNodeWithContentDescription("Add frame").performClick()
        awaitText("Untitled frame")
        compose.onNodeWithContentDescription("Frame properties").performClick()
        awaitText("Frame HTML")
        compose.onNodeWithContentDescription("Save changes").assertIsNotEnabled()
        compose.onNodeWithText("Name").performTextReplacement("Unsaved")
        Espresso.closeSoftKeyboard()
        compose.onNodeWithContentDescription("Close").performClick()
        awaitText("Discard changes?")
        compose.onNodeWithText("Keep editing").performClick()
        compose.onNodeWithText("Unsaved").assertExists()
        Espresso.pressBack()
        awaitText("Discard changes?")
        compose.onNodeWithText("Discard").performClick()
        compose.onNodeWithText("Frame HTML").assertDoesNotExist()
        assertEquals("Untitled frame",frames.first().getString("name"))
    }

    private fun followSwitch() = compose.onNode(isToggleable() and hasText("Follow working agents"))
    private fun isFollowing() =
        context.getSystemService(android.app.NotificationManager::class.java).activeNotifications.any { it.id == 410 }

    private fun grantNotifications() {
        if (android.os.Build.VERSION.SDK_INT >= 33)
            androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation
                .grantRuntimePermission(context.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun followCurrentTask() {
        grantNotifications()
        created = true
        tasks.add(obj("id" to "running", "agentName" to "Doop", "startedAt" to 1))
        openAccountSettings()
        followSwitch().performClick()
        compose.waitUntil(10_000) { isFollowing() }
        followSwitch().assertIsOn()
    }

    @Test fun unclaimedTaskDoesNotStartBackgroundMonitoring() {
        grantNotifications()
        created = true
        tasks.add(obj("id" to "pending", "agentName" to "", "startedAt" to 1))
        launchSignedIn("Android test canvas")
        compose.onNodeWithText("Agent working").assertDoesNotExist()
        compose.onNodeWithContentDescription("Working agents").performClick()
        awaitText("1 queued")
        compose.onNodeWithText("No active tasks").assertDoesNotExist()
        Espresso.pressBack()
        compose.onNodeWithContentDescription("Settings").performClick()
        awaitText("Manage account")
        followSwitch().performClick()
        awaitText("No active tasks to follow.")
        followSwitch().assertIsOff()
        assertFalse(isFollowing())
    }

    @Test fun backgroundFollowingStartsAndStopsWithVisibleNotification() {
        followCurrentTask()
        followSwitch().performClick()
        compose.waitUntil(10_000) { !isFollowing() }
        followSwitch().assertIsOff()
    }

    @Test fun followingStopsWhenOriginalTaskReturnsToTheQueueEvenIfAnotherStarts() {
        followCurrentTask()
        libraryUnavailable = true
        val manager = context.getSystemService(android.app.NotificationManager::class.java)
        compose.waitUntil(23_000) {
            manager.activeNotifications.any {
                it.id == 410 && it.notification.extras.getString(android.app.Notification.EXTRA_TITLE) == "Reconnecting to Doop…"
            }
        }
        libraryUnavailable = false
        tasks[0] = obj("id" to "running", "agentName" to "", "startedAt" to 1)
        tasks.add(obj("id" to "new", "agentName" to "Doop", "startedAt" to 2))
        compose.waitUntil(23_000) { !isFollowing() }
        followSwitch().assertIsOff()
    }

    @Test fun notificationStopActionEndsTheCurrentBatch() {
        followCurrentTask()
        val manager = context.getSystemService(android.app.NotificationManager::class.java)
        val notification = manager.activeNotifications.single { it.id == 410 }.notification
        context.startActivity(Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("canvasId", "board"))
        androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().waitForIdleSync()
        followSwitch().assertIsOn()
        notification.contentIntent.send()
        awaitEditableCanvas()
        notification.actions.single().actionIntent.send()
        compose.waitUntil(10_000) { !isFollowing() }
        compose.onNodeWithContentDescription("Back to library").performClick()
        awaitText("New canvas")
        compose.onNodeWithContentDescription("Settings").performClick()
        awaitText("Manage account")
        followSwitch().assertIsOff()
    }

    @Test fun signingOutStopsMonitoring() {
        followCurrentTask()
        compose.onNodeWithText("Sign out").performScrollTo().performClick()
        awaitText("Email")
        compose.waitUntil(10_000) { !isFollowing() }
    }

    @Test fun interleavedUndoPreservesRemoteHtmlAndCreatedFrame() = runBlocking {
        val client = DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
        client.data("/api/auth/sign-in/email","POST",obj("email" to "android@example.test","password" to "fixture"))
        val scope = CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
        val model = withContext(Dispatchers.Main) { CanvasModel("board",client,"A",scope).also { it.start() } }
        try { withContext(Dispatchers.Main) {
            withTimeout(15000) { while (!model.connected) delay(25) }
            for (earlierHtml in listOf(true,false)) {
                model.addFrame()
                val id = model.selected!!.id
                val initial = frames.first { it.getString("id") == id }
                if (earlierHtml) model.patchFrame(model.selected!!,obj("html" to "H1"))
                initial.put("html","H2").put("updatedAt",++version)
                broadcast(obj("type" to "frame:updated","frame" to initial))
                withTimeout(15000) { while (model.selected?.html != "H2") delay(25) }
                model.patchFrame(model.selected!!,obj("name" to "renamed"))
                model.undo()
                assertEquals("Untitled frame",initial.getString("name"))
                assertFalse(model.canUndo)
                model.undo()
                assertEquals("H2",frames.first { it.getString("id")==id }.getString("html"))
            }
        }} finally { withContext(Dispatchers.Main) { model.dispose() }; scope.cancel(); client.close() }
    }

    @Test fun copyOnlySharesSelectedMarkupAndBothClipboardFormatsPaste() {
        launchSignedIn()
        compose.waitForIdle()
        val html = "<body><div id='card'>SELECTED_A</div><p>UNSELECTED_B</p></body>"
        val source = Frame("private-frame-id","private-canvas-id","private-frame-name",0f,0f,300f,100f,html)
        val el = ElementSelection(source.id,html,"#card","div#card","",0f,0f,100f,100f)
        val scope = CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
        val client = DoopClient(context,ServerAddress.parse(server.url("/").toString(),true))
        val model = CanvasModel("board",client,"A",scope)
        runBlocking(Dispatchers.Main) {
            val clipboard = context.getSystemService(android.content.ClipboardManager::class.java)
            try {
                model.start()
                withTimeout(15000) { while (!model.connected) delay(25) }
                model.addFrame()
                SelectionActions.copy(context,source,el)
                val clip = checkNotNull(clipboard.primaryClip)
                val item = clip.getItemAt(0)
                val raw = checkNotNull(clip.description.extras?.getString("doop.selection"))
                val metadata = JSONObject(raw)
                assertEquals(setOf("markup"),metadata.keys().asSequence().toSet())
                assertEquals(metadata.getString("markup"),item.htmlText)
                for (value in listOf(item.htmlText.orEmpty(),item.text.toString(),raw)) {
                    assertTrue(value.contains("SELECTED_A"))
                    for (marker in listOf("UNSELECTED_B",source.id,source.canvasId,source.name))
                        assertFalse("Unrelated data on clipboard",value.contains(marker))
                }
                SelectionActions.paste(context,model)
                assertTrue(model.selected!!.html.contains("SELECTED_A"))
                assertFalse(model.selected!!.html.contains("UNSELECTED_B"))
                SelectionActions.copy(context,source,null)
                SelectionActions.paste(context,model)
                assertEquals(source.html,model.selected!!.html)
                assertEquals(2,frames.size)
            } finally {
                if (android.os.Build.VERSION.SDK_INT>=28) clipboard.clearPrimaryClip()
                model.dispose()
                scope.cancel()
                client.close()
            }
        }
    }
}
