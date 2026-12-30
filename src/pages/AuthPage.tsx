import { Fragment, useEffect, useState } from 'react'
import { authClient } from '../lib/auth'
import { authErrorCode, authErrorMessage } from '../lib/authError'
import { BrandMark } from '../components/ui/brand-mark'
import { setName } from '../lib/identity'
import { beginBrowserSignIn, supportsBrowserSignIn } from '../lib/desktop'
import type { DesktopSignInProvider, ProviderRedirects } from '../lib/desktopAuth'
import { safeRelativeTarget } from '../lib/safeTarget'
import { CODEX_SETUP_PATH } from '../lib/codexConnection'
import { VIBE_SETUP_PATH } from '../lib/vibeConnection'
import { EDITOR_CONNECT_PATH } from '../../shared/editorConnect'
import { CLI_CONNECT_PATH, CLI_DEVICE_PATH } from '../../shared/cliConnect'
import { signupLanding } from '../../shared/firstCanvas'
import { isDesktopShell } from '../lib/shell'
import { posthog } from '../lib/posthog'
import { AuthCard, AuthCardText, AuthScreen } from '../components/ui/screen'
import { ServerSettings } from '../components/ServerSettings'
import { Button } from '../components/ui/button'
import { ArrowRightIcon } from '../components/ui/icons'
import { Input } from '../components/ui/input'
import { Field } from '../components/ui/field'
import { Callout } from '../components/ui/callout'
import { useT, type PlainMessageKey, type Translate } from '../lib/i18n'
import { emailChangeAwaitsSignIn, landingMessage, readEmailChangeLanding } from '../lib/emailChange'
import type { RouteAnswer } from '../../shared/api'
import { call } from '../lib/api'
import { authorizeResumePath, SIGN_IN_PATH, withoutSignInError } from '../../shared/signInPath'

const NETWORK_ERROR = 'auth.networkError' satisfies PlainMessageKey

async function accountExists(email: string): Promise<boolean> {
  try {
    return (await call('POST /api/account-exists', { body: { email } })).exists
  } catch {
    return true // unknown — fall back to the generic error
  }
}

function interruptedTarget(): string | null {
  if (
    location.pathname === '/oauth/consent' ||
    location.pathname === CODEX_SETUP_PATH ||
    location.pathname === VIBE_SETUP_PATH ||
    location.pathname === EDITOR_CONNECT_PATH ||
    location.pathname === CLI_CONNECT_PATH ||
    location.pathname === CLI_DEVICE_PATH
  )
    return location.pathname + location.search
  const params = new URLSearchParams(location.search)
  const target = safeRelativeTarget(params.get('redirect_to') || params.get('redirect_uri'))
  if (target) return target
  if (params.has('client_id') && params.has('response_type')) return authorizeResumePath(location.search)
  return null
}

/* Email verification must resume the same destination as immediate sign-in. */
function verifiedLanding(): string {
  return interruptedTarget() ?? signupLanding(location.pathname, location.search)
}

function resumeOAuthFlow(): boolean {
  const target = interruptedTarget()
  if (target) location.href = target
  return target !== null
}

type AuthMode = 'signin' | 'signup' | 'forgot' | 'reset'

const TITLES: Record<AuthMode, PlainMessageKey> = {
  signin: 'auth.titleSignin',
  signup: 'auth.titleSignup',
  forgot: 'auth.titleForgot',
  reset: 'auth.titleReset',
}

interface ProviderStart extends ProviderRedirects {
  errorCallbackURL: string
}

function MicrosoftMark() {
  return <BrandMark brand="microsoft" size={18} className="shrink-0" />
}

function GithubMark() {
  return <BrandMark brand="github" size={18} className="shrink-0" />
}

function AppleMark() {
  return <BrandMark brand="apple" size={18} className="shrink-0" />
}

function GoogleMark() {
  return <BrandMark brand="google" size={18} className="shrink-0" />
}

