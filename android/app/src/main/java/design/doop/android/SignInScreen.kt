package design.doop.android

import androidx.compose.animation.*
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException

@Composable
internal fun SignInScreen(app: AppModel) {
    var email by rememberSaveable { mutableStateOf("") }
    val password = remember { TextFieldState() }
    var name by rememberSaveable { mutableStateOf("") }
    var registrationRequested by rememberSaveable { mutableStateOf(false) }
    val registrationAllowed = app.providers.optBoolean("emailPasswordSignup", true)
    val register = registrationRequested && registrationAllowed
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val context = LocalContext.current
    val providers =
        listOf(
                "google" to "Google",
                "microsoft" to "Microsoft",
                "github" to "GitHub",
                "apple" to "Apple",
                "oidc" to (app.providers.string("displayName") ?: "SSO"),
            )
            .filter { app.providers.optBoolean(if (it.first == "oidc") "enabled" else it.first) }
    val colors = MaterialTheme.colorScheme
    val focus = LocalFocusManager.current
    var showPassword by remember { mutableStateOf(false) }
    var attempted by remember { mutableStateOf(false) }
    val incomplete = email.isBlank() || password.text.isBlank() || (register && name.isBlank())

    LaunchedEffect(password.text) { error = null }
    val verificationEmail = app.verificationEmail
    LaunchedEffect(verificationEmail) {
        if (verificationEmail != null) {
            registrationRequested = false
            email = verificationEmail
            attempted = false
            password.clearText()
            showPassword = false
            error = null
        }
    }

    fun submit() {
        if (busy) return
        attempted = true
        if (incomplete) return
        focus.clearFocus()
        error = null
        showPassword = false
        busy = true
        app.action {
            try {
                app.signIn(email, password.text.toString(), if (register) name else null)
                password.clearText()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (app.user != null) throw e
                error =
                    if (e is java.io.IOException && e !is ApiException)
                        "Can’t reach Doop. Check your connection and try again."
                    else e.message ?: "Couldn’t sign in. Try again."
            } finally {
                busy = false
            }
        }
    }

    BoxWithConstraints(
        Modifier.fillMaxSize().safeDrawingPadding(),
        contentAlignment = Alignment.TopCenter,
    ) {
        val inset = if (maxWidth < 360.dp) 20.dp else 26.dp
        val compact = maxHeight < 715.dp
        val scale = LocalDensity.current.fontScale
        val titleSize =
            when {
                register && maxWidth < 360.dp -> 34
                register || maxWidth < 360.dp || scale > 1.2f -> 38
                else -> 42
            }
        Column(
            Modifier.widthIn(max = 472.dp)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = inset)
                .padding(top = if (compact) 8.dp else 16.dp, bottom = 20.dp)
        ) {
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Wordmark()
                ToolHint("Server settings") {
                    FilledTonalIconButton(
                        onClick = {
                            focus.clearFocus()
                            app.settings = true
                        },
                        enabled = !busy,
                        modifier = Modifier.size(48.dp),
                        shapes = IconButtonDefaults.shapes(),
                        colors =
                            IconButtonDefaults.filledTonalIconButtonColors(
                                containerColor = colors.surfaceVariant,
                                contentColor = colors.onSurface,
                            ),
                    ) {
                        Icon(DoopIcons.Settings, "Server settings", Modifier.size(22.dp))
                    }
                }
            }
            Spacer(Modifier.height(if (compact) 20.dp else 34.dp))
            val motion = MaterialTheme.motionScheme
            val mode =
                animateFloatAsState(
                    if (register) 1f else 0f,
                    motion.defaultEffectsSpec(),
                    label = "Account form",
                )
            Text(
                if (register) "Make room for\nyour next idea." else "Your ideas.\nAnywhere.",
                Modifier.semantics { heading() }
                    .graphicsLayer {
                        val remaining = if (register) 1f - mode.value else mode.value
                        alpha = 1f - .8f * remaining
                        translationY = (if (register) 8.dp else -8.dp).toPx() * remaining
                    },
                fontFamily = Inter,
                fontWeight = FontWeight.Medium,
                fontSize = titleSize.sp,
                letterSpacing = (-1.25).sp,
                lineHeight = (titleSize + 4).sp,
            )
            Spacer(Modifier.height(12.dp))
            Text(
                "A shared design space for you, your team, and your agents.",
                style = MaterialTheme.typography.bodyLarge,
                fontSize = 17.sp,
                lineHeight = 24.sp,
                color = colors.onSurfaceVariant,
            )
            Spacer(Modifier.height(if (compact) 24.dp else 32.dp))
            if (verificationEmail != null || app.localSignOut) {
                Surface(shape = MaterialTheme.shapes.medium, color = colors.surfaceVariant) {
                    Row(
                        Modifier.padding(start = 14.dp, top = 6.dp, bottom = 6.dp, end = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            if (verificationEmail != null)
                                "Check your email to verify your account, then sign in."
                            else "Signed out on this device. The server couldn’t confirm sign-out.",
                            Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        Tool("Dismiss", DoopIcons.Close) {
                            app.dismissVerification()
                            app.localSignOut = false
                        }
                    }
                }
                Spacer(Modifier.height(16.dp))
            }
            AnimatedVisibility(
                visible = providers.isNotEmpty(),
                enter =
                    expandVertically(
                        MotionScheme.standard().fastSpatialSpec(),
                        expandFrom = Alignment.Top,
                    ) + fadeIn(motion.defaultEffectsSpec()),
                exit = ExitTransition.None,
            ) {
                Column {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        for ((id, label) in providers) {
                            ProviderButton(id, label, register, !busy) {
                                focus.clearFocus()
                                if (!openBrowser(context, app.providerUrl(id).toString()))
                                    app.error = "Enable a browser to sign in with $label."
                            }
                        }
                    }
                    Row(
                        Modifier.padding(top = 18.dp, bottom = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        HorizontalDivider(Modifier.weight(1f))
                        Text(
                            "or",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.onSurfaceVariant,
                        )
                        HorizontalDivider(Modifier.weight(1f))
                    }
                }
            }
            AnimatedVisibility(
                register,
                enter =
                    fadeIn(motion.defaultEffectsSpec()) +
                        expandVertically(
                            MotionScheme.standard().fastSpatialSpec(),
                            expandFrom = Alignment.Top,
                        ),
                exit =
                    fadeOut(motion.fastEffectsSpec()) +
                        shrinkVertically(
                            MotionScheme.standard().fastSpatialSpec(),
                            shrinkTowards = Alignment.Top,
                        ),
            ) {
                DoopField(
                    name,
                    {
                        name = it
                        error = null
                    },
                    "Name",
                    Modifier.padding(bottom = 6.dp).semantics {
                        contentType = ContentType.PersonFullName
                    },
                    keyboardOptions =
                        KeyboardOptions(
                            imeAction = ImeAction.Next,
                            capitalization = KeyboardCapitalization.Words,
                        ),
                    invalid = attempted && name.isBlank(),
                    enabled = register && !busy,
                )
            }
            DoopField(
                email,
                {
                    if (email != it) app.dismissVerification()
                    email = it
                    error = null
                },
                "Email",
                Modifier.semantics {
                    contentType = ContentType.EmailAddress + ContentType.Username
                },
                keyboardOptions =
                    KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
                invalid = attempted && email.isBlank(),
                enabled = !busy,
            )
            Spacer(Modifier.height(6.dp))
            PasswordField(
                password,
                Modifier.semantics {
                    contentType = if (register) ContentType.NewPassword else ContentType.Password
                },
                visible = showPassword,
                submit = ::submit,
                invalid = attempted && password.text.isBlank(),
                enabled = !busy,
                trailing = {
                    Tool(
                        if (showPassword) "Hide password" else "Show password",
                        if (showPassword) DoopIcons.EyeOff else DoopIcons.Eye,
                        enabled = !busy,
                        animateIcon = true,
                    ) {
                        showPassword = !showPassword
                    }
                },
            )
            val message = if (attempted && incomplete) "Fill in the highlighted fields." else error
            if (message != null)
                Text(
                    message,
                    Modifier.padding(top = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.error,
                )
            Button(
                onClick = ::submit,
                enabled = !busy,
                modifier = Modifier.fillMaxWidth().padding(top = 20.dp).heightIn(min = 54.dp),
                shapes = ButtonDefaults.shapes(),
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        Modifier.size(18.dp),
                        color = LocalContentColor.current,
                        strokeWidth = 2.dp,
                    )
                    Spacer(Modifier.width(10.dp))
                }
                Text(
                    if (register) "Create account" else "Sign in",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            if (registrationAllowed) TextButton(
                onClick = {
                    focus.clearFocus()
                    app.dismissVerification()
                    registrationRequested = !register
                    attempted = false
                    showPassword = false
                    error = null
                },
                enabled = !busy,
                modifier = Modifier.align(Alignment.CenterHorizontally).padding(top = 8.dp),
            ) {
                if (scale <= 1.2f)
                    Text(
                        if (register) "Already a member? " else "New to Doop? ",
                        color = colors.onSurfaceVariant,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                Text(
                    if (register) "Sign in instead" else "Create an account",
                    color = colors.onSurface,
                )
            }
            if (register) {
                Spacer(Modifier.height(12.dp))
                ActionGroup { LegalLinks(app) }
            }
            if (app.client.server.origin != "https://doop.design") {
                Text(
                    app.client.server.origin,
                    Modifier.align(Alignment.CenterHorizontally).padding(top = 6.dp),
                    textAlign = TextAlign.Center,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun ProviderButton(
    id: String,
    label: String,
    register: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        shapes =
            ButtonDefaults.shapes(
                shape = MaterialTheme.shapes.medium,
                pressedShape = MaterialTheme.shapes.small,
            ),
        border = BorderStroke(1.dp, colors.outlineVariant),
        colors =
            ButtonDefaults.outlinedButtonColors(
                containerColor = colors.surface,
                contentColor = colors.onSurface,
            ),
        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
    ) {
        when (id) {
            "google" -> Image(painterResource(R.drawable.google_mark), null, Modifier.size(19.dp))
            "microsoft" ->
                Image(painterResource(R.drawable.microsoft_mark), null, Modifier.size(18.dp))
            "github" -> Icon(painterResource(R.drawable.github_mark), null, Modifier.size(19.dp))
            "apple" -> Icon(painterResource(R.drawable.apple_mark), null, Modifier.size(19.dp))
            else -> Icon(DoopIcons.Key, null, Modifier.size(19.dp))
        }
        Spacer(Modifier.width(12.dp))
        Text(
            if (register) "Sign up with $label" else "Sign in with $label",
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
        )
    }
}
