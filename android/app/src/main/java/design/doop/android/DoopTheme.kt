@file:OptIn(androidx.compose.ui.text.ExperimentalTextApi::class)

package design.doop.android

import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.*
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// The same identity and typefaces as src/styles.css and the iOS app.
val Inter =
    FontFamily(
        (100..900 step 100).map { weight ->
            Font(
                R.font.inter,
                FontWeight(weight),
                variationSettings = FontVariation.Settings(FontVariation.weight(weight)),
            )
        }
    )
val Hanken =
    FontFamily(
        (100..900 step 100).map { weight ->
            Font(
                R.font.hanken_grotesk,
                FontWeight(weight),
                variationSettings = FontVariation.Settings(FontVariation.weight(weight)),
            )
        }
    )

private fun type(
    size: Int,
    line: Int,
    weight: FontWeight = FontWeight.Normal,
    hero: Boolean = false,
) =
    TextStyle(
        fontFamily = if (hero) Hanken else Inter,
        fontWeight = weight,
        fontSize = size.sp,
        lineHeight = line.sp,
        letterSpacing =
            when {
                size >= 24 -> (-.85).sp
                size >= 16 -> (-.35).sp
                else -> (-.12).sp
            },
    )

private val DoopTypography =
    Typography(
        displayLarge = type(48, 54, FontWeight.Light, true),
        displayMedium = type(40, 46, FontWeight.Light, true),
        displaySmall = type(34, 40, FontWeight.Light, true),
        headlineLarge = type(29, 36, FontWeight.SemiBold),
        headlineMedium = type(24, 30, FontWeight.Medium),
        headlineSmall = type(20, 26, FontWeight.SemiBold),
        titleLarge = type(18, 24, FontWeight.SemiBold),
        titleMedium = type(16, 22, FontWeight.Medium),
        titleSmall = type(13, 19, FontWeight.Medium),
        bodyLarge = type(15, 22),
        bodyMedium = type(14, 21),
        bodySmall = type(13, 18),
        labelLarge = type(14, 20, FontWeight.Medium),
        labelMedium = type(12, 16, FontWeight.Medium),
        labelSmall = type(11, 15, FontWeight.Medium),
    )

@Composable
fun DoopTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val ink = colorResource(R.color.doop_ink)
    val surface = if (dark) Color(0xFF191A1D) else Color.White
    val paper = colorResource(R.color.doop_paper)
    val inset = if (dark) Color(0xFF212226) else Color(0xFFF3F4F6)
    val muted = if (dark) Color(0xFFB6BBC3) else Color(0xFF5F636A)
    val line = if (dark) Color(0xFF777C85) else Color(0xFF777B82)
    val accent = ink
    val highlight = if (dark) Color(0xFF343538) else Color(0xFFE8E9EB)
    val base = if (dark) darkColorScheme() else lightColorScheme()
    val palette =
        base.copy(
            primary = ink,
            onPrimary = surface,
            primaryContainer = ink,
            onPrimaryContainer = surface,
            secondary = ink,
            onSecondary = surface,
            secondaryContainer = highlight,
            onSecondaryContainer = accent,
            tertiary = accent,
            onTertiary = paper,
            tertiaryContainer = highlight,
            onTertiaryContainer = accent,
            background = paper,
            onBackground = ink,
            surface = surface,
            onSurface = ink,
            surfaceVariant = inset,
            onSurfaceVariant = muted,
            surfaceTint = Color.Transparent,
            surfaceBright = surface,
            surfaceDim = inset,
            surfaceContainer = surface,
            surfaceContainerLow = surface,
            surfaceContainerLowest = paper,
            surfaceContainerHigh = surface,
            surfaceContainerHighest = inset,
            outline = line,
            outlineVariant = if (dark) Color(0xFF323439) else Color(0xFFE2E4E8),
            inverseSurface = ink,
            inverseOnSurface = surface,
            inversePrimary = surface,
            error = if (dark) Color(0xFFFF6B57) else Color(0xFFB72A1A),
            onError = if (dark) Color(0xFF3B1211) else Color.White,
            errorContainer = if (dark) Color(0xFF3B211E) else Color(0xFFFFEFEC),
            onErrorContainer = if (dark) Color(0xFFFFB4A8) else Color(0xFF8D291B),
        )
    MaterialExpressiveTheme(
        motionScheme = MotionScheme.expressive(),
        colorScheme = palette,
        typography = DoopTypography,
        shapes =
            Shapes(
                extraSmall = RoundedCornerShape(8.dp),
                small = RoundedCornerShape(12.dp),
                medium = RoundedCornerShape(16.dp),
                large = RoundedCornerShape(20.dp),
                extraLarge = RoundedCornerShape(24.dp),
            ),
        content = content,
    )
}