const SSO_ERROR_MESSAGES: Record<string, PlainMessageKey> = {
  account_not_linked: 'auth.ssoAccountNotLinked',
  "email_doesn't_match": 'auth.ssoEmailMismatch',
  email_is_missing: 'auth.ssoEmailMissing',
  email_not_found: 'auth.ssoEmailMissing',
  desktop_handoff: 'auth.ssoDesktopHandoff',
}

/* Provider failures after the browser leaves return in the callback URL. */

type SsoError = { text: string } | { key: PlainMessageKey }

function ssoErrorFromUrl(): SsoError | null {
  const params = new URLSearchParams(location.search)
  const code = params.get('error')
  /* Leave email-change errors for Settings after sign-in. */
  if (!code || readEmailChangeLanding(location.search)) return null
  const description = params.get('error_description')
  if (description) return { text: description }
  return { key: (Object.hasOwn(SSO_ERROR_MESSAGES, code) && SSO_ERROR_MESSAGES[code]) || 'auth.ssoFailed' }
}

/* Send the resume target before leaving for the provider. The form will unmount during the redirect. */
function ssoRedirects(provider: DesktopSignInProvider): ProviderRedirects {
  const target = interruptedTarget()
  if (target) return { callbackURL: target, newUserCallbackURL: target }
  return {
    callbackURL: location.pathname + location.search,
    newUserCallbackURL: signupLanding(location.pathname, location.search, provider),
  }
}

type OidcClientConfig = RouteAnswer<'GET /api/oidc-config'>

const UNCONFIGURED: OidcClientConfig = {
  enabled: false,
  google: false,
  microsoft: false,
  github: false,
  apple: false,
  appleNative: false,
  emailPasswordSignup: true,
  ssoAutoRedirect: false,
}

/* Self-hosted installations share a build but configure their providers at runtime. */
function useOidcConfig(): OidcClientConfig {
  const [config, setConfig] = useState<OidcClientConfig>(UNCONFIGURED)
  useEffect(() => {
    call('GET /api/oidc-config')
      .then((config) => setConfig({ ...UNCONFIGURED, ...config }))
      .catch(() => {}) // SSO button just doesn't appear — email/password still works
  }, [])
  return config
}

/* Capture errors before clearing the URL so a late policy response cannot start a redirect loop. */
function cardWantedByUrl(): boolean {
  return (
    ssoErrorFromUrl() !== null ||
    new URLSearchParams(location.search).has('manual') ||
    /* A pending email change needs the sign-in form. */
    readEmailChangeLanding(location.search) !== null ||
    emailChangeAwaitsSignIn(location.search)
  )
}

function shouldAutoRedirect(config: OidcClientConfig, cardWanted: boolean): boolean {
  return config.ssoAutoRedirect && config.enabled && !cardWanted && !isDesktopShell()
}

/* Keep the notice across remounts while the system browser handles sign-in. */
let browserSignInNotice: string | null = null

function emailChangeLine(t: Translate): { text: string; failed: boolean } | null {
  const landing = readEmailChangeLanding(location.search)
  if (landing) {
    const { key, failed } = landingMessage(landing)
    return { text: t(key), failed }
  }
  if (emailChangeAwaitsSignIn(location.search)) return { text: t('account.emailChangeSignIn'), failed: false }
  return null
}

