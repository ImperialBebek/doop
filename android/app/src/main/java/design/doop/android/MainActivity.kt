package design.doop.android

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {
    private val app: AppModel by viewModels()
    private val notifications =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (app.settings && app.user != null && !app.signingOut) {
                if (granted) app.updateFollowAgents(true)
                else app.error = "Allow notifications to follow working agents."
            }
        }

    fun followAgents() {
        if (
            Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
                    android.content.pm.PackageManager.PERMISSION_GRANTED
        )
            notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        else app.updateFollowAgents(true)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val splash = installSplashScreen()
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= 31) splash.setOnExitAnimationListener { it.remove() }
        if (savedInstanceState == null) handle(intent)
        setContent { DoopTheme { DoopApp(app) } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent) {
        intent.data?.let { if (it.scheme == "doop" && it.host == "auth") app.handleAuth(it) }
        if (intent.component?.className == "$packageName.FollowedCanvas")
            intent.getStringExtra("canvasId")?.let { app.openFromNotification(it) }
    }

    override fun onStart() {
        super.onStart()
        app.updateForeground(true)
    }

    override fun onStop() {
        app.updateForeground(false)
        super.onStop()
    }
}

private enum class Destination {
    Opening,
    Recovery,
    SignIn,
    Guidelines,
    Library,
    Canvas,
    Settings,
}

@Composable
private fun Modifier.screenEntrance(destination: Destination): Modifier {
    val previous = remember { mutableStateOf(destination) }
    val from = remember(destination) { previous.value }
    SideEffect { previous.value = destination }
    if (
        from == destination ||
            destination == Destination.Opening ||
            !android.animation.ValueAnimator.areAnimatorsEnabled()
    )
        return this
    val direction =
        when {
            destination == Destination.Settings || destination == Destination.Canvas -> 1
            from == Destination.Settings || from == Destination.Canvas -> -1
            else -> 0
        }
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val progress = remember(destination) { Animatable(0f) }
    val spec = MaterialTheme.motionScheme.defaultEffectsSpec<Float>()
    LaunchedEffect(progress) { progress.animateTo(1f, spec) }
    return graphicsLayer {
        val remaining = 1f - progress.value
        alpha = 1f - .82f * remaining
        if (direction == 0) translationY = 8.dp.toPx() * remaining
        else translationX = (if (rtl) -18.dp else 18.dp).toPx() * direction * remaining
    }
}

@Composable
fun DoopApp(app: AppModel) {
    val screens = rememberSaveableStateHolder()
    val previews = remember(app.client, app.user?.string("id")) { CanvasPreviews() }
    val board = app.board
    val destination =
        when {
            app.settings -> Destination.Settings
            app.loading -> Destination.Opening
            app.restoreFailed -> Destination.Recovery
            app.user == null -> Destination.SignIn
            app.safety?.termsAccepted != true -> Destination.Guidelines
            board != null -> Destination.Canvas
            else -> Destination.Library
        }
    Surface(
        Modifier.fillMaxSize().screenEntrance(destination),
        color = MaterialTheme.colorScheme.background,
    ) {
        when (destination) {
            Destination.Settings -> SettingsScreen(app)
            Destination.Canvas -> key(board) { CanvasScreen(app, checkNotNull(board)) }
            Destination.Opening -> OpeningWorkspace()
            Destination.Recovery -> ConnectionRecovery(app)
            Destination.Guidelines -> CommunityGuidelines(app)
            Destination.SignIn ->
                screens.SaveableStateProvider("auth-${app.client.server.origin}") {
                    SignInScreen(app)
                }
            Destination.Library ->
                screens.SaveableStateProvider(
                    "library-${app.client.server.origin}-${app.user?.string("id")}"
                ) {
                    LibraryScreen(app, previews)
                }
        }
        if (app.switchToBoard != null && board != null) {
            val busy = board.busy || board.selectionBusy || board.sendingPrompt || board.postingComment || app.submittingDialog
            DoopDialog(
                title = "Switch canvases?",
                onDismissRequest = { app.finishSwitch(false) },
                text = { Text("Switching will discard unsaved drafts and clear undo history for this canvas.") },
                confirmButton = {
                    TextButton(onClick = { app.finishSwitch(true) }, enabled = !busy) { Text("Switch") }
                },
                dismissButton = { TextButton(onClick = { app.finishSwitch(false) }) { Text("Cancel") } },
            )
        }
        app.error?.let { message -> ErrorDialog(message) { app.error = null } }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun OpeningWorkspace() {
    var showProgress by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(600)
        showProgress = true
    }
    Box(
        Modifier.fillMaxSize().clearAndSetSemantics {
            contentDescription = "Opening your workspace"
            progressBarRangeInfo = ProgressBarRangeInfo.Indeterminate
        },
        contentAlignment = Alignment.Center,
    ) {
        Image(
            painterResource(R.drawable.doop_launch_mark),
            contentDescription = null,
            contentScale = ContentScale.None,
        )
        if (showProgress) {
            LoadingIndicator(Modifier.offset(y = 84.dp).size(30.dp))
        }
    }
}

@Composable
private fun ConnectionRecovery(app: AppModel) {
    Column(
        Modifier.fillMaxSize()
            .safeDrawingPadding()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Column(Modifier.widthIn(max = 396.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            EmptyMessage(
                "Can’t reach Doop",
                "Check your connection or the server address for ${app.client.server.url.host}.",
                DoopIcons.Globe,
            )
            Button(
                onClick = { app.restore() },
                enabled = !app.signingOut,
                shape = MaterialTheme.shapes.small,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
            ) {
                Text("Retry")
            }
            TextButton(onClick = { app.settings = true }, enabled = !app.signingOut) {
                Text("Server settings")
            }
            if (app.signingOut) PendingAccountAction("Signing out…", centered = true)
            else if (app.client.cookies.hasSavedSession)
                TextButton(onClick = { app.signOut() }) { Text("Sign out") }
        }
    }
}

internal fun openBrowser(context: android.content.Context, url: String): Boolean =
    try {
        CustomTabsIntent.Builder().build().launchUrl(context, url.toUri())
        true
    } catch (_: android.content.ActivityNotFoundException) {
        false
    }
