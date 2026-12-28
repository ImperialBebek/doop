package design.doop.android

import java.net.URLEncoder
import org.json.JSONObject
import kotlin.math.abs

enum class FrameContent(internal val notice: String?) {
    Pending("Loading frame…"),
    Ready(null),
    Snapshot("Read-only preview"),
    Failed("Preview unavailable"),
}

internal data class Viewport(val page: String, val x: Float, val y: Float, val width: Float, val height: Float)

// The board always keeps geometry. Only a bounded window carries HTML.
// Selection can bring any frame to the front, including one far from the camera.
internal fun viewPriority(frames: List<Frame>, selected: String?, camera: Viewport?): List<String> {
    val candidates = frames.asSequence().filter { !it.hidden || it.id == selected }
    val nearby = if (camera == null) candidates.take(12) else {
        val cx = camera.x + camera.width / 2
        val cy = camera.y + camera.height / 2
        fun distance(f: Frame) = maxOf(
            (abs(f.x + f.width / 2 - cx) - f.width / 2) / camera.width.coerceAtLeast(1f),
            (abs(f.y + f.height / 2 - cy) - f.height / 2) / camera.height.coerceAtLeast(1f)
        )
        candidates.filter { distance(it) <= 0.8f }.sortedBy { distance(it) }
    }
    return (listOfNotNull(selected) + nearby.take(48).map { it.id }).distinct().take(48)
}

internal fun viewPath(canvasId: String, ids: List<String>): String {
    val args = ids.joinToString("&") { "frameId=" + URLEncoder.encode(it, "UTF-8") }
    return "/api/canvases/$canvasId/frame-views?mode=composed&version=1&$args"
}

internal data class ViewWindow(val frames: List<Frame>, val pending: List<String>)

internal fun viewWindow(frames: List<Frame>, priority: List<String>, maxChars: Int = 12 * 1024 * 1024): ViewWindow {
    val byId = frames.associateBy { it.id }
    var remaining = maxChars
    val retained = mutableSetOf<String>()
    val pending = mutableListOf<String>()
    for (id in priority) {
        val frame = byId[id] ?: continue
        if (frame.html.length > remaining) break
        remaining -= frame.html.length
        retained.add(id)
        if (frame.content == FrameContent.Pending) pending.add(id)
    }
    val next = frames.map { if (it.id in retained) it else it.withoutView() }
    return ViewWindow(next, pending.take(12))
}

// Results are an ordered prefix. A stale response cannot replace metadata,
// revive a deleted frame or clear newer HTML received after an edit.
internal fun readViews(page: JSONObject, requested: List<String>): Map<String, JSONObject> {
    require(page.getInt("version") == 1)
    val views = page.objects("views")
    require(views.isNotEmpty() && views.map { it.getString("frameId") } == requested.take(views.size))
    return views.associateBy { it.getString("frameId") }
}

internal fun Frame.withView(view: JSONObject): Frame {
    if (content != FrameContent.Pending || id != view.getString("frameId")) return this
    val kind = view.getString("kind")
    if (kind != "composed" && kind != "fallback") return copy(content = FrameContent.Failed)
    if (view.getLong("updatedAt") != updatedAt || view.optLong("rendered") != rendered) return this
    val ready = kind == "composed" && !view.optBoolean("readOnly")
    return copy(html = view.getString("html"), content = if (ready) FrameContent.Ready else FrameContent.Snapshot)
}