export function AuthPage({
  initialMode,
  inSheet = false,
}: { initialMode?: 'signin' | 'signup'; inSheet?: boolean } = {}) {
  const Screen = inSheet ? Fragment : AuthScreen
  const t = useT()
  const oidc = useOidcConfig()
  const resetToken = location.pathname === '/auth/reset' ? new URLSearchParams(location.search).get('token') : null
  const [mode, setMode] = useState<AuthMode>(resetToken ? 'reset' : (initialMode ?? 'signin'))
  const [name, setNameField] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [emailChange] = useState(() => emailChangeLine(t))
  const [error, setError] = useState<string | null>(() => {
    if (emailChange?.failed) return emailChange.text
    const sso = ssoErrorFromUrl()
    if (!sso) return null
    return 'key' in sso ? t(sso.key) : sso.text
  })
  const [notice, setNotice] = useState<string | null>(
    () => browserSignInNotice ?? (emailChange && !emailChange.failed ? emailChange.text : null),
  )
  const [unverified, setUnverified] = useState(false)
  const [suggestMode, setSuggestMode] = useState<'signin' | 'signup' | null>(null)
  const [busy, setBusy] = useState(false)

  function switchMode(next: AuthMode) {
    setMode(next)
    setError(null)
    setNotice(null)
    setSuggestMode(null)
    setUnverified(false)
  }

  useEffect(() => {
    if (ssoErrorFromUrl()) history.replaceState(null, '', location.pathname + withoutSignInError(location.search))
  }, [])

  const [cardWanted] = useState(cardWantedByUrl)
  const autoRedirect = shouldAutoRedirect(oidc, cardWanted) && mode === 'signin'
  const [redirecting, setRedirecting] = useState(false)
  useEffect(() => {
    if (!autoRedirect || redirecting) return
    // oxlint-disable-next-line react/set-state-in-effect -- marks the round trip to the provider, an external system, as started
    setRedirecting(true)
    void ssoSignIn()
    // oxlint-disable-next-line react/exhaustive-deps -- the start is a one-off per page load, not a reaction to ssoSignIn changing
  }, [autoRedirect, redirecting])

  /* Only failures to start the redirect can be handled here. */
  async function providerSignIn(
    provider: DesktopSignInProvider,
    start: (opts: ProviderStart) => Promise<{ error?: { message?: string } | null }>,
  ) {
    setError(null)
    setNotice(null)
    setBusy(true)
    const startFailed = t('auth.startFailed')
    try {
      if (isDesktopShell() && supportsBrowserSignIn()) {
        /* The desktop app uses the system browser because providers can reject embedded sign-in. */
        if (!(await beginBrowserSignIn(provider, ssoRedirects(provider)))) {
          setError(startFailed)
          return
        }
        browserSignInNotice = t('auth.browserSignInNotice')
        setNotice(browserSignInNotice)
        return
      }
      const res = await start({
        ...ssoRedirects(provider),
        errorCallbackURL: SIGN_IN_PATH + withoutSignInError(location.search),
      })
      if (res.error) setError(authErrorMessage(res.error, startFailed, t('auth.unreachable')))
    } catch {
      setError(t(NETWORK_ERROR))
    } finally {
      setBusy(false)
    }
  }

  function ssoSignIn() {
    return socialSignIn('oidc')
  }

  function socialSignIn(provider: DesktopSignInProvider) {
    return providerSignIn(provider, (opts) => authClient.signIn.social({ provider, ...opts }))
  }

  async function resendVerification() {
    setBusy(true)
    try {
      await authClient.sendVerificationEmail({ email, callbackURL: verifiedLanding() })
      setError(null)
      setUnverified(false)
      setNotice(t('auth.verificationSent'))
    } catch {
      setError(t(NETWORK_ERROR))
    } finally {
      setBusy(false)
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setNotice(null)
    setSuggestMode(null)
    setUnverified(false)
    setBusy(true)
    try {
      if (mode === 'forgot') {
        await authClient.requestPasswordReset({ email, redirectTo: '/auth/reset' })
        /* same response either way — this must not confirm account existence */
        setNotice(t('auth.resetLinkSent'))
        return
      }
      if (mode === 'reset') {
        const res = await authClient.resetPassword({ newPassword: password, token: resetToken ?? '' })
        if (res.error) {
          /* a platform error must not be reported as an expired link */
          setError(authErrorMessage(res.error, t('auth.resetLinkInvalid'), t('auth.unreachable')))
        } else {
          history.replaceState(null, '', SIGN_IN_PATH)
          switchMode('signin')
          setNotice(t('auth.passwordUpdated'))
        }
        return
      }
      const res =
        mode === 'signup'
          ? await authClient.signUp.email({
              name: name.trim() || email.split('@')[0] || email,
              email,
              password,
              callbackURL: verifiedLanding(),
            })
          : await authClient.signIn.email({ email, password })
      if (res.error) {
        /* Platform errors may lack a string code. */
        const code = authErrorCode(res.error)
        if (mode === 'signin' && code === 'EMAIL_NOT_VERIFIED') {
          setError(t('auth.emailNotVerified'))
          setUnverified(true)
        } else if (mode === 'signin' && !(await accountExists(email))) {
          setError(t('auth.noAccountFound'))
          if (oidc.emailPasswordSignup) setSuggestMode('signup')
          posthog.capture('login_no_account_found')
        } else if (mode === 'signup' && code.startsWith('USER_ALREADY_EXISTS')) {
          setError(t('auth.accountExists'))
          setSuggestMode('signin')
        } else if (mode === 'signup' && code === 'SIGNUP_DISABLED') {
          setError(t('auth.signupDisabled'))
          setSuggestMode('signin')
        } else {
          setError(authErrorMessage(res.error, t('auth.somethingWentWrong'), t('auth.unreachable')))
        }
      } else if (res.data?.user) {
        if (mode === 'signup' && !res.data.token) {
          posthog.capture('account_signed_up', { method: 'email' })
          setNotice(t('auth.verifyEmailSent', { email }))
          return
        }
        if (mode === 'signup') posthog.capture('account_signed_up', { method: 'email' })
        else posthog.capture('account_signed_in')
        setName(res.data.user.name) // keep cursor/feed identity in sync with the account
        if (!resumeOAuthFlow() && mode === 'signup') location.href = verifiedLanding()
      }
    } catch {
      setError(t(NETWORK_ERROR))
    } finally {
      setBusy(false)
    }
  }

  if (autoRedirect && !error) {
    return (
      <Screen>
        <AuthCard
          inSheet={inSheet}
          title={t('auth.redirectingTo', { provider: oidc.displayName ?? '' })}
          align="center"
        >
          <AuthCardText>{t('auth.taglineSignin')}</AuthCardText>
          <Button
            variant="link"
            size="sm"
            className="p-1.5 text-body font-normal text-ink-faint hover:text-ink"
            onClick={() => {
              /* Keep the interrupted sign-in destination when switching to the form. */
              const params = new URLSearchParams(location.search)
              params.set('manual', '1')
              location.assign(`${location.pathname}?${params}`)
            }}
          >
            {t('auth.signInAnotherWay')}
          </Button>
        </AuthCard>
      </Screen>
    )
  }

  return (
    <Screen>
      {!inSheet && <ServerSettings />}
      <AuthCard inSheet={inSheet} as="form" title={t(TITLES[mode])} onSubmit={submit}>
        {(!inSheet || mode === 'forgot' || mode === 'reset') && (
          <AuthCardText className="mb-2">
            {mode === 'forgot' ? (
              t('auth.forgotBlurb')
            ) : mode === 'reset' ? (
              t('auth.resetBlurb')
            ) : (
              <>
                {t('auth.taglineBefore')} <em className="not-italic text-brand">{t('auth.taglineEmphasis')}</em>
                {t('auth.taglineAfter')} {mode === 'signin' ? t('auth.taglineSignin') : t('auth.taglineSignup')}
              </>
            )}
          </AuthCardText>
        )}
        {(oidc.enabled || oidc.google || oidc.microsoft || oidc.github || oidc.apple) &&
          (mode === 'signin' || mode === 'signup') && (
            <>
              {oidc.google && (
                <Button
                  variant="default"
                  size="lg"
                  block
                  className="border-line"
                  type="button"
                  onClick={() => socialSignIn('google')}
                  disabled={busy}
                >
                  <GoogleMark />
                  {t(mode === 'signup' ? 'auth.signUpWith' : 'auth.signInWith', { provider: 'Google' })}
                </Button>
              )}
              {oidc.microsoft && (
                <Button
                  variant="default"
                  size="lg"
                  block
                  className="border-line"
                  type="button"
                  onClick={() => socialSignIn('microsoft')}
                  disabled={busy}
                >
                  <MicrosoftMark />
                  {t(mode === 'signup' ? 'auth.signUpWith' : 'auth.signInWith', { provider: 'Microsoft' })}
                </Button>
              )}
              {oidc.github && (
                <Button
                  variant="default"
                  size="lg"
                  block
                  className="border-line"
                  type="button"
                  onClick={() => socialSignIn('github')}
                  disabled={busy}
                >
                  <GithubMark />
                  {t(mode === 'signup' ? 'auth.signUpWith' : 'auth.signInWith', { provider: 'GitHub' })}
                </Button>
              )}
              {oidc.apple && (
                <Button
                  variant="default"
                  size="lg"
                  block
                  className="border-line"
                  type="button"
                  onClick={() => socialSignIn('apple')}
                  disabled={busy}
                >
                  <AppleMark />
                  {t(mode === 'signup' ? 'auth.signUpWith' : 'auth.signInWith', { provider: 'Apple' })}
                </Button>
              )}
              {oidc.enabled && (
                <Button
                  variant="default"
                  size="lg"
                  block
                  className="border-line"
                  type="button"
                  onClick={ssoSignIn}
                  disabled={busy}
                >
                  {t(mode === 'signup' ? 'auth.signUpWith' : 'auth.signInWith', { provider: oidc.displayName ?? '' })}
                </Button>
              )}
              <div className="flex items-center gap-3 text-caption uppercase tracking-wide text-ink-faint">
                <span className="h-px flex-1 bg-line" />
                {t('auth.or')}
                <span className="h-px flex-1 bg-line" />
              </div>
            </>
          )}
        {mode === 'signup' && (
          <Field label={t('auth.nameLabel')} labelVariant="form">
            <Input
              variant="well"
              value={name}
              onChange={(e) => setNameField(e.target.value)}
              placeholder="Kevin"
              autoComplete="name"
            />
          </Field>
        )}
        {mode !== 'reset' && (
          <Field label={t('auth.emailLabel')} labelVariant="form">
            <Input
              variant="well"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t('auth.emailPlaceholder')}
              autoComplete="email"
            />
          </Field>
        )}
        {mode !== 'forgot' && (
          <Field label={t(mode === 'reset' ? 'auth.newPasswordLabel' : 'auth.passwordLabel')} labelVariant="form">
            <Input
              variant="well"
              type="password"
              required
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'signin' ? '••••••••' : t('auth.passwordPlaceholder')}
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
            />
          </Field>
        )}
        {mode === 'signin' && (
          <Button
            variant="link"
            size="inline"
            className="-mt-1.5 self-end font-normal text-ink-faint hover:text-ink"
            onClick={() => switchMode('forgot')}
          >
            {t('auth.forgotPassword')}
          </Button>
        )}
        {notice && <Callout>{notice}</Callout>}
        {error && (
          <Callout tone="error">
            {error}
            {suggestMode && (
              <Button
                variant="link"
                size="inline"
                className="mt-1.5 flex text-accent-ink underline"
                onClick={() => switchMode(suggestMode)}
              >
                {t(suggestMode === 'signup' ? 'auth.createAccountInstead' : 'auth.signInInstead')}
                <ArrowRightIcon size={12} />
              </Button>
            )}
            {unverified && (
              <Button
                variant="link"
                size="inline"
                className="mt-1.5 flex text-accent-ink underline"
                onClick={resendVerification}
                disabled={busy}
              >
                {t('auth.resendVerification')}
                <ArrowRightIcon size={12} />
              </Button>
            )}
          </Callout>
        )}
        <Button variant="primary" size="lg" block className="mt-2" type="submit" disabled={busy}>
          {busy
            ? '…'
            : mode === 'signin'
              ? t('auth.signIn')
              : mode === 'signup'
                ? t('auth.signUp')
                : mode === 'forgot'
                  ? t('auth.sendResetLink')
                  : t('auth.setNewPassword')}
        </Button>
        {(oidc.emailPasswordSignup || mode !== 'signin') && (
          <Button
            variant="link"
            size="sm"
            className="p-1.5 text-body font-normal text-ink-faint hover:text-ink"
            onClick={() => switchMode(mode === 'signin' ? 'signup' : 'signin')}
          >
            {t(mode === 'signin' ? 'auth.noAccountSignUp' : 'auth.haveAccountSignIn')}
          </Button>
        )}
      </AuthCard>
    </Screen>
  )
}
