package design.doop.android

import android.content.Context
import android.content.Intent
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.espresso.Espresso
import androidx.test.ext.junit.runners.AndroidJUnit4
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class WebCaptureCanvasTest {
    @get:Rule val compose = createEmptyComposeRule()
    @Volatile private var socket: WebSocket? = null
    @Volatile private var patch: JSONObject? = null

    private fun await(matcher: SemanticsMatcher) {
        compose.waitUntil(15_000) { compose.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun secondPageCaptureAllowsEditsAndLiveResizeRestoresImageExport() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val prefs = context.getSharedPreferences("settings", 0)
        val original = prefs.getString("server", null)
        val normal = Frame("normal", "board", "Normal", 0f, 0f, 390f, 844f, "<p>Normal</p>", "one")
        val capture = normal.copy(
            id = "capture", name = "Capture", pageId = "two", width = 30_001f, height = 11_000f, updatedAt = 1,
        )
        val board = obj(
            "id" to "board", "name" to "Web captures", "role" to "edit",
            "pages" to JSONArray("""[{"id":"one","name":"First"},{"id":"two","name":"Second"}]"""),
            "frames" to JSONArray().put(normal.json()).put(capture.json()),
        )
        val listener = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (JSONObject(text).optString("type") == "join") {
                    socket = webSocket
                    webSocket.send(obj("type" to "init", "canvas" to board).toString())
                }
            }
        }
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/api/auth/get-session" -> MockResponse().setBody("""{"user":{"id":"user","name":"Tester"}}""")
                "/api/safety" -> MockResponse().setBody("""{"termsAccepted":true,"termsVersion":"1","blockedUsers":[]}""")
                "/api/canvases" -> MockResponse().setBody(JSONArray().put(board).toString())
                "/api/workspaces", "/api/model-account", "/api/oidc-config" -> MockResponse().setBody("{}")
                "/ws" -> MockResponse().withWebSocketUpgrade(listener).setHeader("Doop-Room-Limits", "1")
                "/api/frames/capture" -> {
                    val changes = JSONObject(request.body.readUtf8())
                    patch = changes
                    MockResponse().setBody(capture.copy(name = changes.getString("name"), updatedAt = 2).json().toString())
                }
                else -> MockResponse().setResponseCode(404)
            }
        }
        server.start()
        try {
            prefs.edit().putString("server", server.url("/").toString()).commit()
            ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                await(hasText("Web captures"))
                compose.onNodeWithText("Web captures").performClick()
                val editable = hasContentDescription("Add frame") and isEnabled()
                await(editable)
                compose.onNodeWithText("First").assertExists()
                compose.onNodeWithContentDescription("Pages").performClick()
                compose.onNodeWithText("Second").performClick()
                compose.onNodeWithContentDescription("Canvas menu").performClick()
                compose.onNodeWithText("Frames").performScrollTo().performClick()
                compose.onNodeWithText("Web preview only", substring = true).performClick()
                await(hasContentDescription("Frame properties"))
                compose.onNodeWithContentDescription("Frame properties").performClick()
                compose.onNodeWithText("Width").assertTextContains("30001")
                compose.onNodeWithText("Height").assertTextContains("11000")
                compose.onNodeWithContentDescription("Save changes").assertIsNotEnabled()
                compose.onNodeWithText("Name").performTextReplacement("Article")
                Espresso.closeSoftKeyboard()
                compose.onNodeWithContentDescription("Save changes").performClick()
                compose.waitUntil(10_000) {
                    patch != null && compose.onAllNodesWithContentDescription("Frame HTML").fetchSemanticsNodes().isEmpty()
                }
                compose.onNodeWithText("Article").assertExists()
                val changes = checkNotNull(patch)
                assertEquals("Article", changes.getString("name"))
                assertEquals(1L, changes.getLong("expectedUpdatedAt"))
                assertEquals(2, changes.length())
                compose.onNodeWithText("Retry").assertDoesNotExist()
                compose.onNodeWithContentDescription("Export selection").performClick()
                compose.onNodeWithText("Export HTML").assertExists()
                compose.onNodeWithText("Export PNG").assertDoesNotExist()
                val resized = capture.copy(width = 390f, height = 844f, name = "Article", updatedAt = 3)
                checkNotNull(socket).send(obj("type" to "frame:updated", "frame" to resized.json()).toString())
                await(hasText("Export PNG"))
                compose.onNodeWithContentDescription("Close").performClick()
                compose.onNodeWithText("Preview this large frame on the web.").assertDoesNotExist()
                compose.onNode(editable).assertExists()
            }
        } finally {
            prefs.edit().putString("server", original).commit()
            socket?.close(1000, null)
            server.shutdown()
        }
    }
}
