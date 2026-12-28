package design.doop.android

import android.widget.Toast
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun LegalLinks(app: AppModel) {
    var reading by rememberSaveable(app.client.server.origin) { mutableStateOf<String?>(null) }
    listOf("Terms of service" to "/terms", "Privacy policy" to "/privacy").forEach { (title, path) ->
        val icon = if (path == "/terms") DoopIcons.ListView else DoopIcons.Lock
        ActionRow(title, icon, opensPanel = true) { reading = path }
        if (reading == path) LegalDocument(app.client, title, path) { reading = null }
    }
}

@Composable
internal fun CommunityGuidelines(app: AppModel) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val host = app.client.server.url.host
    val colors = MaterialTheme.colorScheme
    Box(Modifier.fillMaxSize().safeDrawingPadding(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = 472.dp)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 24.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Wordmark()
                Tool("Settings", DoopIcons.Settings, enabled = !busy) { app.settings = true }
            }
            val safety = app.safety
            if (safety != null && !safety.canAccept) {
                Text(
                    if (safety.needsServerUpdate) "Server update needed" else "Update Doop",
                    modifier = Modifier.semantics { heading() },
                    style = MaterialTheme.typography.headlineLarge,
                )
                Text(
                    if (safety.needsServerUpdate)
                        "Ask the administrator of $host to update Doop to enable reporting and blocking. You can still manage your account in Settings."
                    else "Update the Android app to review the latest community guidelines for $host."
                )
                Button(
                    onClick = app::restore,
                    enabled = !app.signingOut,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp),
                ) { Text("Retry") }
                TextButton(onClick = app::signOut, enabled = !app.signingOut) { Text("Sign out") }
                return@Column
            }
            Text(
                "Community guidelines",
                modifier = Modifier.padding(top = 12.dp).semantics { heading() },
                style = MaterialTheme.typography.headlineLarge,
            )
            Text("Only share work you have permission to use. Respect other people’s privacy.")
            Text(
                "Don’t post or generate harassment, hateful or threatening content, graphic violence, sexual content, exploitation, scams or illegal material."
            )
            Text(
                "Use the flag or menu beside a design, task, comment or person to report abuse.",
                color = colors.onSurfaceVariant,
            )
            ActionGroup { LegalLinks(app) }
            Text(
                if (app.client.server.origin == "https://doop.design")
                    "By continuing, you agree to these guidelines and the terms of service for $host."
                else "By continuing, you agree to these community guidelines.",
                style = MaterialTheme.typography.bodyMedium,
                color = colors.onSurfaceVariant,
            )
            error?.let {
                Text(
                    it,
                    Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    color = colors.error,
                )
            }
            Button(
                modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp),
                enabled = !busy && !app.signingOut,
                shapes = ButtonDefaults.shapes(),
                onClick = {
                    if (!busy) {
                        busy = true
                        error = null
                        scope.launch {
                            try {
                                app.acceptGuidelines()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                error = if (e is ApiException) e.message else
                                    "Couldn’t save your agreement. Check your connection and retry."
                            } finally {
                                busy = false
                            }
                        }
                    }
                },
            ) {
                if (busy) {
                    CircularProgressIndicator(Modifier.size(18.dp), color = LocalContentColor.current)
                    Spacer(Modifier.width(10.dp))
                }
                Text("Agree and continue")
            }
            if (app.signingOut) PendingAccountAction("Signing out…", centered = true)
            else TextButton(
                onClick = { app.signOut() },
                enabled = !busy,
                modifier = Modifier.align(Alignment.CenterHorizontally),
            ) { Text("Sign out") }
        }
    }
}

internal data class ReportTarget(val kind: String, val id: String, val name: String)

private val reasons =
    listOf("Harassment or bullying", "Hate or violence", "Sexual content", "Spam or scams", "Other")

