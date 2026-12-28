package design.doop.android

import androidx.activity.compose.BackHandler
import androidx.compose.animation.*
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.*

internal val specialists =
    listOf(
        "ux" to "UX Lead",
        "copy" to "Copywriter",
        "brand" to "Brand Compliance",
        "a11y" to "Accessibility",
        "polish" to "Visual Polish",
    )

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun CanvasScreen(app: AppModel, model: CanvasModel) {
    model.closedReason?.let { reason ->
        LaunchedEffect(model) { app.closeUnavailableBoard(model, reason) }
        return
    }
    val context = LocalContext.current
    if (model.waitingForRetry && model.board == null) {
        fun leave() {
            app.closeBoard()
            app.action { app.reload() }
        }
        BackHandler { leave() }
        Scaffold(
            topBar = {
                TopAppBar(
                    title = {
                        val canvas = app.canvases.find { it.string("id") == model.id }
                        Text(canvas?.string("name") ?: "Canvas", maxLines = 1, overflow = TextOverflow.Ellipsis)
                    },
                    navigationIcon = { Tool("Back to library", DoopIcons.ArrowBack, onClick = ::leave) },
                )
            }
        ) { insets ->
            Box(Modifier.fillMaxSize().padding(insets), contentAlignment = Alignment.Center) {
                Column(
                    Modifier.widthIn(max = 416.dp).verticalScroll(rememberScrollState()).padding(16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    EmptyMessage("Can’t open this canvas", model.connectionError.orEmpty())
                    Button(
                        onClick = {
                            try {
                                SelectionActions.shareText(context, SelectionActions.link(model, null, null))
                            } catch (_: android.content.ActivityNotFoundException) {
                                app.error = "No app is available to share the link."
                            }
                        }
                    ) {
                        Icon(DoopIcons.Link, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Share canvas link")
                    }
                    TextButton(onClick = model::retryConnection) { Text("Retry") }
                }
            }
        }
        return
    }
    val readOnly = model.board != null && !model.hasEditAccess
    val dark = isSystemInDarkTheme()
    val scope = rememberCoroutineScope()
    var panel by remember { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    val draft = model.prompt
    var assignment by model::assignment
    var references by model::references
    val sending = model.sendingPrompt
    var deleting by remember(readOnly) { mutableStateOf<Pair<Frame, ElementSelection?>?>(null) }
    var inspector by model::inspector
    val scoped = model.promptUsesSelection
    var modelAccounts by remember(readOnly) { mutableStateOf(false) }
    var modelMenu by remember(readOnly) { mutableStateOf(false) }
    var minimized by rememberSaveable(model.id) { mutableStateOf(false) }
    val backdrop = rememberStageBackdrop(app.translucentControls)
    val view = remember(model) { BlitzCanvasView(context) }
    DisposableEffect(view) { onDispose { view.dispose() } }
    BackHandler {
        if (panel != null) panel = null
        else {
            app.closeBoard()
            app.action { app.reload() }
        }
    }
    val selection = model.selected
    var copied by remember(selection?.id, model.element?.selector) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1600)
            copied = false
        }
    }
    var slowDocument by remember(selection?.id, selection?.content) { mutableStateOf(false) }
    LaunchedEffect(selection?.id, selection?.content) {
        if (selection?.content == FrameContent.Pending) {
            delay(400)
            slowDocument = true
        }
    }
    val frameNotice =
        when {
            selection == null -> null
            selection.content == FrameContent.Pending && !slowDocument -> null
            !selection.editableDocument -> selection.content.notice
            !selection.canPreview -> "Preview this large frame on the web."
            else -> null
        }
    val colors = MaterialTheme.colorScheme
    val textScale = LocalDensity.current.fontScale
    val focus = LocalFocusManager.current
    var typing by remember(readOnly) { mutableStateOf(false) }
    LaunchedEffect(readOnly) {
        if (readOnly && (panel == "context" || panel == "tasks")) panel = null
    }
    val keyboardOpen = typing && WindowInsets.isImeVisible
    val pageName = model.pages.find { it.id == model.activePage }?.name
    val account = AccountModelSelection.parse(model.modelAccount)
    fun openPanel(key: String) {
        focus.clearFocus()
        panel = key
    }
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    val status =
                        when {
                            model.connected && model.presences.isEmpty() -> "Live"
                            model.connected -> "${model.presences.size + 1} present"
                            model.connecting -> "Connecting…"
                            else -> "Offline"
                        }
                    Column(
                        Modifier.selectorAction("Switch page") { openPanel("pages") }
                            .semantics {
                                contentDescription = "Pages"
                                stateDescription =
                                    listOfNotNull(pageName, status).joinToString(", ")
                            },
                        verticalArrangement = Arrangement.Center,
                    ) {
                        if (textScale <= 1.4f) {
                            Text(
                                model.board?.name ?: "Opening canvas…",
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.titleMedium,
                            )
                        }
                        BoxWithConstraints {
                            val statusLabel =
                                when {
                                    model.connected && model.presences.isEmpty() -> null
                                    maxWidth < 132.dp * textScale -> null
                                    model.connecting && maxWidth < 152.dp * textScale -> null
                                    else -> status
                                }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    pageName ?: "Pages",
                                    style =
                                        if (textScale > 1.4f) MaterialTheme.typography.titleSmall
                                        else MaterialTheme.typography.bodySmall,
                                    color = colors.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                Icon(
                                    DoopIcons.ExpandMore,
                                    null,
                                    Modifier.size(14.dp),
                                    tint = colors.onSurfaceVariant,
                                )
                                if (statusLabel != null)
                                    Box(
                                        Modifier.size(4.dp)
                                            .background(
                                                if (model.connected) colors.tertiary
                                                else colors.onSurfaceVariant,
                                                CircleShape,
                                            )
                                    )
                                if (statusLabel != null)
                                    Text(
                                        statusLabel,
                                        style = MaterialTheme.typography.labelMedium,
                                        color = colors.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                            }
                        }
                    }
                },
                navigationIcon = {
                    Tool("Back to library", DoopIcons.ArrowBack) {
                        app.closeBoard()
                        app.action { app.reload() }
                    }
                },
                actions = {
                    if (model.hasEditAccess && model.hasHistory)
                        Tool("Undo", DoopIcons.Undo, enabled = model.canUndo) {
                            model.action { model.undo() }
                        }
                    Tool("Fit canvas", DoopIcons.FitScreen) { view.fit(null) }
                    Tool("Canvas menu", DoopIcons.MoreVert) {
                        focus.clearFocus()
                        menu = true
                    }
                },
            )
        }
    ) { padding ->
        BoxWithConstraints(
            Modifier.fillMaxSize()
                .padding(padding)
                .consumeWindowInsets(padding)
                .then(if (typing) Modifier.imePadding() else Modifier)
        ) {
            AndroidView(
                factory = { view },
                update = { it.sync(model, dark) },
                modifier = Modifier.fillMaxSize().clipToBounds().recordStage(backdrop),
            )
            if (model.board == null && model.connecting)
                CircularProgressIndicator(Modifier.align(Alignment.Center))
            val short = maxHeight < 420.dp
            if (!short && !keyboardOpen && model.board != null && model.pageFrames.isEmpty())
                Box(
                    Modifier.align(Alignment.Center)
                        .padding(bottom = if (minimized) 64.dp else 108.dp)
                ) {
                    EmptyMessage(
                        "An open canvas",
                        if (model.canEdit) "Add a frame or describe what you want to make."
                        else "There are no frames on this page.",
                    )
                }
            val message = model.connectionError ?: model.previewError
            Column(
                Modifier.align(Alignment.TopCenter),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (message != null)
                    Surface(
                        Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        shape = MaterialTheme.shapes.medium,
                        color = MaterialTheme.colorScheme.errorContainer,
                    ) {
                        Row(
                            Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                message,
                                Modifier.weight(1f),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                            TextButton(
                                enabled = !model.connecting,
                                onClick = {
                                    if (model.connectionError != null) model.retryConnection()
                                    else view.retryPreviews()
                                }
                            ) {
                                Text("Retry")
                            }
                        }
                    }
                else if (frameNotice != null && !keyboardOpen && !short)
                    Surface(
                        Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        shape = MaterialTheme.shapes.medium,
                        color = colors.surfaceContainerHigh,
                    ) {
                        Text(
                            frameNotice,
                            Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.onSurfaceVariant,
                        )
                    }
            }
            val dockSize = MotionScheme.standard().fastSpatialSpec<IntSize>()
            val motion = MaterialTheme.motionScheme
            val showTools = selection != null && !keyboardOpen
            Column(
                Modifier.align(Alignment.BottomCenter)
                    .widthIn(max = 660.dp)
                    .fillMaxWidth()
                    .onSizeChanged { view.controlsHeight = it.height }
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                AnimatedVisibility(
                    visible = showTools,
                    enter =
                        fadeIn(motion.defaultEffectsSpec()) +
                            expandVertically(dockSize, expandFrom = Alignment.Bottom, clip = false),
                    exit =
                        fadeOut(motion.fastEffectsSpec()) +
                            shrinkVertically(
                                dockSize,
                                shrinkTowards = Alignment.Bottom,
                                clip = false,
                            ),
                    modifier = if (showTools) Modifier else Modifier.clearAndSetSemantics {},
                ) {
                    val ready = showTools && !model.selectionBusy && selection.editableDocument
                    val editable = ready && model.canEdit && !selection.locked
                    CanvasSurface(backdrop, Modifier.padding(bottom = 8.dp), capsule = true) {
                        Row(
                            Modifier.horizontalScroll(rememberScrollState())
                                .padding(horizontal = 3.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Tool(
                                if (copied) "Copied" else "Copy selection",
                                if (copied) DoopIcons.Check else DoopIcons.ContentCopy,
                                ready,
                                animateIcon = true,
                            ) {
                                val f = selection ?: return@Tool
                                val e = model.element
                                model.runSelectionAction(scope) {
                                    SelectionActions.copy(context, f, e)
                                    copied = true
                                }
                            }
                            if (model.hasEditAccess) {
                                Tool("Paste", DoopIcons.ContentPaste, model.canEdit && ready) {
                                    model.runSelectionAction { SelectionActions.paste(context, model) }
                                }
                                Tool("Duplicate selection", DoopIcons.CopyAll, editable) {
                                    val f = selection ?: return@Tool
                                    val e = model.element
                                    model.runSelectionAction {
                                        if (e == null) model.addFrame(f)
                                        else
                                            model.patchFrame(
                                                f,
                                                obj(
                                                    "html" to
                                                        SelectionActions.edit(
                                                            context,
                                                            f,
                                                            e,
                                                            "duplicate",
                                                        )
                                                ),
                                            )
                                    }
                                }
                            }
                            Tool("Export selection", DoopIcons.IosShare, ready) {
                                openPanel("export")
                            }
                            if (model.hasEditAccess) {
                                val element = model.element
                                Tool(
                                    if (element == null) "Frame properties" else "Element properties",
                                    DoopIcons.Tune,
                                    ready,
                                ) {
                                    selection?.let { inspector = InspectorTarget(it, element) }
                                }
                                VerticalDivider(
                                    Modifier.height(20.dp),
                                    color = colors.onSurface.copy(alpha = .16f),
                                )
                                Tool("Delete selection", DoopIcons.DeleteOutline, editable) {
                                    selection?.let { deleting = it to model.element }
                                }
                            }
                        }
                    }
                }
                if (readOnly) {
                    CanvasSurface(backdrop, capsule = true) {
                        Row(
                            Modifier.padding(start = 18.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                if (model.hasCommentAccess) "Can comment" else "View only",
                                Modifier.weight(1f, fill = false).padding(end = 8.dp),
                                style = MaterialTheme.typography.labelLarge,
                            )
                            Tool("Comments", DoopIcons.ChatBubbleOutline) { openPanel("comments") }
                            Tool("Frames", DoopIcons.ViewQuilt) { openPanel("frames") }
                        }
                    }
                } else CanvasSurface(backdrop, focused = typing) {
                    Column(
                        Modifier.animateContentSize(dockSize, alignment = Alignment.BottomCenter)
                            .verticalScroll(rememberScrollState())
                            .padding(6.dp)
                    ) {
                        if (!minimized) {
                            if (model.promptTargetChanged) {
                                TextButton(onClick = model::useCurrentPromptTarget, enabled = !sending) {
                                    Text(
                                        if (selection == null) "Selection changed. Use the whole canvas"
                                        else "Selection changed. Use this frame"
                                    )
                                }
                            }
                            if (
                                (selection != null && scoped) ||
                                    references.isNotEmpty() ||
                                    assignment != null
                            )
                                Row(
                                    Modifier.horizontalScroll(rememberScrollState())
                                        .padding(horizontal = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    if (selection != null && scoped) {
                                        SelectionScope(
                                            model.element?.label ?: selection.name,
                                            fit = { view.fit(selection) },
                                            remove = model::askAboutCanvas,
                                        )
                                    }
                                    assignment?.let { a ->
                                        InputChip(
                                            selected = true,
                                            onClick = { assignment = null },
                                            label = {
                                                Text(
                                                    specialists.find { it.first == a }?.second ?: a
                                                )
                                            },
                                            trailingIcon = {
                                                Icon(
                                                    DoopIcons.Close,
                                                    "Remove agent",
                                                    Modifier.size(16.dp),
                                                )
                                            },
                                        )
                                    }
                                    references.forEach { r ->
                                        InputChip(
                                            selected = true,
                                            onClick = { references = references - r },
                                            label = {
                                                Text(
                                                    r.substringBefore(" (id:").removePrefix("- "),
                                                    Modifier.widthIn(max = 180.dp),
                                                    overflow = TextOverflow.Ellipsis,
                                                    maxLines = 1,
                                                )
                                            },
                                            trailingIcon = {
                                                Icon(
                                                    DoopIcons.Close,
                                                    "Remove reference",
                                                    Modifier.size(16.dp),
                                                )
                                            },
                                        )
                                    }
                                }
                            BasicTextField(
                                state = draft,
                                enabled = model.hasEditAccess,
                                modifier =
                                    Modifier.fillMaxWidth()
                                        .onFocusChanged { typing = it.isFocused }
                                        .heightIn(min = 48.dp)
                                        .padding(horizontal = 12.dp, vertical = 12.dp)
                                        .semantics { contentDescription = "Prompt" },
                                textStyle =
                                    MaterialTheme.typography.bodyLarge.copy(
                                        color = MaterialTheme.colorScheme.onSurface
                                    ),
                                cursorBrush = SolidColor(colors.primary),
                                lineLimits =
                                    TextFieldLineLimits.MultiLine(
                                        maxHeightInLines = if (short) 2 else 4
                                    ),
                                decorator = { inner ->
                                    Box {
                                        if (draft.text.isEmpty())
                                            Text(
                                                if (selection != null && scoped)
                                                    "Describe a change…"
                                                else "Ask Doop to design…",
                                                style = MaterialTheme.typography.bodyLarge,
                                                color = colors.onSurface.copy(alpha = .74f),
                                            )
                                        inner()
                                    }
                                },
                            )
                        }
                        val compact =
                            animateFloatAsState(
                                if (minimized) 1f else 0f,
                                motion.defaultEffectsSpec(),
                                label = "Prompt actions",
                            )
                        Row(
                            Modifier.fillMaxWidth().graphicsLayer {
                                val remaining = if (minimized) 1f - compact.value else compact.value
                                alpha = 1f - .44f * remaining
                            },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (!minimized) {
                                ToolHint("Add context") {
                                    IconButton(
                                        onClick = { openPanel("context") },
                                        enabled = model.hasEditAccess,
                                        modifier =
                                            Modifier.semantics {
                                                contentDescription = "Add context"
                                            },
                                    ) {
                                        Text("@", fontSize = 20.sp)
                                    }
                                }
                                Row(
                                    Modifier.weight(1f)
                                        .wrapContentWidth(Alignment.Start)
                                        .selectorAction("Choose model", enabled = model.hasEditAccess && !app.switchingModelAccount) {
                                            focus.clearFocus()
                                            modelMenu = true
                                        },
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(
                                        when {
                                            app.switchingModelAccount -> "Switching…"
                                            model.modelAccount.string("default") == "claude-local" -> "Claude Plan"
                                            else -> account?.label ?: "Auto"
                                        },
                                        Modifier.weight(1f, fill = false),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        style = MaterialTheme.typography.titleSmall,
                                    )
                                    Icon(DoopIcons.ExpandMore, null, Modifier.size(14.dp))
                                }
                            } else {
                                TextButton(
                                    onClick = { minimized = false },
                                    modifier =
                                        Modifier.weight(1f).semantics {
                                            contentDescription = "Show prompt"
                                        },
                                ) {
                                    Icon(
                                        DoopIcons.AutoAwesome,
                                        null,
                                        Modifier.size(18.dp),
                                        tint = colors.tertiary,
                                    )
                                    Text(
                                        "Ask Doop",
                                        Modifier.padding(start = 8.dp),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            if (minimized) {
                                Tool("Comment", DoopIcons.ChatBubbleOutline) {
                                    openPanel("comments")
                                }
                                Tool("Frames", DoopIcons.ViewQuilt) { openPanel("frames") }
                                ToolHint("Add frame") {
                                    FilledIconButton(
                                        onClick = { model.action { model.addFrame() } },
                                        enabled = model.canEdit,
                                        shapes = IconButtonDefaults.shapes(),
                                    ) {
                                        Icon(DoopIcons.Add, "Add frame", Modifier.size(22.dp))
                                    }
                                }
                            } else {
                                if (!keyboardOpen)
                                    Tool("Add frame", DoopIcons.Add, model.canEdit) {
                                        model.action { model.addFrame() }
                                    }
                                Tool("Hide prompt", DoopIcons.ExpandMore) {
                                    focus.clearFocus()
                                    minimized = true
                                }
                                FilledIconButton(
                                    onClick = {
                                        focus.clearFocus()
                                        app.sendPrompt(model)
                                    },
                                    shapes = IconButtonDefaults.shapes(),
                                    colors =
                                        IconButtonDefaults.filledIconButtonColors(
                                            containerColor = MaterialTheme.colorScheme.primary,
                                            contentColor = MaterialTheme.colorScheme.onPrimary,
                                        ),
                                    enabled = draft.text.isNotBlank() && model.canEdit && !(scoped && model.checkingElement) && !model.promptTargetChanged && !sending && !app.switchingModelAccount,
                                ) {
                                    if (sending)
                                        CircularProgressIndicator(
                                            Modifier.size(18.dp),
                                            color = LocalContentColor.current,
                                            strokeWidth = 2.dp,
                                        )
                                    else
                                        Icon(
                                            DoopIcons.ArrowUpward,
                                            "Send prompt",
                                            Modifier.size(20.dp),
                                        )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if (modelAccounts)
        ModelAccountsPanel(app) { modelAccounts = false }
    if (modelMenu)
        Panel("Choose a model", { modelMenu = false }) {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Column(Modifier.selectableGroup()) {
                    account?.options?.forEach { option ->
                        val id = option.getString("id")
                        Choice(option.optString("name"), id == account.model) {
                            modelMenu = false
                            if (id != account.model)
                                app.action { app.chooseModel(account.kind, id) }
                        }
                    }
                }
                if (account?.options?.isNotEmpty() == true) Spacer(Modifier.height(12.dp))
                ActionGroup {
                    ActionRow("Model accounts", DoopIcons.Key, opensPanel = true) {
                        modelMenu = false
                        modelAccounts = true
                    }
                }
            }
        }
    if (menu)
        Panel("Canvas menu", { menu = false }, subtitle = model.board?.name) {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                ActionGroup {
                    ActionRow("Pages", DoopIcons.Layers, value = pageName, opensPanel = true) {
                        menu = false
                        openPanel("pages")
                    }
                    ActionRow(
                        "Frames",
                        DoopIcons.ViewQuilt,
                        value = model.pageFrames.size.toString(),
                        opensPanel = true,
                    ) {
                        menu = false
                        openPanel("frames")
                    }
                }
                Spacer(Modifier.height(10.dp))
                ActionGroup {
                    ActionRow("Comments", DoopIcons.ChatBubbleOutline, opensPanel = true) {
                        menu = false
                        openPanel("comments")
                    }
                    if (model.hasEditAccess) {
                        ActionRow("Agent tasks", DoopIcons.AutoAwesome, opensPanel = true) {
                            menu = false
                            openPanel("tasks")
                        }
                    }
                    ActionRow(
                        "People",
                        DoopIcons.Person,
                        value = (model.presences.size + 1).toString(),
                        opensPanel = true,
                    ) {
                        menu = false
                        openPanel("people")
                    }
                }
                Spacer(Modifier.height(10.dp))
                ActionGroup {
                    if (model.canEdit)
                        ActionRow("Paste", DoopIcons.ContentPaste) {
                            menu = false
                            model.runSelectionAction { SelectionActions.paste(context, model) }
                        }
                    ActionRow("Share canvas link", DoopIcons.Link) {
                        menu = false
                        SelectionActions.shareText(
                            context,
                            SelectionActions.link(model, null, null),
                        )
                    }
                }
            }
        }
    panel?.let { current ->
        CanvasPanel(
            current,
            app,
            model,
            view,
            assignment,
            { assignment = it },
            { ref -> references = (references + ref).distinct() },
            { inspector = InspectorTarget(it) },
            { model.runSelectionAction(scope, it) },
            { panel = null },
        )
    }
    inspector?.let { target -> FrameInspector(model, target) { inspector = null } }
    deleting?.let { (f, e) ->
        ConfirmDialog(
            if (e == null) "Delete ${f.name}?" else "Delete ${e.label}?",
            "You can undo this change during this session.",
            { deleting = null },
        ) {
            if (e == null) model.deleteFrame(f)
            else model.patchFrame(f, obj("html" to SelectionActions.edit(context, f, e, "delete")))
            deleting = null
        }
    }
    model.error?.let { message -> ErrorDialog(message) { model.error = null } }
}

@Composable
private fun SelectionScope(label: String, fit: () -> Unit, remove: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Box {
        Box(
            Modifier.matchParentSize()
                .padding(vertical = 8.dp)
                .background(colors.secondaryContainer, MaterialTheme.shapes.small)
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier.selectorAction("Fit selection", chip = true, onClick = fit),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    DoopIcons.ViewQuilt,
                    null,
                    Modifier.size(16.dp),
                    tint = colors.onSecondaryContainer,
                )
                Text(
                    label,
                    Modifier.widthIn(max = 180.dp),
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.onSecondaryContainer,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Box(
                Modifier.selectorAction("Remove selection", chip = true, onClick = remove),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    DoopIcons.Close,
                    "Ask about the whole canvas",
                    Modifier.size(16.dp),
                    tint = colors.onSecondaryContainer,
                )
            }
        }
    }
}
