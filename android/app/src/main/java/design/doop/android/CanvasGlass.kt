package design.doop.android

import android.os.Build
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp

internal class StageBackdrop(val layer: GraphicsLayer) {
    var origin by mutableStateOf(Offset.Zero)
}

@Composable
internal fun rememberStageBackdrop(translucent: Boolean): StageBackdrop? {
    if (!translucent || Build.VERSION.SDK_INT < 31 || !LocalView.current.isHardwareAccelerated)
        return null
    val layer = rememberGraphicsLayer()
    return remember(layer) { StageBackdrop(layer) }
}

internal fun Modifier.recordStage(backdrop: StageBackdrop?): Modifier {
    if (backdrop == null) return this
    return onGloballyPositioned { backdrop.origin = it.positionInRoot() }
        .drawWithContent {
            backdrop.layer.record { this@drawWithContent.drawContent() }
            drawLayer(backdrop.layer)
        }
}

@Composable
internal fun CanvasSurface(
    backdrop: StageBackdrop?,
    modifier: Modifier = Modifier,
    capsule: Boolean = false,
    focused: Boolean = false,
    content: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val dark = colors.surface.luminance() < .5f
    val edge =
        if (focused) colors.tertiary.copy(alpha = .72f)
        else if (dark) Color.White.copy(alpha = .17f) else Color.Black.copy(alpha = .10f)
    Surface(
        modifier = modifier,
        shape = if (capsule) CircleShape else MaterialTheme.shapes.extraLarge,
        color = if (backdrop == null) colors.surface else Color.Transparent,
        contentColor = colors.onSurface,
        border = BorderStroke(1.dp, edge),
        shadowElevation = if (capsule) 3.dp else 5.dp,
    ) {
        Box {
            if (backdrop != null) {
                var origin by remember { mutableStateOf(Offset.Zero) }
                val blur = with(androidx.compose.ui.platform.LocalDensity.current) { 12.dp.toPx() }
                val effect = remember(blur) { BlurEffect(blur, blur, TileMode.Clamp) }
                Box(
                    Modifier.matchParentSize()
                        .onGloballyPositioned { origin = it.positionInRoot() }
                        .graphicsLayer {
                            renderEffect = effect
                            clip = true
                        }
                        .drawBehind {
                            val shift = backdrop.origin - origin
                            translate(shift.x, shift.y) { drawLayer(backdrop.layer) }
                        }
                )
                Box(
                    Modifier.matchParentSize()
                        .background(colors.surface.copy(alpha = if (dark) .84f else .80f))
                )
            }
            content()
        }
    }
}
