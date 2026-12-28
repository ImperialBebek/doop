package design.doop.android

import org.junit.Assert.*
import org.junit.Test

class WebCaptureFrameTest {
    @Test fun onlyNativeSizeFramesCanBePreviewedOrExportedAsPng() {
        val frame = Frame("id", "c", "capture", 0f, 0f, 10_000f, 10_000f, "")
        assertTrue(frame.canPreview)
        assertFalse(frame.copy(height = 10_000.5f).canPreview)
        assertFalse(frame.copy(width = 10_000.5f).canPreview)
    }

    @Test fun frameWritesKeepOriginalDimensionsBeyondThePlaceholderSize() {
        fun parse(width: Number, height: Number) =
            Frame.parse(obj("id" to "frame", "width" to width, "height" to height))
        val body = parse(120_000, 100_001).body()
        assertEquals(120_000, body.getInt("width"))
        assertEquals(100_001, body.getInt("height"))
        assertThrows(IllegalArgumentException::class.java) { parse(0, 100) }
        assertThrows(IllegalArgumentException::class.java) { parse(100, -1) }
        assertThrows(IllegalArgumentException::class.java) { parse(100, Double.MAX_VALUE) }
    }
}
