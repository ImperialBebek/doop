package design.doop.android

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.*
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CanvasSocketLimitTest {
    @Test fun strippedUpgradeHeaderRequiresExplicitProofOnTheSameConnection() = runBlocking {
        val messages = CopyOnWriteArrayList<JSONObject>()
        val server = MockWebServer()
        val listener = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                val event = JSONObject(text)
                messages.add(event)
                when (event.getString("type")) {
                    "room:limits" -> webSocket.send(obj("type" to "room:limits", "version" to 1).toString())
                    "join" -> webSocket.send(obj("type" to "init", "canvas" to obj("id" to "board", "role" to "edit")).toString())
                }
            }
        }
        server.enqueue(MockResponse().withWebSocketUpgrade(listener))
        withCanvas(server) { model ->
            withTimeout(10_000) { while (model.connecting) delay(25) }
            assertTrue(model.canEdit)
            assertEquals(listOf("room:limits", "join"), messages.map { it.getString("type") })
            assertEquals(1, messages.first().length())
            assertEquals(maxEventBytes, messages.last().getInt("maxEventBytes"))
        }
    }

    @Test fun unsupportedReplyCannotSupplyAnUnrequestedBoard() = runBlocking {
        val messages = CopyOnWriteArrayList<String>()
        val server = MockWebServer()
        for (reply in listOf(
            obj("type" to "init", "canvas" to obj("id" to "board", "role" to "edit")),
            obj("type" to "room:limits", "version" to 2),
            obj("type" to "room:limits", "version" to "1"),
        )) {
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    messages.add(JSONObject(text).getString("type"))
                    webSocket.send(reply.toString())
                }
            }))
        }
        withCanvas(server) { model ->
            repeat(3) { index ->
                if (index > 0) model.retryConnection()
                withTimeout(10_000) { while (model.connecting) delay(25) }
                assertTrue(model.waitingForRetry)
                assertFalse(model.canEdit)
                assertNull(model.board)
            }
            assertEquals(List(3) { "room:limits" }, messages.toList())
        }
    }

    @Test fun unsupportedServerNeverGetsAJoinAndRetryChecksEachUpgrade() = runBlocking {
        val joins = CopyOnWriteArrayList<String>()
        val server = MockWebServer()
        val listener = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                val event = JSONObject(text)
                if (event.optString("type") != "join") return
                joins.add(event.getString("canvasId"))
                webSocket.send(obj("type" to "init", "canvas" to obj("id" to "board", "role" to "edit")).toString())
            }
        }
        server.enqueue(MockResponse().withWebSocketUpgrade(listener))
        server.enqueue(MockResponse().withWebSocketUpgrade(listener).setHeader("Doop-Room-Limits", "0"))
        server.enqueue(MockResponse().withWebSocketUpgrade(listener).setHeader("Doop-Room-Limits", "1"))
        withCanvas(server) { model ->
            for (attempt in 1..2) {
                withTimeout(15_000) { while (model.connectionError == null) delay(25) }
                assertTrue(model.connectionError!!.contains(if (attempt == 1) "in time" else "Update the server"))
                assertFalse(model.connecting)
                assertFalse(model.canEdit)
                assertNull(model.board)
                model.stop()
                model.start()
                assertFalse(model.connecting)
                assertEquals(attempt, server.requestCount)
                assertTrue(joins.isEmpty())
                model.retryConnection()
            }
            withTimeout(15_000) { while (!model.connected) delay(25) }
            assertEquals(listOf("board"), joins.toList())
            assertTrue(model.canEdit)
            assertNull(model.connectionError)
        }
    }

    @Test fun oversizeCloseWaitsForExplicitRetryAndRenegotiates() = runBlocking {
        val budgets = CopyOnWriteArrayList<Long>()
        val server = MockWebServer()
        val listener = object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                val event = JSONObject(text)
                if (event.optString("type") != "join") return
                budgets.add(event.optLong("maxEventBytes"))
                if (budgets.size == 1) webSocket.close(1009, "canvas event too large")
                else webSocket.send(obj("type" to "init", "canvas" to obj("id" to "board", "role" to "edit")).toString())
            }
        }
        repeat(2) { server.enqueue(MockResponse().withWebSocketUpgrade(listener).setHeader("Doop-Room-Limits", "1")) }
        withCanvas(server) { model ->
            withTimeout(15_000) { while (model.connectionError == null) delay(25) }
            assertTrue(model.connectionError!!.contains("too large"))
            assertFalse(model.connecting)
            assertFalse(model.canEdit)
            assertNull(model.board)
            delay(2500)
            assertEquals(1, budgets.size)
            model.stop()
            model.start()
            assertFalse(model.connecting)
            model.retryConnection()
            withTimeout(15_000) { while (!model.connected) delay(25) }
            val limit = minOf(Runtime.getRuntime().maxMemory() / 16, 64L * 1024 * 1024)
            assertEquals(listOf(limit, limit), budgets.toList())
            assertTrue(model.canEdit)
            assertNull(model.connectionError)
        }
    }

    private suspend fun withCanvas(server: MockWebServer, verify: suspend (CanvasModel) -> Unit) {
        server.enqueue(MockResponse().setBody("{}"))
        server.start()
        val context = ApplicationProvider.getApplicationContext<Context>()
        val client = DoopClient(context, ServerAddress.parse(server.url("/").toString(), true))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val model = CanvasModel("board", client, "Test", scope)
        try {
            withContext(Dispatchers.Main) {
                model.start()
                verify(model)
            }
        } finally {
            withContext(Dispatchers.Main) { model.dispose() }
            scope.cancel()
            client.close()
            server.shutdown()
        }
    }
}
