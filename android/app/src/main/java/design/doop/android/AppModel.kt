package design.doop.android

import android.app.Application
import android.net.Uri
import androidx.compose.foundation.text.input.clearText
import androidx.compose.runtime.*
import androidx.core.content.edit
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.*
import org.json.JSONObject

class AppModel(application: Application): AndroidViewModel(application) {
    private val prefs = application.getSharedPreferences("settings",0)
    var client by mutableStateOf(DoopClient(application, ServerAddress.parse(prefs.getString("server","https://doop.design")!!, BuildConfig.DEBUG)))
        private set
    var user by mutableStateOf<JSONObject?>(null)
    internal var safety by mutableStateOf<CommunitySafety?>(null)
        private set
    private var pendingBoardId: String? = null
    internal var switchToBoard by mutableStateOf<String?>(null)
        private set
    internal var submittingDialog by mutableStateOf(false)
    var canvases by mutableStateOf<List<JSONObject>>(emptyList())
    var workspaces by mutableStateOf<List<JSONObject>>(emptyList())
    var providers by mutableStateOf(JSONObject())
    var loading by mutableStateOf(true)
    var error by mutableStateOf<String?>(null)
    var signingOut by mutableStateOf(false)
        private set
    var verificationEmail by mutableStateOf<String?>(null)
        private set
    fun dismissVerification() { verificationEmail = null }
    var localSignOut by mutableStateOf(false)
    var restoreFailed by mutableStateOf(false)
        private set
    private var restoreGeneration = 0
    private var libraryRevision = 0
    var board by mutableStateOf<CanvasModel?>(null)
    var settings by mutableStateOf(false)
    private var foreground = false
    var translucentControls by mutableStateOf(prefs.getBoolean("translucentControls",true))
        private set
    fun updateTranslucentControls(enabled:Boolean) {
        translucentControls=enabled
        prefs.edit { putBoolean("translucentControls",enabled) }
    }
    val followAgents get() = AgentFollowService.following
    var checkingTasks by mutableStateOf(false)
        private set
    var followNotice by mutableStateOf<String?>(null)
        private set
    internal var switchingModelAccount by mutableStateOf(false)
        private set

