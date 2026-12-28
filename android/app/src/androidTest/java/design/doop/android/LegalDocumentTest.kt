package design.doop.android

import android.content.Context
import android.content.Intent
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import okhttp3.mockwebserver.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList

@RunWith(AndroidJUnit4::class)
class LegalDocumentTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val policy = """
        <html><head><style>.foo { color: red; }</style></head><body>
        <nav><a href="/pricing">Pricing</a></nav><main class="legal">
        <h1>Privacy Policy</h1><p>Last updated yesterday</p>
        <h2>Data &amp; retention</h2>
        <ul><li><strong>First</strong> item</li><li>Next item</li></ul>
        <script src="/tracker.js">fetch('/checkout')</script>
        <button>Upgrade</button><img src="/photo"><p>Contact <a href="/contact">support</a>.</p>
        </main><footer>Pricing</footer></body></html>
    """.trimIndent()

    @Test fun preservesDocumentStructureWithoutControlsOrDestinations() {
        val body = legalParagraphs(policy, "Privacy policy")
        assertEquals(
            listOf("Last updated yesterday", "Data & retention", "• First item", "• Next item", "Contact support."),
            body.map { it.text },
        )
        assertEquals(listOf("Data & retention"), body.filter { it.heading }.map { it.text })
        val plain = "<body><h1>Privacy policy</h1><p>Self-hosted policy.</p></body>"
        assertEquals("Self-hosted policy.", legalParagraphs(plain, "Privacy policy").single().text)
        assertTrue(runCatching { legalParagraphs(policy, "Terms of service") }.isFailure)
        val shell = """<main><h1>Doop</h1><p>Sign in</p></main>"""
        assertTrue(runCatching { legalParagraphs(shell, "Privacy policy") }.isFailure)
    }

    @Test fun readsBothDocumentsFromSelectedServerAndRetriesFailedRequests() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val prefs = context.getSharedPreferences("settings", 0)
        val previous = prefs.getString("server", null)
        val requests = CopyOnWriteArrayList<String>()
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path
                if (path == "/api/auth/get-session") return MockResponse().setBody("null")
                if (path == "/api/oidc-config") return MockResponse().setBody("{}")
                requests.add("$path ${request.getHeader("Accept")}")
                return when (path) {
                    "/privacy" -> when (requests.size) {
                        1 -> MockResponse().setResponseCode(503)
                        2 -> MockResponse().setBody("""<html><body><div id="root"></div><script src="/app.js"></script></body></html>""")
                        3 -> MockResponse().setBody(" ".repeat(256 * 1024) + policy)
                        else -> MockResponse().setBody(policy)
                    }
                    "/terms" -> MockResponse().setBody("<article><h1>Terms of Service</h1><p>Our terms.</p></article>")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        fun await(text: String) {
            compose.waitUntil(10_000) { compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty() }
        }
        server.start()
        try {
            prefs.edit().putString("server", server.url("/").toString()).commit()
            ActivityScenario.launch<MainActivity>(Intent(context, MainActivity::class.java)).use {
                await("Email")
                compose.onNodeWithContentDescription("Server settings").performClick()
                compose.onNodeWithText("Privacy policy").performScrollTo().performClick()
                repeat(3) {
                    compose.waitUntil(10_000) {
                        requests.size == it + 1 && compose.onAllNodesWithText("Retry").fetchSemanticsNodes().isNotEmpty()
                    }
                    if (it == 1) compose.onNodeWithText("Ask the server operator", substring = true).assertExists()
                    compose.onNodeWithText(server.url("/privacy").toString()).assertExists()
                    compose.onNodeWithText("Retry").performClick()
                }
                await("Last updated yesterday")
                compose.onNodeWithText("Pricing").assertDoesNotExist()
                compose.onNodeWithContentDescription("Close").performClick()
                compose.onNodeWithText("Terms of service").performScrollTo().performClick()
                await("Our terms.")
                assertEquals(List(4) { "/privacy text/html" } + "/terms text/html", requests.toList())
            }
        } finally {
            prefs.edit().putString("server", previous).commit()
            server.shutdown()
        }
    }
}
