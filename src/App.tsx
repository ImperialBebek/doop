import { startLocalAgent } from './lib/localAgent'
import { useEffect, useRef, useState } from 'react'
import { Home } from './pages/Home'
import { Community } from './pages/Community'
import { Settings } from './pages/Settings'
import { CanvasPage } from './pages/CanvasPage'
import { PrototypePage } from './pages/PrototypePage'
import { AuthPage } from './pages/AuthPage'
import { DesktopHandoff } from './pages/DesktopHandoff'
import { EditorConnect } from './pages/EditorConnect'
import { EDITOR_CONNECT_PATH } from '../shared/editorConnect'
import { CliConnect } from './pages/CliConnect'
import { CliDevice } from './pages/CliDevice'
import { CLI_CONNECT_PATH, CLI_DEVICE_PATH } from '../shared/cliConnect'
import { DesktopSignIn } from './pages/DesktopSignIn'
import { DesktopConnect } from './pages/DesktopConnect'
import { DESKTOP_CONNECT_PATH } from '../shared/desktopConnect'
import { DesktopCodexSetup } from './pages/DesktopCodexSetup'
import { CODEX_SETUP_PATH } from './lib/codexConnection'
import { DesktopVibeSetup } from './pages/DesktopVibeSetup'
import { VIBE_SETUP_PATH } from './lib/vibeConnection'
import { OAuthConsent } from './pages/OAuthConsent'
import { DESKTOP_HANDOFF_PATH, DESKTOP_SIGNIN_PATH } from './lib/desktopAuth'
import { Admin } from './pages/Admin'
import { Automations } from './pages/Automations'
import { AutomationEditor } from './pages/AutomationEditor'
import { Integrations } from './pages/Integrations'
import { Workspace } from './pages/Workspace'
import { UpgradeHost } from './components/UpgradeHost'
import { FeedbackHost } from './components/FeedbackModal'
import { authClient } from './lib/auth'
import { useStore } from './lib/store'
import { setName } from './lib/identity'
import { posthog, setSupportWidgetVisible, syncReplayForUser, suspendAnalyticsWhileImpersonating } from './lib/posthog'
import { useMe } from './lib/me'
import { useQueriesOf } from './lib/queries'
import { adminApi } from './lib/api'
import { Button } from './components/ui/button'
import { AuthScreen } from './components/ui/screen'
import { DesktopTabs, ShellDragBar } from './components/DesktopTabs'
import { WindowControls } from './components/WindowControls'
import { useWindowFrame } from './lib/windowFrame'
import { cn } from './lib/utils'
import { setTabsUser } from './lib/desktop'
import { isDesktopShell } from './lib/shell'
import { SIGNUP_PARAM, parseSignupMethod } from '../shared/firstCanvas'
import { useT } from './lib/i18n'

/* Remove the signup marker so reloads cannot count the same signup twice. */
function reportProviderSignup() {
  const url = new URL(location.href)
  const method = parseSignupMethod(url.searchParams.get(SIGNUP_PARAM))
  if (!url.searchParams.has(SIGNUP_PARAM)) return
  url.searchParams.delete(SIGNUP_PARAM)
  history.replaceState(history.state, '', url)
  if (method) posthog.capture('account_signed_up', { method })
}