    init { restore() }
    fun action(block: suspend () -> Unit) {
        val current = client
        viewModelScope.launch {
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (current === client) error = e.message ?: "Something went wrong. Try again."
            }
        }
    }

    fun restore() = action { restoreNow() }

    internal suspend fun switchModelAccount(provider: String) = saveModelAccount { api ->
        api.json("/api/agent-runners/default", "PUT", obj("provider" to provider)).also {
            check(it.string("default") == provider)
        }
    }

    internal suspend fun chooseModel(kind: String, value: String) {
        val selected = board?.let { AccountModelSelection.parse(it.modelAccount) }
        check(selected?.kind == kind && selected.options.any { it.string("id") == value }) {
            "Your model account changed. Reopen the picker."
        }
        saveModelAccount { api ->
            val path = api.server.url.newBuilder().addPathSegments("api/model-account").addPathSegment(kind).build()
            api.json(path.encodedPath, "PATCH", obj("model" to value)).also {
                val saved = AccountModelSelection.parse(it)
                check(saved?.kind == kind && saved.model == value)
            }
        }
    }

    private suspend fun saveModelAccount(save: suspend (DoopClient) -> JSONObject) {
        if (switchingModelAccount || signingOut) return
        val api = client
        val userId = user?.string("id") ?: return
        fun current() = client === api && user?.string("id") == userId && !signingOut
        viewModelScope.async {
            switchingModelAccount = true
            try {
                val updated = save(api)
                if (current()) board?.updateModelAccount(updated)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (current()) {
                    board?.refreshModelAccount()
                    error = "Couldn’t confirm the change. Check Model accounts before trying again."
                }
            } finally {
                if (client === api) switchingModelAccount = false
            }
        }.await()
    }

    private suspend fun restoreNow(notice: String? = null) {
        val current = client
        val generation = ++restoreGeneration
        fun latest() = current === client && generation == restoreGeneration
        loading = true
        if (board != null) closeBoard()
        restoreFailed = false
        safety = null
        error = notice
        if (providers.length() == 0) viewModelScope.launch { fetchProviders(current) }
        try {
            val session = withTimeoutOrNull(12_000) { current.data("/api/auth/get-session") }
                ?: throw java.io.IOException("The server took too long to respond.")
            if (!latest()) return
            val restored = if (session.isBlank() || session == "null") null else JSONObject(session).optJSONObject("user")
            val userId = restored?.string("id")
            if (userId == null || user != null && user?.string("id") != userId) clearAccountData()
            if (userId == null) return
            user = restored
            verificationEmail = null
            localSignOut = false
            val rules = withTimeoutOrNull(12_000) { current.loadSafety() }
                ?: throw java.io.IOException("The server took too long to respond.")
            if (!latest()) return
            safety = rules
            if (rules.termsAccepted) {
                withTimeoutOrNull(15_000) { reload() }
                    ?: error("Couldn’t load your canvases. Pull down to retry.")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!latest()) return
            if (e is ApiException && e.status == 401) {
                clearAccountData()
            } else {
                if (safety != null) throw e
                restoreFailed = true
                return
            }
        } finally {
            if (latest()) {
                loading = false
                if (safety?.termsAccepted == true) pendingBoardId?.let(::openBoard)
            }
        }
    }

    internal suspend fun acceptGuidelines() {
        val current = client
        val rules = checkNotNull(safety)
        val userId = checkNotNull(user?.string("id"))
        fun latest() = current === client && user?.string("id") == userId && rules === safety
        try {
            current.acceptGuidelines(rules)
        } catch (e: ApiException) {
            if (e.status == 409 && latest()) {
                val refreshed = current.loadSafety()
                if (latest() && !refreshed.termsAccepted) safety = refreshed
            }
            throw e
        }
        if (latest()) restore()
    }

    internal suspend fun updateBlock(canvasId: String?, person: Collaborator, block: Boolean) {
        val current = client
        val rules = checkNotNull(safety)
        check(rules.termsAccepted)
        current.updateBlock(canvasId, person.id, block)
        if (current !== client || rules !== safety) return
        val remaining = rules.blockedUsers.filterNot { it.id == person.id }
        safety = rules.copy(blockedUsers = if (block) remaining + person else remaining)
    }

    private suspend fun fetchProviders(current: DoopClient) {
        try {
            val config = current.json("/api/oidc-config")
            if (current === client) providers = config
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }
    suspend fun reload() {
        val current=client
        val revision = libraryRevision
        try {
            val (items,spaces) = coroutineScope {
                val a=async { current.list("/api/canvases") }
                val b=async { current.json("/api/workspaces").objects("workspaces") }
                a.await() to b.await()
            }
            if(current === client && revision == libraryRevision) {
                canvases=items.sortedByDescending { it.optLong("updatedAt") }
                workspaces=spaces
            }
        } catch(e:ApiException) {
            if (current !== client || revision != libraryRevision) return
            if (e.status == 401) clearAccountData()
            throw e
        }
    }
    suspend fun signIn(email:String,password:String,name:String?) {
        val body=obj("email" to email.trim(),"password" to password).apply { name?.let { put("name",it.trim()) } }
        val current = client
        current.data(if(name==null) "/api/auth/sign-in/email" else "/api/auth/sign-up/email","POST",body)
        if (current !== client) return
        verificationEmail = if (name != null) email.trim() else null
        restoreNow()
        if (current === client && !restoreFailed && user == null && name == null)
            error = "Doop couldn’t start a session. Check your email and try signing in again."
    }
    fun providerUrl(provider:String): Uri {
        val attempt=AuthAttempt.create(client.server.origin)
        prefs.edit().putString("authChallenge",attempt.challenge).putString("authOrigin",attempt.origin).putLong("authStarted",attempt.started).commit()
        return Uri.parse(attempt.origin+"/desktop/signin").buildUpon().appendQueryParameter("provider",provider).appendQueryParameter("challenge",attempt.challenge).build()
    }
    fun handleAuth(uri:Uri) = action {
        val challenge=prefs.getString("authChallenge",null) ?: return@action
        val attempt=AuthAttempt(challenge,prefs.getString("authOrigin","")!!,prefs.getLong("authStarted",0))
        val token=attempt.token(java.net.URI(uri.toString())) ?: error("This sign-in link has expired or does not match your request. Try again.")
        require(attempt.origin==client.server.origin) { "The sign-in server changed. Try again." }
        prefs.edit().remove("authChallenge").remove("authOrigin").remove("authStarted").commit()
        val current = client
        current.data("/api/auth/one-time-token/verify","POST",obj("token" to token))
        if (current === client) restoreNow()
    }
    fun changeServer(text: String) {
        check(!signingOut) { "Wait for sign-out to finish." }
        val address = ServerAddress.parse(text, BuildConfig.DEBUG)
        resetSession(address, forgetCookies = false)
        providers = JSONObject()
        restore()
    }

    fun signOut() {
        if (signingOut) return
        updateFollowAgents(false)
        signingOut = true
        val current = client
        action {
            try {
                val confirmed = try {
                    withTimeoutOrNull(4_000) { current.signOut() } != null
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    false
                }
                if (current === client) {
                    resetSession(current.server, forgetCookies = true)
                    localSignOut = !confirmed
                }
            } finally {
                signingOut = false
            }
        }
    }

    private fun clearAccountData() {
        newCanvasName = null
        creatingCanvas = false
        closeBoard()
        updateFollowAgents(false)
        user = null
        safety = null
        libraryRevision++
        canvases = emptyList()
        workspaces = emptyList()
    }

    private fun resetSession(address: ServerAddress, forgetCookies: Boolean) {
        clearAccountData()
        if (forgetCookies) client.cookies.clear()
        client.close()
        prefs.edit {
            putString("server", address.origin)
            remove("authChallenge")
            remove("authOrigin")
            remove("authStarted")
        }
        client = DoopClient(getApplication(), address)
        switchingModelAccount = false
        settings = false
        error = null
        loading = false
        restoreFailed = false
        localSignOut = false
        verificationEmail = null
        if (forgetCookies && providers.length() == 0) {
            val current = client
            viewModelScope.launch { fetchProviders(current) }
        }
    }
    internal suspend fun updateDisplayName(name: String) {
        require(name.isNotBlank())
        val current = client
        val account = checkNotNull(user)
        val result = current.json("/api/auth/update-user", "POST", obj("name" to name))
        check(result.optBoolean("status")) { "Couldn’t update your name. Try again." }
        if (current === client && user === account)
            user = JSONObject(account.toString()).put("name", name)
    }

    suspend fun hasPassword()=client.list("/api/auth/list-accounts").any { it.optString("providerId")=="credential" }
    suspend fun deleteAccount(password:String?) {
        val current = client
        try {
            current.data("/api/auth/delete-user","POST",JSONObject().apply { password?.let { put("password",it) } })
        } catch (e: ApiException) {
            if (password == null && e.status == 400)
                error("Sign out and sign in again before deleting your account.")
            throw e
        }
        if (current === client) resetSession(current.server, forgetCookies = true)
    }
    suspend fun deleteCanvas(id: String) {
        val current = client
        val canvas = canvases.find { it.string("id") == id } ?: return
        check(canDeleteCanvas(canvas, user?.string("id"), workspaces)) {
            "You no longer have permission to delete this canvas."
        }
        try {
            current.data("/api/canvases/$id", "DELETE")
        } catch (e: ApiException) {
            if (e.status == 403) error("You don’t have permission to delete this canvas.")
            if (e.status != 404 || e.message != "not found") throw e
        }
        if (current === client) removeCanvasFromLibrary(id)
    }

    private fun removeCanvasFromLibrary(id: String) {
        libraryRevision++
        canvases = canvases.filterNot { it.string("id") == id }
    }

    internal fun closeUnavailableBoard(model: CanvasModel, reason: String) {
        if (board !== model) return
        closeBoard()
        removeCanvasFromLibrary(model.id)
        action { restoreNow(reason) }
    }

    internal var newCanvasName by mutableStateOf<String?>(null)
    internal var creatingCanvas by mutableStateOf(false)
        private set

    internal fun submitCanvas(name: String, workspaceId: String?) {
        if (creatingCanvas) return
        creatingCanvas = true
        val current = client
        action {
            try {
                createCanvas(name, workspaceId)
                if (current === client) newCanvasName = null
            } catch (e: java.io.IOException) {
                if (e is ApiException) throw e
                error("Couldn’t reach Doop. Check your connection and try again.")
            } finally {
                if (current === client) creatingCanvas = false
            }
        }
    }

    suspend fun createCanvas(name:String,workspaceId:String?) {
        check(safety?.termsAccepted == true)
        val current = client
        val result=current.json("/api/canvases","POST",obj("name" to name.trim().ifBlank { "Untitled canvas" }).apply { workspaceId?.let { put("workspaceId",it) } })
        if (current === client && user != null) openBoard(result.getString("id"))
    }
    internal fun sendPrompt(model: CanvasModel) {
        if (board !== model || model.sendingPrompt || model.promptTargetChanged) return
        model.sendingPrompt = true
        val prompt = model.prompt.text.toString()
        val refs = model.references
        val agent = model.assignment
        action {
            try {
                model.queue(prompt, agent, refs)
                if (model.prompt.text.toString() == prompt) model.prompt.clearText()
                if (model.references == refs) model.references = emptyList()
                if (model.assignment == agent) model.assignment = null
            } finally {
                model.sendingPrompt = false
            }
        }
    }

    internal fun postComment(model: CanvasModel) {
        if (board !== model || model.postingComment) return
        model.postingComment = true
        action {
            try {
                model.postDraft()
            } finally {
                model.postingComment = false
            }
        }
    }

    internal fun openFromNotification(id: String) {
        if (board == null || board?.id == id) {
            switchToBoard = null
            openBoard(id)
        } else {
            switchToBoard = id
        }
    }

    internal fun finishSwitch(open: Boolean) {
        val target = switchToBoard ?: return
        switchToBoard = null
        if (open) openBoard(target)
    }

    fun openBoard(id:String) {
        if (loading || safety?.termsAccepted != true) {
            if (loading || user != null || restoreFailed) pendingBoardId = id
            return
        }
        pendingBoardId = null
        settings = false
        if (board?.id == id) return
        board?.dispose()
        board = CanvasModel(id, client, user?.optString("name") ?: "Android", viewModelScope)
        if (foreground) board?.start()
    }
    fun closeBoard() { switchToBoard = null;pendingBoardId = null;board?.dispose();board=null }
    fun updateForeground(value:Boolean) {
        foreground=value
        if (value) board?.start() else board?.stop()
    }

    fun updateFollowAgents(value: Boolean) {
        followNotice = null
        if (!value) {
            AgentFollowService.stop(getApplication())
            return
        }
        if (checkingTasks || followAgents || signingOut || user == null || safety?.termsAccepted != true) return
        val api = client
        val account = user
        checkingTasks = true
        action {
            try {
                val batch = FollowBatch.from(api.list("/api/canvases"))
                if (client !== api || user !== account || signingOut || !foreground || !settings) return@action
                if (batch == null) followNotice = "No active tasks to follow."
                else AgentFollowService.start(getApplication(), api.server, batch)
            } finally {
                checkingTasks = false
            }
        }
    }
    override fun onCleared() { board?.dispose();client.close() }
}
