package design.doop.android

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.text.format.DateUtils
import android.util.LruCache
import androidx.activity.compose.BackHandler
import androidx.compose.animation.*
import androidx.compose.animation.core.*
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.*
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.*
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.first
import org.json.JSONObject

private data class CanvasActions(val canvas: JSONObject, val preview: Bitmap?)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun LibraryScreen(app: AppModel, previews: CanvasPreviews) {
    val query = rememberTextFieldState()
    var libraryHeading by remember { mutableStateOf<FocusRequester?>(null) }
    val search = query.text.toString()
    var workspace by rememberSaveable { mutableStateOf<String?>(null) }
    var renameId by androidx.compose.runtime.retain.retain { mutableStateOf<String?>(null) }
    var deleting by remember { mutableStateOf<JSONObject?>(null) }
    var workspaceMenu by remember { mutableStateOf(false) }
    var working by remember { mutableStateOf(false) }
    val context = LocalContext.current
    var compact by rememberSaveable { mutableStateOf(false) }
    val layout =
        animateFloatAsState(
            if (compact) 1f else 0f,
            MaterialTheme.motionScheme.defaultEffectsSpec(),
            label = "Library layout",
        )
    val active = remember(app.canvases) {
        app.canvases.associateWith { it.workingTasks() }.filterValues { it.isNotEmpty() }
    }
    val focus = LocalFocusManager.current
    val colors = MaterialTheme.colorScheme
    val space = app.workspaces.find { it.string("id") == workspace }
    val spaceId = space?.string("id")
    val visible =
        app.canvases.filter {
            it.optString("name").contains(search.trim(), true) &&
                (spaceId == null || it.string("workspaceId") == spaceId)
        }
    val searchInteraction = remember { MutableInteractionSource() }
    val searching by searchInteraction.collectIsFocusedAsState()
    var refreshing by remember { mutableStateOf(false) }
    var actions by remember { mutableStateOf<CanvasActions?>(null) }
    val notices = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val fontScale = LocalDensity.current.fontScale.coerceAtLeast(1f)
    val emptyWorkspace = visible.isEmpty() && search.isEmpty()
    fun finishEditing() {
        if (!searching || libraryHeading?.requestFocus() != true) focus.clearFocus()
    }
    fun exitSearch() {
        finishEditing()
        query.clearText()
    }
    BackHandler(enabled = searching || search.isNotEmpty(), onBack = ::exitSearch)
    if (searching) {
        val target = WindowInsets.imeAnimationTarget
        val density = LocalDensity.current
        LaunchedEffect(target, density) {
            snapshotFlow { target.getBottom(density) > 0 }.dropWhile { !it }.first { !it }
            finishEditing()
        }
    }
    fun create() {
        finishEditing()
        app.newCanvasName = ""
    }
    fun refresh() {
        if (refreshing) return
        refreshing = true
        app.action {
            try {
                app.reload()
            } finally {
                refreshing = false
            }
        }
    }
    fun refreshAfterSave(message: String) {
        val current = app.client
        app.action {
            val notice = try {
                app.reload()
                message
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                "$message. Pull down to refresh."
            }
            if (current === app.client && app.user != null) scope.launch { notices.showSnackbar(notice) }
        }
    }
    Scaffold(
        containerColor = colors.background,
        snackbarHost = { SnackbarHost(notices) },
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = colors.background),
                title = {
                    Row(
                        Modifier.offset(x = (-8).dp).selectorAction("Switch workspace") {
                            finishEditing()
                            workspaceMenu = true
                        },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(9.dp),
                    ) {
                        DoopLogo(28)
                        Text(
                            space?.string("name")
                                ?: if (fontScale > 1.25f) "All" else "All workspaces",
                            Modifier.weight(1f, fill = false).semantics {
                                if (space == null && fontScale > 1.25f)
                                    contentDescription = "All workspaces"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Icon(
                            DoopIcons.ExpandMore,
                            null,
                            Modifier.size(17.dp),
                            tint = colors.onSurfaceVariant,
                        )
                    }
                },
                actions = {
                    Box {
                        Tool("Working agents", DoopIcons.AutoAwesome) {
                            finishEditing()
                            working = true
                        }
                        if (active.isNotEmpty())
                            Box(
                                Modifier.align(Alignment.TopEnd)
                                    .padding(10.dp)
                                    .size(8.dp)
                                    .background(colors.primary, CircleShape)
                            )
                    }
                    IconButton(
                        onClick = {
                            finishEditing()
                            app.settings = true
                        },
                        modifier = Modifier.semantics { contentDescription = "Settings" },
                    ) {
                        Initials(app.user?.string("name") ?: "Me", 32)
                    }
                },
            )
        },
    ) { padding ->
        PullToRefreshBox(
            isRefreshing = refreshing,
            onRefresh = ::refresh,
            modifier =
                Modifier.padding(padding)
                    .consumeWindowInsets(padding)
                    .then(if (searching) Modifier.imePadding() else Modifier)
                    .fillMaxSize(),
        ) {
            LazyVerticalGrid(
                columns =
                    if (compact) GridCells.Fixed(1) else GridCells.Adaptive(150.dp * fontScale),
                modifier =
                    Modifier.fillMaxSize().semantics {
                        if (!refreshing) {
                            customActions =
                                listOf(
                                    CustomAccessibilityAction("Refresh library") {
                                        refresh()
                                        true
                                    }
                                )
                        }
                    },
                contentPadding = PaddingValues(start = 18.dp, end = 18.dp, bottom = 20.dp),
                verticalArrangement = Arrangement.spacedBy(if (compact) 4.dp else 16.dp),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (!emptyWorkspace)
                    item(span = { GridItemSpan(maxLineSpan) }) {
                        val headingFocus = remember { FocusRequester() }
                        DisposableEffect(headingFocus) {
                            libraryHeading = headingFocus
                            onDispose { libraryHeading = null }
                        }
                        Column {
                            FlowRow(
                                modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    "Canvases",
                                    Modifier.align(Alignment.CenterVertically)
                                        .focusRequester(headingFocus)
                                        .focusable()
                                        .semantics { heading() },
                                    style = MaterialTheme.typography.headlineLarge,
                                )
                                NewCanvasButton(
                                    ::create,
                                    Modifier.align(Alignment.CenterVertically),
                                )
                            }
                            BoxWithConstraints(
                                Modifier.fillMaxWidth()
                                    .padding(top = 14.dp, bottom = if (compact) 6.dp else 0.dp)
                            ) {
                                val showRefresh = maxWidth >= 164.dp + 124.dp * fontScale
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    SearchField(
                                        query,
                                        searchInteraction,
                                        searching,
                                        ::exitSearch,
                                        ::finishEditing,
                                        Modifier.weight(1f),
                                    )
                                    val motion = MaterialTheme.motionScheme
                                    AnimatedVisibility(
                                        visible = !searching,
                                        enter =
                                            expandHorizontally(motion.fastSpatialSpec()) +
                                                fadeIn(motion.fastEffectsSpec()),
                                        exit =
                                            shrinkHorizontally(motion.fastSpatialSpec()) +
                                                fadeOut(motion.fastEffectsSpec()),
                                    ) {
                                        Row(Modifier.padding(start = 8.dp)) {
                                            if (showRefresh)
                                                Tool(
                                                    "Refresh library",
                                                    DoopIcons.Refresh,
                                                    enabled = !refreshing,
                                                    onClick = ::refresh,
                                                )
                                            Tool(
                                                if (compact) "Grid view" else "List view",
                                                if (compact) DoopIcons.Grid else DoopIcons.ListView,
                                                animateIcon = true,
                                            ) {
                                                compact = !compact
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                if (visible.isEmpty())
                    item(span = { GridItemSpan(maxLineSpan) }) {
                        Column(
                            Modifier.fillMaxWidth()
                                .padding(top = if (emptyWorkspace) 72.dp else 0.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            if (!emptyWorkspace) {
                                EmptyMessage(
                                    "No canvases found",
                                    "Try another name or workspace.",
                                    if (searching) null else DoopIcons.Search,
                                )
                            } else {
                                EmptyMessage(
                                    if (spaceId == null) "Your next idea starts here"
                                    else "No canvases here yet",
                                    if (spaceId == null)
                                        "Create a canvas to design with your team and agents."
                                    else "Start a canvas here or switch workspaces.",
                                )
                                NewCanvasButton(::create)
                                if (spaceId != null)
                                    TextButton(onClick = { workspace = null }) {
                                        Text("View all workspaces")
                                    }
                            }
                        }
                    }
                items(visible, key = { "${it.getString("id")}-$compact" }) { canvas ->
                    CanvasTile(
                        canvas,
                        app.client,
                        previews,
                        compact,
                        canvas in active,
                        modifier =
                            Modifier.animateItem(
                                    fadeInSpec = null,
                                    placementSpec = MotionScheme.standard().fastSpatialSpec(),
                                    fadeOutSpec = null,
                                )
                                .graphicsLayer {
                                    val remaining = if (compact) 1f - layout.value else layout.value
                                    translationY = 8.dp.toPx() * remaining
                                    alpha = 1f - .48f * remaining
                                },
                        onOpen = {
                            finishEditing()
                            app.openBoard(canvas.getString("id"))
                        },
                        showActions = {
                            finishEditing()
                            actions = CanvasActions(canvas, it)
                        },
                    )
                }
            }
        }
    }
    if (workspaceMenu)
        Panel("Workspaces", { workspaceMenu = false }) {
            LazyColumn(Modifier.selectableGroup()) {
                item {
                    Choice("All workspaces", spaceId == null) {
                        workspace = null
                        workspaceMenu = false
                    }
                }
                items(app.workspaces, key = { it.getString("id") }) { w ->
                    Choice(w.optString("name"), spaceId == w.getString("id")) {
                        workspace = w.getString("id")
                        workspaceMenu = false
                    }
                }
            }
        }
    actions?.let { (canvas, preview) ->
        val id = canvas.getString("id")
        val frames = canvas.optInt("frameCount")
        Panel(
            canvas.optString("name"),
            { actions = null },
            subtitle = if (frames == 1) "1 frame" else "$frames frames",
            leading = { CanvasPreview(preview, Modifier.size(62.dp, 48.dp)) },
        ) {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                ActionGroup {
                    ActionRow("Rename", DoopIcons.Pencil) {
                        actions = null
                        renameId = canvas.getString("id")
                    }
                    ActionRow("Duplicate", DoopIcons.CopyAll) {
                        actions = null
                        app.action {
                            val current = app.client
                            current.data("/api/canvases/$id/duplicate", "POST", discardSuccessBody = true)
                            if (current === app.client) refreshAfterSave("Canvas duplicated")
                        }
                    }
                    ActionRow("Share link", DoopIcons.Link) {
                        actions = null
                        SelectionActions.shareText(context, app.client.server.origin + "/c/$id")
                    }
                    if (canDeleteCanvas(canvas, app.user?.string("id"), app.workspaces))
                        DeleteAction("Delete canvas") {
                            actions = null
                            deleting = canvas
                        }
                }
            }
        }
    }
    app.newCanvasName?.let { name ->
        TextEntryDialog(
            "New canvas",
            "Canvas name",
            name,
            { app.newCanvasName = it },
            { app.newCanvasName = null },
            confirmLabel = "Create",
            pending = app.creatingCanvas,
        ) {
            app.submitCanvas(it, spaceId)
        }
    }
    renameId?.let { id ->
        val canvas = app.canvases.find { it.string("id") == id } ?: return@let
        key(id) {
            var name by rememberSaveable { mutableStateOf(canvas.optString("name")) }
            TextEntryDialog("Rename canvas", "Canvas name", name, { name = it }, { renameId = null }) {
                app.client.data("/api/canvases/$id", "PATCH", obj("name" to it))
                renameId = null
                refreshAfterSave("Canvas renamed")
            }
        }
    }
    deleting?.let { c ->
        ConfirmDialog(
            "Delete canvas?",
            "“${c.string("name") ?: "Untitled canvas"}” and all its frames will be permanently deleted for everyone.",
            { deleting = null },
        ) {
            app.deleteCanvas(c.getString("id"))
            deleting = null
            scope.launch { notices.showSnackbar("Canvas deleted") }
        }
    }
    if (working)
        Panel("Working agents", { working = false }) {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                val canvases = app.canvases.filter { it.objects("activeTasks").isNotEmpty() }
                if (canvases.isEmpty())
                    EmptyMessage(
                        "No active tasks",
                        "Send a prompt on a canvas to start an agent.",
                        DoopIcons.AutoAwesome,
                    )
                canvases.forEach { c ->
                    val tasks = active[c].orEmpty()
                    val queued = c.objects("activeTasks").size - tasks.size
                    ListItem(
                        leadingContent = { Symbol(DoopIcons.AutoAwesome) },
                        content = { Text(c.optString("name")) },
                        supportingContent = {
                            val labels = tasks.map { it.getString("agentName") }
                            Text(if (queued > 0) (labels + "$queued queued").joinToString() else labels.joinToString())
                        },
                        modifier =
                            Modifier.rowAction {
                                working = false
                                app.openBoard(c.getString("id"))
                            },
                    )
                }
            }
        }
}

@Composable
private fun NewCanvasButton(onClick: () -> Unit, modifier: Modifier = Modifier) {
    Button(
        onClick = onClick,
        modifier = modifier,
        shapes = ButtonDefaults.shapes(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
    ) {
        Icon(DoopIcons.Add, null, Modifier.size(18.dp))
        Spacer(Modifier.width(6.dp))
        Text("New canvas")
    }
}

internal class CanvasPreviews : LruCache<String, Bitmap>(8 * 1024 * 1024) {
    override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount
}

@Composable
private fun rememberPreview(
    client: DoopClient,
    previews: CanvasPreviews,
    id: String?,
    version: Long,
): Bitmap? {
    if (id == null) return null
    val path = "/i/$id.jpg?preview=$version"
    return key(client, path) {
        val image by
            produceState(previews.get(path)) {
                if (value != null) return@produceState
                value =
                    withContext(Dispatchers.IO) {
                        try {
                            client.http.newCall(client.request(path)).execute().use { response ->
                                if (!response.isSuccessful) return@use null
                                BitmapFactory.decodeStream(
                                    response.body.byteStream(),
                                    null,
                                    BitmapFactory.Options().apply { inSampleSize = 2 },
                                )?.also { previews.put(path, it) }
                            }
                        } catch (_: java.io.IOException) {
                            null
                        }
                    }
            }
        image
    }
}

@Composable
private fun CanvasPreview(image: android.graphics.Bitmap?, modifier: Modifier) {
    val outline = MaterialTheme.colorScheme.onSurface.copy(alpha = .10f)
    Box(
        modifier
            .clip(MaterialTheme.shapes.small)
            .border(1.dp, outline, MaterialTheme.shapes.small)
            .dotPaper(),
        contentAlignment = Alignment.Center,
    ) {
        image?.let {
            Image(it.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)
        }
            ?: Icon(
                DoopIcons.Layers,
                null,
                Modifier.size(28.dp),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
    }
}

@Composable
private fun SearchField(
    query: TextFieldState,
    interaction: MutableInteractionSource,
    focused: Boolean,
    exitSearch: () -> Unit,
    finishEditing: () -> Unit,
    modifier: Modifier,
) {
    val colors = MaterialTheme.colorScheme
    val keyboardFocus = focused && LocalInputModeManager.current.inputMode == InputMode.Keyboard
    val hovered by interaction.collectIsHoveredAsState()
    val fill by
        animateColorAsState(
            when {
                focused -> colors.secondaryContainer
                hovered -> colors.onSurface.copy(alpha = .04f).compositeOver(colors.surfaceVariant)
                else -> colors.surfaceVariant
            },
            animationSpec = MaterialTheme.motionScheme.fastEffectsSpec(),
            label = "Search fill",
        )
    val selection =
        remember(colors.primary) {
            TextSelectionColors(colors.primary, colors.primary.copy(alpha = .22f))
        }
    CompositionLocalProvider(LocalTextSelectionColors provides selection) {
        BasicTextField(
            state = query,
            modifier =
                modifier
                    .clip(CircleShape)
                    .background(fill)
                    .then(
                        if (keyboardFocus) Modifier.border(2.dp, colors.primary, CircleShape)
                        else Modifier
                    )
                    .semantics {
                        if (query.text.isNotEmpty()) contentDescription = "Search canvases"
                    },
            lineLimits = TextFieldLineLimits.SingleLine,
            interactionSource = interaction,
            keyboardOptions =
                KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
            onKeyboardAction = { finishEditing() },
            cursorBrush = SolidColor(colors.primary),
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.onSurface),
            decorator = { input ->
                Row(
                    Modifier.heightIn(min = 48.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (focused) {
                        Tool("Exit search", DoopIcons.ArrowBack, onClick = exitSearch)
                    } else {
                        Icon(
                            DoopIcons.Search,
                            null,
                            Modifier.size(48.dp).padding(14.dp),
                            tint = colors.onSurfaceVariant,
                        )
                    }
                    Box(
                        Modifier.weight(1f).padding(vertical = 8.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (query.text.isEmpty())
                            Text(
                                "Search canvases",
                                Modifier.padding(start = 2.dp, end = 14.dp),
                                style = MaterialTheme.typography.bodyLarge,
                                color = colors.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        input()
                    }
                    if (query.text.isNotEmpty())
                        Tool("Clear search", DoopIcons.Close) { query.clearText() }
                }
            },
        )
    }
}

@Composable
private fun CanvasTile(
    canvas: JSONObject,
    client: DoopClient,
    previews: CanvasPreviews,
    compact: Boolean,
    active: Boolean,
    modifier: Modifier,
    onOpen: () -> Unit,
    showActions: (Bitmap?) -> Unit,
) {
    val count = canvas.optInt("frameCount")
    val updated = canvas.optLong("updatedAt")
    val preview = rememberPreview(client, previews, canvas.string("previewFrameId"), updated)
    val onActions = { showActions(preview) }
    val timestamp =
        if (updated > 0)
            DateUtils.getRelativeTimeSpanString(
                    updated,
                    System.currentTimeMillis(),
                    DateUtils.MINUTE_IN_MILLIS,
                    DateUtils.FORMAT_ABBREV_RELATIVE,
                )
                .toString()
        else null
    val colors = MaterialTheme.colorScheme
    val shared = canvas.optBoolean("shared")
    val interaction = remember { MutableInteractionSource() }
    Column(
        modifier
            .feedback(interaction, MaterialTheme.shapes.small, shrink = true)
            .clip(MaterialTheme.shapes.small)
            .combinedClickable(
                interactionSource = interaction,
                indication = LocalIndication.current,
                onClick = onOpen,
                onLongClickLabel = "Canvas actions",
                onLongClick = onActions,
            )
    ) {
        if (!compact) CanvasPreview(preview, Modifier.fillMaxWidth().aspectRatio(1.42f))
        Row(
            Modifier.padding(
                top = if (compact) 8.dp else 6.dp,
                bottom = if (compact) 8.dp else 0.dp,
            ),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (compact) {
                CanvasPreview(preview, Modifier.size(76.dp, 56.dp))
                Spacer(Modifier.width(14.dp))
            }
            Column(
                Modifier.weight(1f).padding(start = if (compact) 0.dp else 2.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    canvas.optString("name", "Untitled canvas"),
                    style =
                        if (compact) MaterialTheme.typography.titleMedium
                        else MaterialTheme.typography.titleSmall,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                val frames = if (count == 1) "1 frame" else "$count frames"
                val detail =
                    if (active) "Agent working"
                    else
                        listOfNotNull(
                                if (shared) "Shared" else null,
                                if (
                                    timestamp == null ||
                                        (compact &&
                                            !shared &&
                                            LocalDensity.current.fontScale < 1.2f)
                                )
                                    frames
                                else null,
                                timestamp,
                            )
                            .joinToString(" · ")
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (active) AgentActivity()
                    Text(
                        detail,
                        style =
                            if (compact) MaterialTheme.typography.bodySmall
                            else MaterialTheme.typography.labelMedium,
                        color = if (active) colors.tertiary else colors.onSurfaceVariant,
                        maxLines = if (shared && compact || active) 2 else 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Tool("Canvas actions", DoopIcons.MoreVert, onClick = onActions)
        }
    }
}

private val dotOffsets = intArrayOf(18, 6, 28, 22, 0, 12, 9, 32, 4)

@Composable
private fun AgentActivity() {
    val ink = MaterialTheme.colorScheme.tertiary
    val cycle = rememberInfiniteTransition(label = "Working agent")
    val time =
        cycle.animateFloat(
            initialValue = 0f,
            targetValue = 36f,
            animationSpec = infiniteRepeatable(tween(1800, easing = LinearEasing)),
            label = "Activity dots",
        )
    val frame by remember(time) { derivedStateOf { time.value.toInt() } }
    Canvas(Modifier.size(13.dp)) {
        val unit = size.minDimension / 13f
        for (i in dotOffsets.indices) {
            val phase = (frame - dotOffsets[i] + 36) % 36 / 36f
            val t = if (phase < .2f) phase / .2f else ((.7f - phase) / .5f).coerceAtLeast(0f)
            drawCircle(
                color = ink,
                radius = 1.5f * unit,
                center = Offset((i % 3 * 5 + 1.5f) * unit, (i / 3 * 5 + 1.5f) * unit),
                alpha = .3f + .7f * t * t * (3 - 2 * t),
            )
        }
    }
}
