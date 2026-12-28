package design.doop.android

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.*

@Composable
internal fun DoopDialog(
    title: String,
    onDismissRequest: () -> Unit,
    text: @Composable () -> Unit,
    confirmButton: @Composable () -> Unit,
    dismissButton: (@Composable () -> Unit)? = null,
) {
    AlertDialog(
        onDismissRequest = onDismissRequest,
        properties =
            DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
        modifier =
            Modifier.safeDrawingPadding()
                .widthIn(max = 448.dp)
                .padding(horizontal = 20.dp, vertical = 12.dp)
                .fillMaxWidth(),
        containerColor = MaterialTheme.colorScheme.surface,
        shape = MaterialTheme.shapes.extraLarge,
        title = {
            Text(
                title,
                style = MaterialTheme.typography.headlineSmall,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        },
        text = text,
        confirmButton = confirmButton,
        dismissButton = dismissButton,
    )
}

@Composable
internal fun ErrorDialog(message: String, dismiss: () -> Unit) {
    DoopDialog(
        title = "Couldn’t finish",
        onDismissRequest = dismiss,
        text = { Text(message, Modifier.verticalScroll(rememberScrollState())) },
        confirmButton = { TextButton(onClick = dismiss) { Text("OK") } },
    )
}

@Composable
fun ActionDialog(
    title: String,
    onDismiss: () -> Unit,
    label: String = "Save",
    onConfirm: suspend () -> Unit,
    destructive: Boolean = false,
    confirmEnabled: Boolean = true,
    pending: Boolean = false,
    content: @Composable ColumnScope.(submit: () -> Unit, busy: Boolean) -> Unit,
) {
    val app = androidx.lifecycle.viewmodel.compose.viewModel<AppModel>()
    var submitting by app::submittingDialog
    val busy = submitting || pending
    var error by remember { mutableStateOf<String?>(null) }
    val revealError = remember { BringIntoViewRequester() }
    val dialog = rememberCoroutineScope()
    fun submit() {
        if (submitting || pending || !confirmEnabled) return
        submitting = true
        error = null
        app.action {
            try {
                onConfirm()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val message =
                    when {
                        e is java.io.IOException && e !is ApiException ->
                            "Couldn’t reach Doop. Check your connection and try again."
                        else -> e.message ?: "Couldn’t finish. Try again."
                    }
                if (dialog.isActive) error = message else app.error = message
            } finally {
                submitting = false
            }
        }
    }
    DoopDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = title,
        text = {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                content(::submit, busy)
                error?.let {
                    Text(
                        it,
                        Modifier.bringIntoViewRequester(revealError).semantics {
                            liveRegion = LiveRegionMode.Polite
                        },
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    LaunchedEffect(it) { revealError.bringIntoView() }
                }
            }
        },
        confirmButton = {
            Button(
                shapes = ButtonDefaults.shapes(),
                colors =
                    if (destructive)
                        ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.error,
                            contentColor = MaterialTheme.colorScheme.onError,
                        )
                    else ButtonDefaults.buttonColors(),
                onClick = ::submit,
                enabled = !busy && confirmEnabled,
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        Modifier.size(16.dp),
                        color = LocalContentColor.current,
                        strokeWidth = 2.dp,
                    )
                    Spacer(Modifier.width(8.dp))
                }
                Text(label)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss, enabled = !busy) { Text("Cancel") } },
    )
}

@Composable
fun TextEntryDialog(
    title: String,
    label: String,
    text: String,
    onTextChange: (String) -> Unit,
    onDismiss: () -> Unit,
    confirmLabel: String = "Save",
    pending: Boolean = false,
    onSave: suspend (String) -> Unit,
) {
    val focus = remember { FocusRequester() }
    var invalid by remember { mutableStateOf(false) }
    ActionDialog(
        title,
        onDismiss,
        label = confirmLabel,
        pending = pending,
        onConfirm = {
            invalid = text.isBlank()
            if (invalid) return@ActionDialog
            onSave(text.trim())
        },
    ) { submit, busy ->
        DoopField(
            text,
            {
                onTextChange(it)
                invalid = false
            },
            label,
            Modifier.focusRequester(focus),
            enabled = !busy,
            invalid = invalid,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { submit() }),
        )
        if (invalid)
            Text(
                "Enter a name.",
                Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
        LaunchedEffect(busy) { if (busy) keyboard?.hide() else focus.requestFocus() }
    }
}

@Composable
fun ConfirmDialog(
    title: String,
    description: String,
    onDismiss: () -> Unit,
    onConfirm: suspend () -> Unit,
) {
    ActionDialog(title, onDismiss, "Delete", onConfirm, destructive = true) { _, _ ->
        Text(description)
    }
}
