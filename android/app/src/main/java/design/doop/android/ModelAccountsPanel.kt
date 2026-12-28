package design.doop.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
internal fun ModelAccountsPanel(app: AppModel, onDismiss: () -> Unit) {
    val client = app.client
    var result by remember(client) { mutableStateOf<JSONObject?>(null) }
    var refresh by remember { mutableIntStateOf(0) }
    val saving = app.switchingModelAccount
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(client, refresh, saving) {
        if (saving) return@LaunchedEffect
        error = null
        try {
            result = client.json("/api/agent-runners").also { it.getJSONArray("runners") }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            error = "Couldn’t load model accounts."
        }
    }
    Panel("Model accounts", onDismiss) {
        val accounts = result?.objects("runners").orEmpty()
        val current = result?.string("default")
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
            when {
                result == null && error == null ->
                    CircularProgressIndicator(Modifier.align(Alignment.CenterHorizontally).padding(24.dp))
                current == "gemini-cloud" ->
                    EmptyMessage("Managed by your server", "This server chooses the default model.", DoopIcons.Key)
                result != null && accounts.isEmpty() ->
                    EmptyMessage("No enabled accounts", "Doop will choose a model automatically.", DoopIcons.Key)
                accounts.isNotEmpty() -> {
                    Text(
                        "Choose the default for your account across all devices.",
                        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Column(Modifier.selectableGroup()) {
                        for (account in accounts) {
                            val provider = account.string("provider") ?: continue
                            val signedOut = account.optBoolean("signedOut")
                            val online = account.optBoolean("online", true)
                            Choice(
                                account.string("name") ?: provider,
                                provider == current,
                                when {
                                    signedOut -> "Signed out · Reconnect in Doop on the web or desktop."
                                    !online -> "Offline · Reconnect the desktop app to run tasks."
                                    else -> account.string("model")
                                },
                                enabled = !signedOut && online && !saving,
                            ) {
                                if (app.switchingModelAccount) return@Choice
                                if (provider == current) {
                                    app.board?.refreshModelAccount()
                                    return@Choice onDismiss()
                                }
                                scope.launch {
                                    app.switchModelAccount(provider)
                                    onDismiss()
                                }
                            }
                        }
                    }
                    if (saving) LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            }
            error?.let {
                Text(
                    it,
                    Modifier.padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodyMedium,
                )
                if (result == null) TextButton(onClick = { refresh++ }) { Text("Retry") }
            }
        }
    }
}
