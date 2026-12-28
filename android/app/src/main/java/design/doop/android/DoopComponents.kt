@file:OptIn(ExperimentalMaterial3Api::class)

package design.doop.android

import androidx.compose.animation.Crossfade
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@Composable
fun DoopField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    maxLines: Int = 1,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    trailing: @Composable (() -> Unit)? = null,
    invalid: Boolean = false,
) {
    OutlinedTextField(
        value,
        onValueChange,
        modifier = modifier.fillMaxWidth(),
        enabled = enabled,
        label = { Text(label) },
        singleLine = maxLines == 1,
        maxLines = maxLines,
        keyboardOptions = keyboardOptions,
        keyboardActions = keyboardActions,
        trailingIcon = trailing,
        isError = invalid,
        shape = MaterialTheme.shapes.small,
        textStyle = MaterialTheme.typography.bodyLarge,
        colors = fieldColors(),
    )
}

@Composable
private fun fieldColors(): TextFieldColors {
    val colors = MaterialTheme.colorScheme
    return OutlinedTextFieldDefaults.colors(
        focusedBorderColor = colors.tertiary,
        focusedLabelColor = colors.tertiary,
        cursorColor = colors.tertiary,
        unfocusedBorderColor = colors.outlineVariant,
        unfocusedContainerColor = colors.surfaceVariant,
        focusedContainerColor = colors.surface,
    )
}

@Composable
internal fun PasswordField(
    state: TextFieldState,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    invalid: Boolean = false,
    visible: Boolean = false,
    submit: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    OutlinedSecureTextField(
        state = state,
        modifier = modifier.fillMaxWidth(),
        enabled = enabled,
        label = { Text("Password") },
        isError = invalid,
        trailingIcon = trailing,
        textObfuscationMode =
            if (visible) TextObfuscationMode.Visible else TextObfuscationMode.Hidden,
        keyboardOptions =
            KeyboardOptions(
                keyboardType = KeyboardType.Password,
                imeAction = ImeAction.Done,
                autoCorrectEnabled = false,
            ),
        onKeyboardAction = if (submit != null) { _ -> submit() } else null,
        shape = MaterialTheme.shapes.small,
        textStyle = MaterialTheme.typography.bodyLarge,
        colors = fieldColors(),
    )
}

