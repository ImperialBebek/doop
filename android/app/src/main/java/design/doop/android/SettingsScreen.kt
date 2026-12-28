package design.doop.android

import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SettingsScreen(app: AppModel) {
    BackHandler { app.settings = false }
    val context = LocalContext.current
    val user = app.user
    val name = user?.string("name")?.trim()?.takeIf { it.isNotBlank() } ?: "Doop account"
    val email = user?.optString("email").orEmpty()
    var server by rememberSaveable { mutableStateOf(app.client.server.origin) }
    var editingServer by rememberSaveable { mutableStateOf(false) }
    var modelAccounts by rememberSaveable { mutableStateOf(false) }
    var blockedPeople by rememberSaveable { mutableStateOf(false) }
    var managingAccount by
        rememberSaveable(app.client.server.origin, user?.string("id")) { mutableStateOf(false) }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Settings", style = MaterialTheme.typography.titleLarge) },
                colors =
                    TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.background
                    ),
                navigationIcon = { Tool("Back", DoopIcons.ArrowBack) { app.settings = false } },
            )
        }
    ) { padding ->
        Column(
            Modifier.padding(padding)
                .consumeWindowInsets(padding)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(Modifier.widthIn(max = 600.dp).fillMaxWidth()) {
                if (user != null) {
                    AccountProfile(name, email, enabled = !app.signingOut) {
                        managingAccount = true
                    }
                    SettingsGroup("Agents") {
                        SettingsSwitch(
                            "Follow working agents",
                            when {
                                app.checkingTasks -> "Checking for active tasks…"
                                app.followAgents -> "Notifications stop when these tasks finish."
                                else -> app.followNotice ?: "Show notifications until current tasks finish."
                            },
                            DoopIcons.AutoAwesome,
                            app.followAgents,
                            enabled = !app.checkingTasks && !app.signingOut && app.safety?.termsAccepted == true,
                        ) {
                            if (it) (context as? MainActivity)?.followAgents()
                            else app.updateFollowAgents(false)
                        }
                        if (app.safety?.termsAccepted == true)
                            ActionRow(
                                "Model accounts",
                                DoopIcons.Key,
                                value = if (app.switchingModelAccount) "Saving…" else null,
                                opensPanel = true,
                            ) {
                                modelAccounts = true
                            }
                    }
                }
                SettingsGroup("Connection") {
                    ActionRow(
                        "Server address",
                        DoopIcons.Globe,
                        detail = app.client.server.origin,
                    ) {
                        server = app.client.server.origin
                        editingServer = true
                    }
                }
                if (android.os.Build.VERSION.SDK_INT >= 31)
                    SettingsGroup("Appearance") {
                        SettingsSwitch(
                            "Translucent canvas controls",
                            "Show artwork behind the toolbar.",
                            DoopIcons.Layers,
                            app.translucentControls,
                            onCheckedChange = app::updateTranslucentControls,
                        )
                    }
                SettingsGroup("Help and legal") {
                    if (user != null && app.safety?.termsAccepted == true)
                        ActionRow("Blocked people", DoopIcons.Block, opensPanel = true) {
                            blockedPeople = true
                        }
                    ActionRow("Contact support", DoopIcons.ChatBubbleOutline) {
                        try {
                            context.startActivity(
                                Intent(Intent.ACTION_SENDTO, "mailto:support@doop.design".toUri())
                            )
                        } catch (_: android.content.ActivityNotFoundException) {
                            app.error = "Email support@doop.design from your preferred email app."
                        }
                    }
                    LegalLinks(app)
                }
                if (user != null) {
                    Spacer(Modifier.height(16.dp))
                    ActionGroup {
                        if (app.signingOut) PendingAccountAction("Signing out…")
                        else ActionRow("Sign out", DoopIcons.Exit) { app.signOut() }
                    }
                }
                Text(
                    "Doop ${BuildConfig.VERSION_NAME}",
                    Modifier.align(Alignment.CenterHorizontally).padding(24.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
    if (editingServer)
        ActionDialog(
            "Server address",
            { editingServer = false },
            "Use this server",
            {
                if (server.trim().trimEnd('/') != app.client.server.origin)
                    app.changeServer(server.trim())
                editingServer = false
            },
        ) { _, busy ->
            Text("Use doop.design or enter the HTTPS address of your own Doop server.")
            DoopField(
                server,
                { server = it },
                "Server address",
                enabled = !busy,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            )
        }
    if (managingAccount && user != null && !app.signingOut)
        AccountPanel(app, name, email) { managingAccount = false }
    if (modelAccounts && user != null && app.safety?.termsAccepted == true)
        ModelAccountsPanel(app) { modelAccounts = false }
    if (blockedPeople && user != null && app.safety?.termsAccepted == true)
        BlockedPeoplePanel(app) { blockedPeople = false }
}

@Composable
private fun AccountProfile(name: String, email: String, enabled: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val shape = MaterialTheme.shapes.large
    val interactions = remember { MutableInteractionSource() }
    Surface(
        onClick = onClick,
        enabled = enabled,
        modifier =
            Modifier.fillMaxWidth().feedback(interactions, shape, enabled).semantics {
                role = Role.Button
            },
        interactionSource = interactions,
        shape = shape,
        color = colors.surfaceVariant,
        contentColor = colors.onSurface,
    ) {
        Column {
            Row(
                Modifier.padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Initials(name, 52)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        name,
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (email.isNotBlank())
                        Text(
                            email,
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.onSurfaceVariant,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                }
            }
            ActionDivider()
            Row(
                Modifier.fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    "Manage account",
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.labelLarge,
                )
                val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
                Icon(
                    DoopIcons.ExpandMore,
                    null,
                    Modifier.size(18.dp).rotate(if (rtl) 90f else -90f),
                    tint = colors.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun AccountPanel(app: AppModel, name: String, email: String, onDismiss: () -> Unit) {
    var editingName by androidx.compose.runtime.retain.retain { mutableStateOf(false) }
    if (editingName) {
        var draft by rememberSaveable { mutableStateOf(name) }
        ActionDialog(
            "Edit display name",
            { editingName = false },
            onConfirm = {
                app.updateDisplayName(draft.trim())
                editingName = false
            },
            confirmEnabled = draft.isNotBlank() && draft.trim() != name,
        ) { _, busy ->
            DoopField(draft, { draft = it }, "Display name", enabled = !busy)
        }
        return
    }
    var passwordRequired by remember { mutableStateOf<Boolean?>(null) }
    passwordRequired?.let { required ->
        DeleteAccountDialog(app, required, email.ifBlank { name }) { passwordRequired = null }
        return
    }
    val largeText = LocalDensity.current.fontScale > 1.25f
    Panel(
        "Manage account",
        onDismiss,
        subtitle = email.ifBlank { name },
        leading =
            if (largeText) null
            else {
                { Initials(name, 46) }
            },
        subtitleLines = 3,
    ) {
        val scope = rememberCoroutineScope()
        var checking by remember { mutableStateOf(false) }
        var error by remember { mutableStateOf<String?>(null) }
        val scroll = rememberScrollState()
        Column(Modifier.verticalScroll(scroll)) {
            ActionGroup {
                ActionRow("Edit display name", DoopIcons.Person, detail = name, opensPanel = true) {
                    if (!checking) editingName = true
                }
                DeleteAction("Delete account", checking) {
                    if (checking || passwordRequired != null) return@DeleteAction
                    checking = true
                    error = null
                    scope.launch {
                        try {
                            passwordRequired = app.hasPassword()
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            error = "Couldn’t check your account. Try again."
                        } finally {
                            checking = false
                        }
                    }
                }
                error?.let {
                    Text(
                        it,
                        Modifier.padding(start = 49.dp, end = 14.dp, bottom = 14.dp).semantics {
                            liveRegion = LiveRegionMode.Polite
                        },
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    LaunchedEffect(it) { scroll.animateScrollTo(Int.MAX_VALUE) }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DeleteAccountDialog(
    app: AppModel,
    passwordRequired: Boolean,
    identity: String,
    onDismiss: () -> Unit,
) {
    val password = remember { TextFieldState() }
    var invalid by remember { mutableStateOf(false) }
    ActionDialog(
        "Delete account?",
        onDismiss,
        "Delete",
        {
            invalid = passwordRequired && password.text.isEmpty()
            if (!invalid)
                app.deleteAccount(if (passwordRequired) password.text.toString() else null)
        },
        destructive = true,
    ) { _, busy ->
        val server = app.client.server
        val density = LocalDensity.current
        var focused by remember { mutableStateOf(false) }
        val compact = focused && density.fontScale > 1.2f && WindowInsets.isImeVisible
        Column(verticalArrangement = Arrangement.spacedBy(if (compact) 2.dp else 8.dp)) {
            Text(
                identity,
                maxLines = if (compact) 1 else Int.MAX_VALUE,
                overflow = TextOverflow.Ellipsis,
                style =
                    if (compact) MaterialTheme.typography.labelMedium
                    else MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (!compact && server.origin != "https://doop.design")
                Text(server.url.host, style = MaterialTheme.typography.bodySmall)
            Text(
                "This permanently deletes your account and any canvases you own that have neither a workspace nor other members. Sharing a link alone won’t keep them. Check workspace ownership and billing first.",
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        if (passwordRequired) {
            LaunchedEffect(password.text) { if (password.text.isNotEmpty()) invalid = false }
            val revealPassword = remember { BringIntoViewRequester() }
            PasswordField(
                password,
                Modifier.bringIntoViewRequester(revealPassword).onFocusChanged {
                    focused = it.hasFocus
                },
                enabled = !busy,
                invalid = invalid,
            )
            val ime = WindowInsets.ime
            if (focused)
                LaunchedEffect(ime, density) {
                    snapshotFlow { ime.getBottom(density) }
                        .collectLatest { bottom ->
                            if (bottom > 0) {
                                withFrameNanos {}
                                revealPassword.bringIntoView()
                            }
                        }
                }
            if (invalid)
                Text(
                    "Enter your password.",
                    Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
        }
    }
}

@Composable
private fun SettingsGroup(title: String, content: @Composable ColumnScope.() -> Unit) {
    SectionLabel(title)
    ActionGroup(content)
}