@Composable
internal fun ReportDialog(
    model: CanvasModel,
    target: ReportTarget,
    dismiss: () -> Unit,
) {
    var reason by remember(target) { mutableStateOf<String?>(null) }
    var details by remember(target) { mutableStateOf("") }
    val context = LocalContext.current
    ActionDialog(
        "Report " + if (target.kind == "user") "person" else target.kind,
        dismiss,
        label = "Send report",
        confirmEnabled = reason != null,
        onConfirm = {
            val report = obj(
                "canvasId" to model.id,
                "kind" to target.kind,
                "targetId" to target.id,
                "reason" to checkNotNull(reason),
            )
            if (details.isNotBlank()) report.put("details", details.trim())
            val receipt = model.client.json("/api/safety/reports", "POST", report)
            check(!receipt.string("id").isNullOrBlank()) { "Couldn’t confirm this report. Try again." }
            Toast.makeText(context, "Report sent for review", Toast.LENGTH_SHORT).show()
            dismiss()
        },
    ) { _, busy ->
        Text(
            target.name,
            style = MaterialTheme.typography.titleMedium,
            maxLines = 2,
            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
        )
        Text(
            "Choose a reason. This report goes to the moderators on ${model.client.server.url.host}.",
            style = MaterialTheme.typography.bodyMedium,
        )
        Column(Modifier.selectableGroup()) {
            reasons.forEach { label ->
                Choice(label, selected = reason == label) { if (!busy) reason = label }
            }
        }
        DoopField(
            details,
            { if (it.length <= 1000) details = it },
            "More details (optional)",
            maxLines = 4,
            enabled = !busy,
        )
    }
}

@Composable
internal fun PersonActions(
    app: AppModel,
    person: Collaborator?,
    onBlock: (Collaborator) -> Unit,
    report: (ReportTarget) -> Unit,
    comment: ReportTarget? = null,
) {
    val name = person?.name ?: comment?.name ?: return
    var expanded by remember { mutableStateOf(false) }
    Box {
        Tool(
            if (comment == null) "Actions for $name" else "Comment actions for $name",
            DoopIcons.MoreVert,
        ) { expanded = true }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            if (comment != null) {
                DropdownMenuItem(
                    text = { Text("Report comment") },
                    leadingIcon = { Icon(DoopIcons.Flag, null) },
                    onClick = {
                        expanded = false
                        report(comment)
                    },
                )
            }
            if (person != null && person.id != app.user?.string("id")) {
                DropdownMenuItem(
                    text = { Text("Report person") },
                    leadingIcon = { Icon(DoopIcons.Person, null) },
                    onClick = {
                        expanded = false
                        report(ReportTarget("user", person.id, person.name))
                    },
                )
                val blocked = app.safety?.blockedIds?.contains(person.id) == true
                DropdownMenuItem(
                    text = { Text(if (blocked) "Unblock person" else "Block person") },
                    leadingIcon = { Icon(DoopIcons.Block, null) },
                    onClick = {
                        expanded = false
                        onBlock(person)
                    },
                )
            }
        }
    }
}

@Composable
internal fun BlockDialog(
    app: AppModel,
    person: Collaborator,
    canvasId: String?,
    dismiss: () -> Unit,
) {
    val blocking = app.safety?.blockedIds?.contains(person.id) != true
    val label = if (blocking) "Block" else "Unblock"
    val context = LocalContext.current
    ActionDialog(
        "$label ${person.name}?",
        dismiss,
        label = label,
        onConfirm = {
            app.updateBlock(canvasId, person, blocking)
            Toast.makeText(context, if (blocking) "Person blocked" else "Person unblocked", Toast.LENGTH_SHORT).show()
            dismiss()
        },
    ) { _, _ ->
        Text(
            if (blocking)
                "Their comments will be hidden. They won’t be able to mention you, reply to you or invite you. You’ll both keep access to shared canvases. Unblock them anytime in Settings."
            else "You’ll see their comments again and they can mention you, reply to you or invite you."
        )
    }
}

@Composable
internal fun BlockedPeoplePanel(app: AppModel, dismiss: () -> Unit) {
    val people = app.safety?.blockedUsers.orEmpty()
    var unblock by remember { mutableStateOf<Collaborator?>(null) }
    Panel("Blocked people", dismiss) {
        if (people.isEmpty())
            EmptyMessage(
                "No blocked people",
                "People you block from comments or a canvas’s People menu will appear here.",
                DoopIcons.Block,
            )
        else LazyColumn {
            items(people, key = { it.id }) { person ->
                ListItem(
                    content = { Text(person.name) },
                    leadingContent = { Initials(person.name, 34) },
                    trailingContent = {
                        TextButton(onClick = { unblock = person }) { Text("Unblock") }
                    },
                )
            }
        }
        unblock?.let { BlockDialog(app, it, null) { unblock = null } }
    }
}
