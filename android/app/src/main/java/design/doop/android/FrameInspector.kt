package design.doop.android

import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import kotlin.math.round
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

internal class InspectorTarget(initial: Frame, val element: ElementSelection? = null) {
    var frame by mutableStateOf(initial)
    var name by mutableStateOf(initial.name)
    var width by mutableStateOf(initial.width.asPixels())
    var height by mutableStateOf(initial.height.asPixels())
    val html = TextFieldState(initial.html)
    var expanded by mutableStateOf(false)
    var saving by mutableStateOf(false)
    var pendingLock by mutableStateOf<Boolean?>(null)
    var failure by mutableStateOf<String?>(null)
}

private fun Float.asPixels() = toString().removeSuffix(".0")

private fun Float.measurement() = (round(this * 100f) / 100f).asPixels()

private fun String.pixelValue(original: Float) =
    trim().replace(',', '.').toFloatOrNull()?.takeIf { it == original || it in 1f..Frame.MAX_PREVIEW_SIZE }

@Composable
internal fun FrameInspector(model: CanvasModel, target: InspectorTarget, onDismiss: () -> Unit) {
    var frame by target::frame
    val element = target.element?.takeIf { it.frameId == frame.id && it.html == frame.html }
    var name by target::name
    var width by target::width
    var height by target::height
    val html = target.html
    val htmlChanged by remember(html) { derivedStateOf { !frame.html.contentEquals(html.text) } }
    var expanded by target::expanded
    var attempted by remember { mutableStateOf(false) }
    var saving by target::saving
    var pendingLock by target::pendingLock
    var failure by target::failure
    var discard by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val scroll = rememberScrollState()
    val w = width.pixelValue(frame.width)
    val h = height.pixelValue(frame.height)
    val changed = name != frame.name || w != frame.width || h != frame.height || htmlChanged
    val busy = saving || pendingLock != null
    val current = model.board?.frames?.find { it.id == frame.id }
    val unavailable = when {
        busy -> null
        current == null -> "This frame was deleted."
        current.updatedAt != frame.updatedAt -> "This frame changed. Reopen properties to see the latest version."
        !model.connected -> "Reconnect to the canvas to make changes."
        !model.hasEditAccess -> "You no longer have permission to edit this canvas."
        else -> null
    }
    val canUpdate = model.canEdit && !busy && unavailable == null
    val locked = pendingLock ?: frame.locked
    val readOnly = locked || busy || unavailable != null

    fun close() {
        when {
            busy -> return
            expanded -> expanded = false
            changed -> discard = true
            else -> onDismiss()
        }
    }

    fun update(patch: JSONObject, lock: Boolean? = null) {
        if (!canUpdate) return
        failure = null
        saving = lock == null
        pendingLock = lock
        model.action {
            try {
                val saved = model.patchFrame(frame, patch)
                if (lock == null) model.inspector = null else frame = saved
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failure = e.message ?: "Couldn’t update the frame."
            } finally {
                saving = false
                pendingLock = null
            }
        }
    }

    fun save() {
        if (readOnly || !changed) return
        attempted = true
        if (name.isBlank() || w == null || h == null) {
            expanded = false
            scope.launch { scroll.animateScrollTo(0) }
            return
        }
        val patch = JSONObject()
        if (name != frame.name) patch.put("name", name)
        if (w != frame.width) patch.put("width", w)
        if (h != frame.height) patch.put("height", h)
        if (htmlChanged) patch.put("html", html.text.toString())
        update(patch)
    }

    Dialog(
        onDismissRequest = ::close,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        val dark = isSystemInDarkTheme()
        val focus = LocalFocusManager.current
        val colors = MaterialTheme.colorScheme
        SideEffect {
            if (window != null) {
                WindowCompat.getInsetsController(window, window.decorView).apply {
                    isAppearanceLightStatusBars = !dark
                    isAppearanceLightNavigationBars = !dark
                }
            }
        }
        Scaffold(
            modifier = Modifier.fillMaxSize().imePadding(),
            topBar = {
                InspectorBar(
                    expanded = expanded,
                    hasElement = element != null,
                    locked = frame.locked,
                    saving = saving,
                    canSave = canUpdate && changed && !locked,
                    busy = busy,
                    close = ::close,
                    save = {
                        focus.clearFocus()
                        save()
                    },
                )
            },
        ) { padding ->
            Column(
                Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                (unavailable ?: failure)?.let {
                    Text(
                        it,
                        Modifier.widthIn(max = 640.dp).fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 8.dp)
                            .semantics { liveRegion = LiveRegionMode.Polite },
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.error,
                    )
                }
                Column(
                    Modifier.widthIn(max = if (expanded) 960.dp else 640.dp)
                        .fillMaxSize()
                        .then(if (expanded) Modifier else Modifier.verticalScroll(scroll))
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                ) {
                    if (!expanded) {
                        if (element != null) ElementDetails(element)
                        Column {
                            if (element != null) PropertyLabel("Frame")
                            ActionGroup {
                                PropertyField(
                                    "Name", name, readOnly, invalid = attempted && name.isBlank(),
                                    next = true,
                                ) {
                                    name = it
                                    failure = null
                                }
                                if (attempted && name.isBlank()) FieldError("Enter a frame name.")
                                PropertyDivider()
                                PropertyPair(
                                    first = { field ->
                                        PropertyField(
                                            "Width", width, readOnly, field,
                                            pixels = true, invalid = attempted && w == null, next = true,
                                        ) {
                                            width = it
                                            failure = null
                                        }
                                    },
                                    second = { field ->
                                        PropertyField(
                                            "Height", height, readOnly, field,
                                            pixels = true, invalid = attempted && h == null,
                                        ) {
                                            height = it
                                            failure = null
                                        }
                                    },
                                )
                                if (attempted && (w == null || h == null))
                                    FieldError("Use a value from 1 to 10,000 px.")
                                PropertyDivider()
                                SettingsSwitch(
                                    "Lock frame",
                                    when {
                                        pendingLock == true -> "Locking frame…"
                                        pendingLock == false -> "Unlocking frame…"
                                        changed -> "Save edits before locking."
                                        locked -> "Unlock to edit or move."
                                        else -> "Prevent edits and moves."
                                    },
                                    if (locked) DoopIcons.Lock else DoopIcons.LockOpen,
                                    locked,
                                    enabled = canUpdate && !changed,
                                ) { value ->
                                    focus.clearFocus()
                                    update(obj("locked" to value), lock = value)
                                }
                            }
                        }
                    }
                    HtmlEditor(
                        state = html,
                        readOnly = readOnly,
                        expanded = expanded,
                        modifier = if (expanded) Modifier.weight(1f) else Modifier,
                        expand = { expanded = true },
                    )
                }
            }
        }
        if (discard)
            DoopDialog(
                onDismissRequest = { discard = false },
                title = "Discard changes?",
                text = { Text("Your edits to this frame haven’t been saved.") },
                confirmButton = {
                    TextButton(onClick = onDismiss) { Text("Discard", color = colors.error) }
                },
                dismissButton = {
                    TextButton(onClick = { discard = false }) { Text("Keep editing") }
                },
            )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun InspectorBar(
    expanded: Boolean,
    hasElement: Boolean,
    locked: Boolean,
    saving: Boolean,
    canSave: Boolean,
    busy: Boolean,
    close: () -> Unit,
    save: () -> Unit,
) {
    val density = LocalDensity.current
    val width = with(density) { LocalWindowInfo.current.containerSize.width.toDp() }
    val compact = width < 164.dp + 148.dp * density.fontScale
    val colors = MaterialTheme.colorScheme
    TopAppBar(
        colors = TopAppBarDefaults.topAppBarColors(containerColor = colors.background),
        navigationIcon = {
            if (expanded) Tool("Collapse editor", DoopIcons.Minimize, !busy, onClick = close)
            else Tool("Close", DoopIcons.Close, !busy, onClick = close)
        },
        title = {
            Text(
                when {
                    expanded -> "Frame HTML"
                    compact || hasElement -> "Properties"
                    else -> "Frame properties"
                },
                Modifier.focusable().semantics { heading() },
                style = MaterialTheme.typography.titleLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        },
        actions = {
            if (!locked)
                Button(
                    onClick = save,
                    enabled = canSave,
                    shapes = ButtonDefaults.shapes(),
                    modifier = Modifier.padding(end = 10.dp).semantics { contentDescription = "Save changes" },
                    contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp),
                ) {
                    if (saving) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    else Text("Save")
                }
        },
    )
}

@Composable
private fun PropertyLabel(text: String) {
    Text(
        text,
        Modifier.padding(start = 14.dp, bottom = 8.dp).semantics { heading() },
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun PropertyDivider() {
    HorizontalDivider(
        Modifier.padding(horizontal = 16.dp),
        color = MaterialTheme.colorScheme.outlineVariant,
    )
}

@Composable
private fun PropertyPair(
    first: @Composable (Modifier) -> Unit,
    second: @Composable (Modifier) -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val scale = LocalDensity.current.fontScale.coerceAtLeast(1f)
        if (maxWidth < 244.dp * scale) {
            Column {
                first(Modifier.fillMaxWidth())
                PropertyDivider()
                second(Modifier.fillMaxWidth())
            }
        } else {
            Row(verticalAlignment = Alignment.CenterVertically) {
                first(Modifier.weight(1f))
                VerticalDivider(
                    Modifier.height(34.dp * scale),
                    color = MaterialTheme.colorScheme.outlineVariant,
                )
                second(Modifier.weight(1f))
            }
        }
    }
}

@Composable
private fun FieldError(message: String) {
    Text(
        message,
        Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
    )
}

@Composable
private fun PropertyField(
    label: String,
    value: String,
    readOnly: Boolean,
    modifier: Modifier = Modifier,
    pixels: Boolean = false,
    invalid: Boolean = false,
    next: Boolean = false,
    onChange: (String) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    TextField(
        value,
        onChange,
        modifier = modifier.fillMaxWidth(),
        readOnly = readOnly,
        label = { Text(label) },
        suffix = if (pixels) ({ Text("px", style = MaterialTheme.typography.bodySmall) }) else null,
        isError = invalid,
        singleLine = true,
        textStyle = MaterialTheme.typography.bodyLarge.copy(
            fontFeatureSettings = if (pixels) "tnum" else null,
        ),
        keyboardOptions = KeyboardOptions(
            keyboardType = if (pixels) KeyboardType.Decimal else KeyboardType.Text,
            imeAction = if (next) ImeAction.Next else ImeAction.Done,
        ),
        shape = RectangleShape,
        colors = TextFieldDefaults.colors(
            focusedContainerColor = colors.secondaryContainer,
            unfocusedContainerColor = Color.Transparent,
            errorContainerColor = Color.Transparent,
            focusedIndicatorColor = colors.primary,
            unfocusedIndicatorColor = Color.Transparent,
            focusedLabelColor = colors.primary,
        ),
    )
}

@Composable
private fun ElementDetails(element: ElementSelection) {
    Column {
        PropertyLabel("Selected element")
        ActionGroup {
            Row(
                Modifier.fillMaxWidth().padding(16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(DoopIcons.Layers, null, Modifier.size(20.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        element.label,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (element.text.isNotBlank())
                        Text(
                            element.text,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                }
            }
            PropertyDivider()
            PropertyPair(
                first = {
                    ElementMetric("Position", "${element.x.measurement()}, ${element.y.measurement()} px", it)
                },
                second = {
                    ElementMetric("Size", "${element.width.measurement()} × ${element.height.measurement()} px", it)
                },
            )
        }
    }
}

@Composable
private fun ElementMetric(title: String, value: String, modifier: Modifier) {
    Column(modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
        Text(title, style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(value, style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"))
    }
}

@Composable
private fun HtmlEditor(
    state: TextFieldState,
    readOnly: Boolean,
    expanded: Boolean,
    modifier: Modifier,
    expand: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val shape = MaterialTheme.shapes.medium
    val lineHeight = 20.sp
    val lines = with(LocalDensity.current) {
        val available = LocalWindowInfo.current.containerSize.height.toDp() * .37f
        (available / lineHeight.toDp()).toInt().coerceIn(5, 20)
    }
    Column(
        modifier.fillMaxWidth().clip(shape).background(colors.surfaceVariant)
            .then(if (focused && !readOnly) Modifier.border(2.dp, colors.primary, shape) else Modifier)
    ) {
        if (!expanded) {
            Row(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(DoopIcons.Code, null, Modifier.size(19.dp), tint = colors.onSurfaceVariant)
                Text(
                    "Frame HTML",
                    Modifier.weight(1f).semantics { heading() },
                    style = MaterialTheme.typography.titleSmall,
                )
                Tool("Expand editor", DoopIcons.Maximize, onClick = expand)
            }
            PropertyDivider()
        }
        BasicTextField(
            state,
            Modifier.fillMaxWidth()
                .then(if (expanded) Modifier.weight(1f) else Modifier)
                .padding(horizontal = 16.dp, vertical = 14.dp)
                .semantics { contentDescription = "Frame HTML" },
            readOnly = readOnly,
            lineLimits = if (expanded) TextFieldLineLimits.Default else
                TextFieldLineLimits.MultiLine(minHeightInLines = lines, maxHeightInLines = lines),
            textStyle = MaterialTheme.typography.bodySmall.copy(
                fontFamily = FontFamily.Monospace,
                textDirection = TextDirection.Ltr,
                letterSpacing = 0.sp,
                lineHeight = lineHeight,
                color = colors.onSurface,
            ),
            cursorBrush = SolidColor(colors.primary),
            interactionSource = interaction,
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
            ),
        )
    }
}
