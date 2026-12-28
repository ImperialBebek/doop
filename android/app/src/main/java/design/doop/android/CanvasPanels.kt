package design.doop.android

import android.content.ClipData
import android.content.ClipboardManager
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs
import kotlinx.coroutines.*
import org.json.JSONObject

@Composable
internal fun CanvasPanel(
    current: String,
    app: AppModel,
    model: CanvasModel,
    view: BlitzCanvasView,
    assignment: String?,
    onAssignment: (String?) -> Unit,
    onReference: (String) -> Unit,
    inspect: (Frame) -> Unit,
    runAction: (suspend () -> Unit) -> Unit,
    dismiss: () -> Unit,
) {
    val context = LocalContext.current
    val selection = model.selected
    var report by remember(model) { mutableStateOf<ReportTarget?>(null) }
    var person by remember(model) { mutableStateOf<Collaborator?>(null) }
    fun dismissSafetyAction() {
        report = null
        person = null
    }
    val title =
        when (current) {
            "frames" -> "Frames"
            "pages" -> "Pages"
            "comments" -> "Comments"
            "tasks" -> "Agent tasks"
            "people" -> "People on this canvas"
            "context" -> "Add context"
            else -> "Export selection"
        }
    val subtitle =
        when (current) {
            "comments" ->
                model.element?.label
                    ?: selection?.name
                    ?: model.pages.find { it.id == model.activePage }?.name
            "export" -> model.element?.label ?: selection?.name
            "frames" -> model.pages.find { it.id == model.activePage }?.name
            else -> null
        }
    Panel(title, dismiss, subtitle = subtitle) {
        report?.let { ReportDialog(model, it, ::dismissSafetyAction) }
        person?.let { BlockDialog(app, it, model.id, ::dismissSafetyAction) }
        when (current) {
            "frames" -> {
                LazyColumn(Modifier.weight(1f, fill = false)) {
                    if (model.pageFrames.isEmpty())
                        item {
                            EmptyMessage("No frames yet", "Frames on this page will appear here.")
                        }
                    items(model.pageFrames, key = { it.id }) { f ->
                        ListItem(
                            colors =
                                ListItemDefaults.colors(
                                    containerColor =
                                        if (selection?.id == f.id)
                                            MaterialTheme.colorScheme.surfaceVariant
                                        else MaterialTheme.colorScheme.surface
                                ),
                            leadingContent = { Symbol(DoopIcons.ViewQuilt) },
                            content = { Text(f.name) },
                            supportingContent = {
                                Text(
                                    "${f.width.toInt()} × ${f.height.toInt()}" +
                                        (if (f.locked) " · Locked" else "") +
                                        (if (f.hidden) " · Hidden" else "") +
                                        (if (!f.canPreview) " · Web preview only" else "")
                                )
                            },
                            modifier =
                                Modifier.liveRow(this).rowAction {
                                    model.select(f.id)
                                    view.fit(f)
                                    dismiss()
                                },
                            trailingContent = {
                                Row {
                                    if (model.hasEditAccess) {
                                        Tool("Properties for ${f.name}", DoopIcons.Tune, f.editableDocument) {
                                            inspect(f)
                                            dismiss()
                                        }
                                    }
                                    Tool("Report frame ${f.name}", DoopIcons.Flag) {
                                        report = ReportTarget("frame", f.id, f.name)
                                    }
                                }
                            },
                        )
                    }
                }
                if (model.hasEditAccess) {
                    FilledTonalButton(
                        modifier = Modifier.padding(top = 10.dp).fillMaxWidth().heightIn(min = 48.dp),
                        shape = MaterialTheme.shapes.small,
                        onClick = {
                            model.action { model.addFrame() }
                            dismiss()
                        },
                        enabled = model.canEdit,
                    ) {
                        Icon(DoopIcons.Add, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Add frame")
                    }
                }
            }
            "pages" ->
                LazyColumn(Modifier.selectableGroup()) {
                    items(model.pages, key = { it.id }) { p ->
                        val count =
                            model.board?.let { board ->
                                board.frames.count { board.pageOf(it) == p.id }
                            } ?: 0
                        Choice(
                            p.name,
                            model.activePage == p.id,
                            if (count == 1) "1 frame" else "$count frames",
                            leading = { Icon(DoopIcons.Layers, null, Modifier.size(20.dp)) },
                        ) {
                            model.selectPage(p.id)
                            dismiss()
                        }
                    }
                }
            "comments" -> CommentsPanel(app, model, { person = it }, { report = it }, dismiss)
            "tasks" ->
                LazyColumn {
                    if (model.tasks.isEmpty())
                        item {
                            EmptyMessage(
                                "No agent tasks yet",
                                "Send a prompt to get started.",
                                DoopIcons.AutoAwesome,
                            )
                        }
                    items(
                        model.tasks.sortedByDescending { it.optLong("startedAt") },
                        key = { it.getString("id") },
                    ) { task ->
                        val name = task.string("agentName") ?: "Agent"
                        ListItem(
                            modifier = Modifier.liveRow(this),
                            content = { Text(name) },
                            supportingContent = {
                                Column {
                                    Text(task.optString("status"))
                                    task.string("failureReason")?.let {
                                        Text(it, color = MaterialTheme.colorScheme.error)
                                    }
                                    task.optJSONArray("pipeline")?.let {
                                        Text(
                                            "Stage ${task.optInt("stage")+1} of ${it.length()}",
                                            fontSize = 12.sp,
                                        )
                                    }
                                }
                            },
                            leadingContent = { Symbol(DoopIcons.AutoAwesome) },
                            trailingContent = {
                                Tool("Report task by $name", DoopIcons.Flag) {
                                    report = ReportTarget("task", task.getString("id"), name)
                                }
                            },
                        )
                    }
                }
            "people" -> PeoplePanel(app, model, { person = it }, { report = it })
            "context" -> ContextPicker(app, model, assignment, onAssignment, onReference, dismiss)
            "export" ->
                selection?.let { f ->
                    Column(
                        Modifier.verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        val e = model.element
                        ActionGroup {
                            f.content.notice?.let {
                                Text(
                                    it,
                                    Modifier.padding(horizontal = 14.dp, vertical = 16.dp),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (f.editableDocument && f.canPreview) ActionRow(
                                "Export PNG",
                                DoopIcons.Picture,
                                detail = "Share as an image",
                            ) {
                                dismiss()
                                runAction { SelectionActions.export(context, model, f, e, true) }
                            }
                            if (f.editableDocument) ActionRow(
                                "Export HTML",
                                DoopIcons.Code,
                                detail = if (f.canPreview) "Share the source file"
                                    else "Share the source file. Export PNG on the web.",
                            ) {
                                dismiss()
                                runAction { SelectionActions.export(context, model, f, e, false) }
                            }
                            ActionDivider()
                            ActionRow(
                                "Copy selection link",
                                DoopIcons.Link,
                                detail = "Keeps the current access settings",
                            ) {
                                context
                                    .getSystemService(ClipboardManager::class.java)
                                    .setPrimaryClip(
                                        ClipData.newPlainText(
                                            "Doop link",
                                            SelectionActions.link(model, f, e),
                                        )
                                    )
                                dismiss()
                            }
                        }
                    }
                }
        }
    }
}

@Composable
private fun Modifier.liveRow(scope: LazyItemScope): Modifier =
    with(scope) {
        val motion = MaterialTheme.motionScheme
        this@liveRow.animateItem(
            fadeInSpec = motion.defaultEffectsSpec(),
            placementSpec = MotionScheme.standard().fastSpatialSpec(),
            fadeOutSpec = motion.fastEffectsSpec(),
        )
    }

@Composable
private fun ContextPicker(
    app: AppModel,
    model: CanvasModel,
    assignment: String?,
    onAssignment: (String?) -> Unit,
    onReference: (String) -> Unit,
    dismiss: () -> Unit,
) {
    var category by rememberSaveable { mutableIntStateOf(0) }
    val categories = listOf("Agents", "Frames", "People")
    fun addReference(kind: String, id: String, name: String) {
        onReference("- $kind: ${JSONObject.quote(name)} (id: ${JSONObject.quote(id)})")
        dismiss()
    }
    PrimaryTabRow(selectedTabIndex = category, containerColor = MaterialTheme.colorScheme.surface) {
        categories.forEachIndexed { index, label ->
            Tab(
                selected = category == index,
                onClick = { category = index },
                selectedContentColor = MaterialTheme.colorScheme.onSurface,
                unselectedContentColor = MaterialTheme.colorScheme.onSurfaceVariant,
            ) {
                Text(
                    label,
                    Modifier.padding(vertical = 14.dp),
                    style = MaterialTheme.typography.labelLarge,
                )
            }
        }
    }
    val listHeight = (312.dp * LocalDensity.current.fontScale).coerceIn(312.dp, 364.dp)
    val direction = if (LocalLayoutDirection.current == LayoutDirection.Ltr) 1f else -1f
    val position =
        animateFloatAsState(
            category.toFloat(),
            MotionScheme.standard().fastSpatialSpec(),
            label = "Context tab",
        )
    key(category) {
        LazyColumn(
            Modifier.padding(top = 12.dp)
                .height(listHeight)
                .graphicsLayer {
                    val delta = (category - position.value).coerceIn(-1f, 1f)
                    translationX = delta * direction * 12.dp.toPx()
                    alpha = 1f - .85f * abs(delta)
                }
                .then(if (category == 0) Modifier.selectableGroup() else Modifier)
        ) {
            when (category) {
                0 -> {
                    item {
                        Choice("Doop · automatic", assignment == null, leading = { DoopLogo(22) }) {
                            onAssignment(null)
                            dismiss()
                        }
                    }
                    items(specialists) { (id, name) ->
                        val icon =
                            when (id) {
                                "ux" -> DoopIcons.ViewQuilt
                                "copy" -> DoopIcons.Pencil
                                "brand" -> DoopIcons.Layers
                                "a11y" -> DoopIcons.Person
                                else -> DoopIcons.AutoAwesome
                            }
                        Choice(
                            name,
                            assignment == id,
                            leading = { Icon(icon, null, Modifier.size(21.dp)) },
                        ) {
                            onAssignment(id)
                            dismiss()
                        }
                    }
                }
                1 -> {
                    if (model.pageFrames.isEmpty())
                        item {
                            EmptyMessage(
                                "No frames yet",
                                "Add a frame to this page to reference it here.",
                            )
                        }
                    items(model.pageFrames, key = { it.id }) { f ->
                        ActionRow(
                            f.name,
                            DoopIcons.ViewQuilt,
                            detail = "${f.width.toInt()} × ${f.height.toInt()}",
                        ) {
                            addReference("frame", f.id, f.name)
                        }
                    }
                }
                2 -> {
                    val people =
                        listOfNotNull(app.user) +
                            model.presences.filter {
                                it.optString("kind") == "user" &&
                                    it.string("userId") !in app.safety?.blockedIds.orEmpty()
                            }
                    fun personId(person: JSONObject) =
                        person.string("userId")
                            ?: person.string("id")
                            ?: "client:" + person.getString("clientId")
                    items(people.distinctBy(::personId)) { person ->
                        val name = person.optString("name")
                        ListItem(
                            content = { Text(name) },
                            leadingContent = { Initials(name, 34) },
                            modifier =
                                Modifier.rowAction {
                                    addReference("person", personId(person), name)
                                },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PeoplePanel(
    app: AppModel,
    model: CanvasModel,
    onBlock: (Collaborator) -> Unit,
    report: (ReportTarget) -> Unit,
) {
    var members by remember(model) { mutableStateOf<List<Collaborator>?>(null) }
    var failed by remember { mutableStateOf(false) }
    var attempt by remember { mutableIntStateOf(0) }
    val me = app.user?.string("id")
    LaunchedEffect(model, attempt) {
        failed = false
        try {
            members = model.client.list("/api/canvases/${android.net.Uri.encode(model.id)}/people")
                .map(Collaborator::parse)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is ApiException && e.status == 403) members = emptyList()
            else failed = true
        }
    }
    val active = model.presences.filter { it.string("kind") == "user" }
        .mapNotNull { p ->
            p.string("userId")?.let { id -> Collaborator(id, p.string("name") ?: "Collaborator") }
        }
    val online = active.mapTo(mutableSetOf()) { it.id }
    val people = (active + members.orEmpty()).distinctBy { it.id }.filter { it.id != me }
    LazyColumn {
        items(people, key = { "user:${it.id}" }) { person ->
            val blocked = person.id in app.safety?.blockedIds.orEmpty()
            ListItem(
                modifier = Modifier.liveRow(this),
                content = { Text(person.name) },
                supportingContent = {
                    Text(when {
                        blocked -> "Blocked"
                        person.id in online -> "Here now"
                        else -> "Collaborator"
                    })
                },
                leadingContent = { Initials(person.name) },
                trailingContent = { PersonActions(app, person, onBlock, report) },
            )
        }
        items(
            model.presences.filter { it.string("kind") != "user" || it.string("userId") == null },
            key = { "presence:${it.getString("clientId")}" },
        ) { presence ->
            val name = presence.optString("name")
            val agent = presence.string("kind") == "agent"
            ListItem(
                modifier = Modifier.liveRow(this),
                content = { Text(name) },
                supportingContent = { Text(if (agent) "Agent" else "Collaborator") },
                leadingContent = { if (agent) Symbol(DoopIcons.AutoAwesome) else Initials(name) },
            )
        }
        item(key = "local-user") {
            val name = app.user?.string("name") ?: "Android"
            ListItem(
                modifier = Modifier.liveRow(this),
                content = { Text(name) },
                supportingContent = { Text("You") },
                leadingContent = { Initials(name) },
            )
        }
        if (failed) item {
            ActionRow("Retry", DoopIcons.Refresh, detail = "Couldn’t load all collaborators.") { attempt++ }
        } else if (members == null) item {
            PendingAccountAction("Loading collaborators…", centered = true)
        }
    }
}

@Composable
private fun ColumnScope.CommentsPanel(
    app: AppModel,
    model: CanvasModel,
    onBlock: (Collaborator) -> Unit,
    report: (ReportTarget) -> Unit,
    dismiss: () -> Unit,
) {
    var draft by model::commentDraft
    val sending = model.postingComment
    val focus = LocalFocusManager.current
    val comments =
        model.pageComments
            .filter {
                it.string("resolvedAt") == null &&
                    it.string("fromUserId") !in app.safety?.blockedIds.orEmpty()
            }
            .sortedByDescending { it.optLong("at") }
    val list = rememberLazyListState()
    LaunchedEffect(sending) { if (!sending && draft.isEmpty()) list.requestScrollToItem(0) }
    val colors = MaterialTheme.colorScheme
    LazyColumn(
        Modifier.weight(1f, fill = false).fillMaxWidth(),
        state = list,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (comments.isEmpty())
            item {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 18.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Symbol(DoopIcons.ChatBubbleOutline)
                    Text(
                        "No open comments on this page.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.onSurfaceVariant,
                    )
                }
            }
        items(comments, key = { it.getString("id") }) { c ->
            val id = c.string("frameId")
            val link = model.pageFrames.find { it.id == id }
            val name = c.string("from") ?: "Collaborator"
            val human = when (c.string("authorKind")) {
                "user" -> true
                null -> c.string("parentId") == null && !c.optBoolean("fromAgent")
                else -> false
            }
            val author = c.string("fromUserId")?.takeIf { human }
            ListItem(
                modifier = Modifier.liveRow(this),
                leadingContent = { Initials(c.optString("from"), 34) },
                content = {
                    Text(c.optString("from"), style = MaterialTheme.typography.labelLarge)
                },
                supportingContent = {
                    Text(
                        c.optString("text"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.onSurface,
                    )
                },
                trailingContent = {
                    Row {
                        link?.let { f ->
                            Tool("Go to ${f.name}", DoopIcons.FitScreen) {
                                model.select(f.id)
                                model.viewportCommand++
                                dismiss()
                            }
                        }
                        if (author == null || author != app.user?.string("id")) {
                            PersonActions(
                                app,
                                author?.let { Collaborator(it, name) },
                                onBlock,
                                report,
                                ReportTarget("comment", c.getString("id"), name),
                            )
                        }
                    }
                },
            )
        }
    }
    if (!model.hasCommentAccess) return
    HorizontalDivider(Modifier.padding(vertical = 10.dp))
    if (model.commentTargetChanged) {
        Text("Your selection changed. Your draft is still here.", style = MaterialTheme.typography.bodyMedium)
        TextButton(onClick = model::useCurrentCommentTarget, enabled = !sending) {
            Text(when {
                model.element != null -> "Comment on this element"
                model.selected != null -> "Comment on this frame"
                else -> "Comment on this page"
            })
        }
    }
    DoopField(
        draft,
        { draft = it },
        "Write a comment",
        maxLines = 4,
        trailing = {
            ToolHint("Post comment") {
                FilledIconButton(
                    enabled = draft.isNotBlank() && !sending && model.canComment && !model.checkingElement && !model.commentTargetChanged,
                    onClick = {
                        focus.clearFocus()
                        app.postComment(model)
                    },
                ) {
                    if (sending)
                        CircularProgressIndicator(
                            Modifier.size(18.dp),
                            color = LocalContentColor.current,
                            strokeWidth = 2.dp,
                        )
                    else Icon(DoopIcons.ArrowUpward, "Post comment", Modifier.size(20.dp))
                }
            }
        },
    )
}