@Composable
fun SectionLabel(text: String) {
    Text(
        text,
        Modifier.padding(start = 14.dp, top = 20.dp, bottom = 8.dp).semantics { heading() },
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
fun Initials(name: String, size: Int = 44) {
    val initials =
        remember(name) {
            val words = name.trim().split(Regex("\\s+")).filter(String::isNotEmpty)
            val letters = if (words.size > 1) listOf(words.first(), words.last()) else words
            letters
                .joinToString("") { it.substring(0, it.offsetByCodePoints(0, 1)) }
                .uppercase()
                .ifEmpty { "D" }
        }
    Surface(
        modifier = Modifier.clearAndSetSemantics {},
        shape = CircleShape,
        color = MaterialTheme.colorScheme.primary,
    ) {
        Box(Modifier.size(size.dp), contentAlignment = Alignment.Center) {
            Text(
                initials,
                style = MaterialTheme.typography.titleSmall,
                fontSize = with(LocalDensity.current) { (size * .36f).dp.toSp() },
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
    }
}

@Composable
fun Symbol(icon: ImageVector) {
    Surface(
        shape = MaterialTheme.shapes.small,
        color = MaterialTheme.colorScheme.secondaryContainer,
    ) {
        Icon(icon, null, Modifier.padding(10.dp).size(20.dp))
    }
}

@Composable
fun Panel(
    title: String,
    onDismiss: () -> Unit,
    subtitle: String? = null,
    leading: (@Composable () -> Unit)? = null,
    subtitleLines: Int = 1,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val sheet =
        rememberBottomSheetState(
            initialValue = SheetValue.Hidden,
            enabledValues = setOf(SheetValue.Hidden, SheetValue.Expanded),
        )
    val scope = rememberCoroutineScope()
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheet,
        sheetMaxWidth = 560.dp,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        containerColor = colors.surface,
        contentColor = colors.onSurface,
        dragHandle = {
            Box(
                Modifier.padding(top = 12.dp, bottom = 8.dp)
                    .size(32.dp, 4.dp)
                    .background(colors.onSurface.copy(alpha = .24f), CircleShape)
            )
        },
    ) {
        Column(
            Modifier.fillMaxWidth()
                .heightIn(max = 720.dp)
                .imePadding()
                .semantics { paneTitle = title }
                .padding(horizontal = 16.dp)
                .padding(bottom = 16.dp)
        ) {
            Row(
                Modifier.padding(start = 8.dp, bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                leading?.invoke()
                Column(Modifier.weight(1f)) {
                    Text(
                        title,
                        style = MaterialTheme.typography.headlineSmall,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.semantics { heading() },
                    )
                    if (subtitle != null)
                        Text(
                            subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.onSurfaceVariant,
                            maxLines = subtitleLines,
                            overflow = TextOverflow.Ellipsis,
                        )
                }
                Box(contentAlignment = Alignment.Center) {
                    Box(Modifier.size(32.dp).background(colors.surfaceVariant, CircleShape))
                    Tool("Close", DoopIcons.Close) {
                        scope.launch {
                            sheet.hide()
                            if (!sheet.isVisible) onDismiss()
                        }
                    }
                }
            }
            content()
        }
    }
}

@Composable
internal fun ActionGroup(content: @Composable ColumnScope.() -> Unit) {
    Column(
        Modifier.fillMaxWidth()
            .clip(MaterialTheme.shapes.medium)
            .background(MaterialTheme.colorScheme.surfaceVariant),
        content = content,
    )
}

@Composable
internal fun SettingsSwitch(
    title: String,
    detail: String,
    icon: ImageVector,
    checked: Boolean,
    enabled: Boolean = true,
    onCheckedChange: (Boolean) -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val shape = MaterialTheme.shapes.small
    val colors = MaterialTheme.colorScheme
    Row(
        Modifier.fillMaxWidth()
            .clip(shape)
            .feedback(interaction, shape, enabled)
            .toggleable(
                value = checked,
                enabled = enabled,
                interactionSource = interaction,
                indication = LocalIndication.current,
                role = Role.Switch,
                onValueChange = onCheckedChange,
            )
            .heightIn(min = 64.dp)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Crossfade(
            icon,
            animationSpec = MaterialTheme.motionScheme.fastEffectsSpec(),
            label = "Setting icon",
        ) {
            Icon(it, null, Modifier.size(21.dp), tint = colors.onSurfaceVariant)
        }
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = colors.onSurface)
            Text(
                detail,
                style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant,
            )
        }
        Switch(
            checked,
            onCheckedChange = null,
            enabled = enabled,
            colors =
                SwitchDefaults.colors(
                    checkedTrackColor = colors.primary,
                    checkedThumbColor = colors.onPrimary,
                ),
        )
    }
}

@Composable
internal fun PendingAccountAction(label: String, centered: Boolean = false) {
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 52.dp)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement =
            Arrangement.spacedBy(
                14.dp,
                if (centered) Alignment.CenterHorizontally else Alignment.Start,
            ),
    ) {
        CircularProgressIndicator(Modifier.size(21.dp), strokeWidth = 2.dp)
        Text(
            label,
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurface,
        )
    }
}

@Composable
internal fun ActionDivider() {
    HorizontalDivider(
        Modifier.padding(horizontal = 14.dp),
        color = MaterialTheme.colorScheme.onSurface.copy(alpha = .10f),
    )
}

@Composable
internal fun DeleteAction(label: String, checking: Boolean = false, onClick: () -> Unit) {
    ActionDivider()
    if (checking) PendingAccountAction("Checking account…")
    else ActionRow(label, DoopIcons.DeleteOutline, danger = true, onClick = onClick)
}

@Composable
fun Modifier.dotPaper(): Modifier {
    val dot = MaterialTheme.colorScheme.outline.copy(alpha = .26f)
    return background(MaterialTheme.colorScheme.surfaceVariant).drawBehind {
        val pitch = 16.dp.toPx()
        var x = size.width / 2 % pitch
        while (x < size.width) {
            var y = size.height / 2 % pitch
            while (y < size.height) {
                drawCircle(dot, .85.dp.toPx(), Offset(x, y))
                y += pitch
            }
            x += pitch
        }
    }
}

