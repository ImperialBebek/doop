package design.doop.android

import android.text.style.BulletSpan
import android.text.style.RelativeSizeSpan
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import androidx.core.text.HtmlCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal data class LegalParagraph(val text: String, val heading: Boolean)

private val documentContainer = Regex("""<(main|article)\b[^>]*+>""", RegexOption.IGNORE_CASE)
private val pageBody = Regex("""<(body)\b[^>]*+>""", RegexOption.IGNORE_CASE)
private val decoration = Regex(
    """<(script|style|nav|footer|aside|form|button|noscript|iframe|svg)\b[^>]*+>""",
    RegexOption.IGNORE_CASE,
)

internal fun legalParagraphs(source: String, title: String): List<LegalParagraph> {
    val html = buildString {
        var cursor = 0
        while (true) {
            val start = decoration.find(source, cursor) ?: break
            append(source, cursor, start.range.first)
            val close = "</${start.groupValues[1]}>"
            val end = source.indexOf(close, start.range.last + 1, ignoreCase = true)
            require(end >= 0)
            cursor = end + close.length
        }
        append(source, cursor, source.length)
    }
    val tag = documentContainer.find(html) ?: pageBody.find(html) ?: error("Missing document")
    val start = tag.range.last + 1
    val end = html.indexOf("</${tag.groupValues[1]}>", start, ignoreCase = true)
    require(end > start)
    val body = HtmlCompat.fromHtml(html.substring(start, end), HtmlCompat.FROM_HTML_MODE_COMPACT)
    var offset = 0
    val paragraphs = body.toString().split('\n').mapNotNull { line ->
        val from = offset
        offset += line.length + 1
        val text = line.replace("\uFFFC", "").trim()
        if (text.isEmpty()) return@mapNotNull null
        val until = from + line.length
        val heading = body.getSpans(from, until, RelativeSizeSpan::class.java).isNotEmpty()
        val bullet = body.getSpans(from, until, BulletSpan::class.java).isNotEmpty()
        LegalParagraph(if (bullet) "• $text" else text, heading)
    }
    require(paragraphs.size > 1 && paragraphs.first().text.equals(title, ignoreCase = true))
    return paragraphs.drop(1)
}

@Composable
internal fun LegalDocument(client: DoopClient, title: String, path: String, dismiss: () -> Unit) {
    var retry by remember { mutableIntStateOf(0) }
    val paragraphs by produceState<List<LegalParagraph>?>(null, client, path, retry) {
        value = null
        value = try {
            val html = client.data(path, accept = "text/html", maxBytes = 256 * 1024)
            withContext(Dispatchers.Default) { legalParagraphs(html, title) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList()
        }
    }
    Panel(title, dismiss, subtitle = client.server.url.host) {
        val body = paragraphs
        when {
            body == null -> CircularProgressIndicator(Modifier.align(Alignment.CenterHorizontally).padding(16.dp))
            body.isEmpty() -> {
                Text(
                    if (client.server.origin == "https://doop.design")
                        "Couldn’t load this document. Try again or copy the address to open it in your browser."
                    else "This server didn’t return a readable document. Ask the server operator for a copy or try again.",
                    Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodyMedium,
                )
                SelectionContainer { Text(client.server.api(path).toString()) }
                TextButton(onClick = { retry++ }) { Text("Retry") }
            }
            else -> LazyColumn(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                items(body) { paragraph ->
                    SelectionContainer {
                        Text(
                            paragraph.text,
                            if (paragraph.heading) Modifier.padding(top = 8.dp).semantics { heading() } else Modifier,
                            style = if (paragraph.heading) MaterialTheme.typography.titleMedium
                                else MaterialTheme.typography.bodyLarge,
                        )
                    }
                }
            }
        }
    }
}