export function App() {
  const [route, setRoute] = useState(location.pathname + location.search)
  const path = route.split('?')[0]!
  const { data: session, isPending } = authClient.useSession()
  // Better Auth marks signed-out refetches pending too. Only the first
  // lookup needs a loading screen; later checks must preserve the open form.
  const [sessionChecked, setSessionChecked] = useState(!isPending)
  if (!sessionChecked && !isPending) setSessionChecked(true)
  const [guestAuth, setGuestAuth] = useState<'signin' | 'signup' | null>(null)
  const signInRequired = useStore((s) => s.signInRequired)
  const userId = session?.user.id
  const me = useMe(userId)
  useQueriesOf(userId)
  const identifiedUserId = useRef<string | null>(null)

  useEffect(() => {
    const onPop = () => setRoute(location.pathname + location.search)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  /* Keep the admin route out of an impersonated session, including on Back. */
  const canvasId = path.match(/^\/c\/([^/]+)/)?.[1]
  const prototypeOf = path.match(/^\/c\/([^/]+)\/proto\/?$/)?.[1]
  useEffect(() => setSupportWidgetVisible(!canvasId), [canvasId])

  const returningToAdmin = !!me?.impersonating && path.startsWith('/admin')
  useEffect(() => {
    if (!returningToAdmin) return
    adminApi
      .stopImpersonating()
      .then(() => location.assign('/admin'))
      .catch(() => location.assign('/'))
  }, [returningToAdmin])

  useEffect(() => {
    const user = session?.user
    if (!user) {
      if (identifiedUserId.current) {
        posthog.reset()
        identifiedUserId.current = null
      }
      return
    }
    /* Wait for /api/me before identifying anyone. Impersonation swaps the
       session cookie, so `user` here is the person being VIEWED — identifying
       them would write an admin's support session into that customer's
       profile and replay timeline. Only /api/me can tell the two apart. */
    if (!me) return
    if (me.impersonating) {
      suspendAnalyticsWhileImpersonating()
      identifiedUserId.current = null
      return
    }

    if (identifiedUserId.current === user.id) return
    if (identifiedUserId.current) posthog.reset()
    posthog.identify(user.id, { email: user.email, name: user.name })
    syncReplayForUser(user.email)
    identifiedUserId.current = user.id
    reportProviderSignup()
  }, [session?.user, me])

  useEffect(() => {
    if (session?.user?.name) setName(session.user.name)
  }, [session?.user?.name])

  /* Restore desktop tabs per account so switching users cannot expose the previous user's canvases. */
  useEffect(() => {
    if (!isPending) setTabsUser(session?.user?.id ?? null)
  }, [isPending, session?.user?.id])

  const localAgentUser = !isPending && me && !me.impersonating ? session?.user.id : undefined
  useEffect(() => {
    if (localAgentUser) return startLocalAgent(localAgentUser)
  }, [localAgentUser])

  if (isPending && !sessionChecked)
    return (
      <>
        <ShellDragBar />
        <AuthScreen />
      </>
    )
  if (path === DESKTOP_SIGNIN_PATH)
    return (
      <>
        <ShellDragBar />
        <DesktopSignIn signedIn={!!session} />
      </>
    )

  if (path === DESKTOP_CONNECT_PATH)
    return (
      <>
        <ShellDragBar />
        <DesktopConnect />
      </>
    )

  /* Shared links can open a read-only guest canvas before sign-in. */
  if (!session && canvasId && !signInRequired && !guestAuth)
    return (
      <ShellDragBar>
        {prototypeOf ? (
          <PrototypePage canvasId={prototypeOf} key={prototypeOf} guest />
        ) : (
          <CanvasPage
            canvasId={canvasId}
            key={canvasId}
            guest
            onSignUp={() => setGuestAuth('signup')}
            onSignIn={() => setGuestAuth('signin')}
          />
        )}
      </ShellDragBar>
    )

  /* Preserve the URL through sign-in so shared links and interrupted authorization flows can resume. */
  if (!session)
    return (
      <>
        <ShellDragBar />
        <AuthPage initialMode={guestAuth ?? undefined} />
      </>
    )

  /* Wait for the impersonation check before rendering admin content, even briefly. */
  if (path.startsWith('/admin') && (!me || returningToAdmin)) return <div className="auth-page" />

  const screen = prototypeOf ? (
    <PrototypePage canvasId={prototypeOf} key={prototypeOf} />
  ) : canvasId ? (
    <CanvasPage canvasId={canvasId} key={canvasId} userId={session.user.id} />
  ) : path === CODEX_SETUP_PATH ? (
    <DesktopCodexSetup key={route} />
  ) : path === VIBE_SETUP_PATH ? (
    <DesktopVibeSetup key={route} />
  ) : path === DESKTOP_HANDOFF_PATH ? (
    <DesktopHandoff />
  ) : path === EDITOR_CONNECT_PATH ? (
    <EditorConnect email={session.user.email} />
  ) : path === CLI_CONNECT_PATH ? (
    <CliConnect email={session.user.email} />
  ) : path === CLI_DEVICE_PATH ? (
    <CliDevice email={session.user.email} />
  ) : path === '/oauth/consent' ? (
    <OAuthConsent email={session.user.email} />
  ) : path.startsWith('/admin') ? (
    <Admin />
  ) : path.startsWith('/settings') ? (
    <Settings />
  ) : path.startsWith('/community') ? (
    <Community />
  ) : path.startsWith('/integrations') ? (
    <Integrations />
  ) : path.match(/^\/w\/([^/]+)/) ? (
    <Workspace workspaceId={path.match(/^\/w\/([^/]+)/)![1]!} key={path} />
  ) : path.match(/^\/automations\/([^/]+)/) ? (
    <AutomationEditor automationId={path.match(/^\/automations\/([^/]+)/)![1]!} key={path} />
  ) : path.startsWith('/automations') ? (
    <Automations />
  ) : (
    <Home />
  )
  const page = (
    <>
      {screen}
      <UpgradeHost />
      <FeedbackHost />
    </>
  )

  /* Every impersonated view must keep the exit control visible. */
  return me?.impersonating ? (
    <>
      <ImpersonationBanner name={session.user.name} />
      {/* --app-inset is the contract with fixed-position screens: the canvas
          workspace is `fixed inset-0` and ignores this padding, so it offsets
          itself by the same variable instead of hardcoding the banner height */}
      <div className="h-dvh overflow-auto pt-14 [--app-inset:56px] sm:pt-10 sm:[--app-inset:40px]">{page}</div>
    </>
  ) : isDesktopShell() ? (
    <>
      <DesktopTabs path={path} />
      <div className="h-dvh overflow-auto pt-10 [--app-inset:40px]">{page}</div>
    </>
  ) : (
    page
  )
}

function ImpersonationBanner({ name }: { name: string }) {
  const t = useT()
  const [leaving, setLeaving] = useState(false)
  const customFrame = useWindowFrame((s) => s.custom)
  /* The banner replaces the window's drag region while visible. */
  return (
    <div
      data-tauri-drag-region
      className={cn(
        'fixed inset-x-0 top-0 z-900 flex min-h-14 items-center justify-between gap-2 border-b border-accent-ink px-2.5 py-[7px] text-[11.5px] leading-tight text-accent-ink backdrop-blur-[6px] [background:repeating-linear-gradient(-45deg,rgba(208,52,31,0.16)_0_10px,rgba(208,52,31,0.08)_10px_20px)] sm:h-10 sm:min-h-0 sm:justify-center sm:gap-4 sm:text-[13px]',
        customFrame && 'sm:px-36.5',
      )}
    >
      <span className="min-w-0 truncate">
        {t('auth.viewingAsBefore')} <strong>{name}</strong> {t('auth.viewingAsAfter')}
      </span>
      <Button
        variant="ghost"
        size="sm"
        className="shrink-0"
        disabled={leaving}
        onClick={() => {
          setLeaving(true)
          /* Reload after the cookie changes to discard the impersonated account's state. */
          adminApi
            .stopImpersonating()
            .then(() => location.assign('/admin'))
            .catch(() => location.assign('/'))
        }}
      >
        {leaving ? t('auth.leaving') : t('auth.stopViewing')}
      </Button>
      <WindowControls className="absolute inset-y-0 right-0" />
    </div>
  )
}