@Composable
fun EmptyIllustration(icon: ImageVector) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.size(104.dp, 84.dp), contentAlignment = Alignment.Center) {
        Surface(
            Modifier.size(54.dp, 60.dp).graphicsLayer {
                rotationZ = -12f
                translationX = -10.dp.toPx()
            },
            shape = MaterialTheme.shapes.small,
            color = colors.surfaceVariant,
            border = BorderStroke(1.dp, colors.outlineVariant),
        ) {}
        Surface(
            Modifier.size(54.dp, 60.dp).graphicsLayer {
                rotationZ = 8f
                translationX = 6.dp.toPx()
            },
            shape = MaterialTheme.shapes.small,
            color = colors.surface,
            border = BorderStroke(1.dp, colors.outlineVariant),
            shadowElevation = 2.dp,
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(icon, null, Modifier.size(25.dp), tint = colors.tertiary)
            }
        }
    }
}

@Composable
fun EmptyMessage(title: String, detail: String, icon: ImageVector? = DoopIcons.ViewQuilt) {
    Column(
        Modifier.fillMaxWidth().padding(if (icon == null) 8.dp else 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (icon != null) EmptyIllustration(icon)
        Text(title, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
        Text(
            detail,
            style = MaterialTheme.typography.bodyMedium,
            textAlign = TextAlign.Center,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
fun ActionRow(
    label: String,
    icon: ImageVector,
    danger: Boolean = false,
    detail: String? = null,
    value: String? = null,
    opensPanel: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val color = if (danger) colors.error else colors.onSurface
    Row(
        Modifier.fillMaxWidth()
            .rowAction(onClick)
            .heightIn(min = 52.dp)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(
            icon,
            null,
            Modifier.size(21.dp),
            tint = if (danger) color else colors.onSurfaceVariant,
        )
        Column(Modifier.weight(1f)) {
            Text(
                label,
                color = color,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = if (danger) FontWeight.Medium else FontWeight.Normal,
            )
            if (detail != null)
                Text(
                    detail,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant,
                )
        }
        if (value != null)
            Text(
                value,
                Modifier.widthIn(max = 96.dp),
                style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        val direction = androidx.compose.ui.platform.LocalLayoutDirection.current
        if (opensPanel)
            Icon(
                DoopIcons.ExpandMore,
                null,
                Modifier.size(17.dp).graphicsLayer {
                    rotationZ =
                        if (direction == androidx.compose.ui.unit.LayoutDirection.Rtl) 90f else -90f
                },
                tint = colors.onSurfaceVariant,
            )
    }
}

@Composable
fun Choice(
    label: String,
    selected: Boolean,
    detail: String? = null,
    leading: (@Composable () -> Unit)? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val interaction = remember { MutableInteractionSource() }
    Row(
        Modifier.fillMaxWidth()
            .clip(MaterialTheme.shapes.small)
            .feedback(interaction, MaterialTheme.shapes.small, enabled)
            .background(if (selected) colors.surfaceVariant else Color.Transparent)
            .selectable(
                selected,
                enabled = enabled,
                interactionSource = interaction,
                indication = LocalIndication.current,
                onClick = onClick,
                role = androidx.compose.ui.semantics.Role.RadioButton,
            )
            .heightIn(min = 52.dp)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (leading != null) {
            leading()
            Spacer(Modifier.width(14.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(
                label,
                style =
                    if (selected) MaterialTheme.typography.titleMedium
                    else MaterialTheme.typography.bodyLarge,
                color = if (enabled) colors.onSurface else colors.onSurfaceVariant,
            )
            if (detail != null)
                Text(
                    detail,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant,
                )
        }
        if (selected)
            Box(
                Modifier.padding(start = 12.dp).size(22.dp).background(colors.primary, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(DoopIcons.Check, null, Modifier.size(15.dp), tint = colors.onPrimary)
            }
    }
}