@Composable
fun DoopLogo(size: Int = 30) {
    Image(painterResource(R.drawable.doop_logo), null, Modifier.size(size.dp))
}

@Composable
fun Wordmark() {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        DoopLogo()
        Text(
            "Doop",
            fontFamily = Inter,
            fontWeight = FontWeight.ExtraBold,
            fontSize = 18.sp,
            letterSpacing = (-.18).sp,
        )
    }
}

@Composable
internal fun Modifier.feedback(
    source: MutableInteractionSource,
    shape: androidx.compose.ui.graphics.Shape,
    enabled: Boolean = true,
    shrink: Boolean = false,
): Modifier {
    val focused by source.collectIsFocusedAsState()
    val hovered by source.collectIsHoveredAsState()
    val pressed by source.collectIsPressedAsState()
    val ink = MaterialTheme.colorScheme.onSurface
    val motion =
        if (shrink) {
            val scale =
                animateFloatAsState(
                    if (pressed && enabled) .96f else 1f,
                    tween(if (pressed) 70 else 160),
                    label = "Press",
                )
            Modifier.graphicsLayer {
                scaleX = scale.value
                scaleY = scale.value
            }
        } else Modifier
    return this.then(motion)
        .then(
            when {
                !enabled -> Modifier
                focused -> Modifier.border(2.dp, ink, shape)
                hovered -> Modifier.border(1.dp, ink.copy(alpha = .24f), shape)
                else -> Modifier
            }
        )
        .then(if (enabled) Modifier.pointerHoverIcon(PointerIcon.Hand) else Modifier)
}

@Composable
internal fun Modifier.selectorAction(
    label: String,
    chip: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
): Modifier {
    val interaction = remember { MutableInteractionSource() }
    val shape = MaterialTheme.shapes.small
    return clickable(
            interactionSource = interaction,
            indication = null,
            role = Role.Button,
            onClickLabel = label,
            enabled = enabled,
            onClick = onClick,
        )
        .sizeIn(minWidth = 48.dp, minHeight = 48.dp)
        .padding(vertical = if (chip) 8.dp else 4.dp)
        .clip(shape)
        .feedback(interaction, shape, enabled)
        .indication(interaction, LocalIndication.current)
        .padding(horizontal = 10.dp, vertical = 4.dp)
}

@Composable
internal fun Modifier.rowAction(onClick: () -> Unit): Modifier {
    val interaction = remember { MutableInteractionSource() }
    val shape = MaterialTheme.shapes.small
    return clip(shape)
        .feedback(interaction, shape)
        .clickable(
            interactionSource = interaction,
            indication = androidx.compose.foundation.LocalIndication.current,
            role = Role.Button,
            onClick = onClick,
        )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ToolHint(label: String, content: @Composable () -> Unit) {
    TooltipBox(
        positionProvider =
            TooltipDefaults.rememberTooltipPositionProvider(TooltipAnchorPosition.Above),
        tooltip = { PlainTooltip { Text(label, style = MaterialTheme.typography.labelMedium) } },
        state = rememberTooltipState(),
        content = content,
    )
}

@Composable
fun Tool(
    label: String,
    icon: ImageVector,
    enabled: Boolean = true,
    animateIcon: Boolean = false,
    onClick: () -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    ToolHint(label) {
        IconButton(
            onClick = onClick,
            enabled = enabled,
            interactionSource = interaction,
            shapes = IconButtonDefaults.shapes(),
            modifier =
                Modifier.size(48.dp).feedback(interaction, CircleShape, enabled).semantics {
                    contentDescription = label
                },
        ) {
            if (animateIcon)
                Crossfade(
                    icon,
                    animationSpec = MaterialTheme.motionScheme.fastEffectsSpec(),
                    label = "Tool icon",
                ) {
                    Icon(it, null, Modifier.size(21.dp))
                }
            else Icon(icon, null, Modifier.size(21.dp))
        }
    }
}
