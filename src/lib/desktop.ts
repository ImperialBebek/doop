import { isRecord } from '../../shared/isRecord'
import { create } from 'zustand'
import { navigate } from '../lib/navigate'
import { authClient } from './auth'
import {
  type DesktopSignInProvider,
  type ProviderRedirects,
  desktopSignInURL,
  forgetPendingSignIn,
  isPendingSignIn,
  newChallenge,
  parseDesktopAuthDeepLink,
  rememberPendingSignIn,
} from './desktopAuth'
import { isDesktopShell } from './shell'
import { initWindowFrame } from './windowFrame'
import { codexSetupTarget } from './codexConnection'
import { vibeSetupTarget } from './vibeConnection'
import { forgetPendingConnect, isPendingConnect, parseDesktopConnectLink } from './desktopConnect'
import { safeRelativeTarget } from './safeTarget'
import { NO_CANVAS, isViewCommand, runViewCommand, syncViewMenu } from './viewMenu'
import { initAppMenu } from './appMenu'
import { pressedKey } from './keys'
import { type Chord, matchesChord } from './actions/chords'
import { NEW_CANVAS_SHORTCUT } from './actions/registry'
import { api, ApiError, call } from './api'
import { posthog } from './posthog'

export type CanvasTab = { id: string; name: string }

type ShellWindow = Window & {
  /** the shell's own `open_external` command is there (desktop/src-tauri/src/external.rs) */
  __DOOP_OPEN_EXTERNAL__?: boolean
  __TAURI__?: {
    core?: { invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> }
    opener?: { openUrl?: (url: string) => Promise<void> }
    event?: { listen?: <T>(name: string, handler: (event: { payload: T }) => void) => Promise<() => void> }
    deepLink?: { getCurrent?: () => Promise<string[] | null> }
    window?: { getCurrentWindow?: () => { close: () => Promise<void> } }
  }
}

const shellWindow = window as ShellWindow

/* ---------- tab strip state ---------- */

/* Persist tabs per account to keep canvas names private on shared machines. */

let userId: string | null = null

function storageKey(id: string) {
  return `doop-open-tabs:${id}`
}

function load(id: string): CanvasTab[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey(id)) ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter(
          (t: unknown): t is CanvasTab => isRecord(t) && typeof t.id === 'string' && typeof t.name === 'string',
        )
      : []
  } catch {
    return []
  }
}

export const useTabs = create<{ tabs: CanvasTab[] }>(() => ({ tabs: [] }))

function setTabs(tabs: CanvasTab[]) {
  useTabs.setState({ tabs })
  if (!userId) return
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(tabs))
  } catch {
    /* blocked storage only means tabs don't survive a relaunch */
  }
}

export function setTabsUser(id: string | null) {
  if (!isDesktopShell() || id === userId) return
  userId = id
  if (!id) {
    useTabs.setState({ tabs: [] })
    return
  }
  const restored = load(id)
  const current = useTabs.getState().tabs
  setTabs([...restored, ...current.filter((t) => !restored.some((r) => r.id === t.id))])
}

export function ensureTab(id: string, name?: string) {
  if (!isDesktopShell()) return
  const { tabs } = useTabs.getState()
  const tab = tabs.find((t) => t.id === id)
  if (!tab) setTabs([...tabs, { id, name: name || 'Untitled canvas' }])
  else if (name && tab.name !== name) setTabs(tabs.map((t) => (t.id === id ? { ...t, name } : t)))
}

/** Open (or switch to) the tab for a canvas. False in plain browsers so
 *  callers fall back to a bare navigation. */
export function openCanvasTab(id: string, name?: string): boolean {
  if (!isDesktopShell()) return false
  ensureTab(id, name)
  navigate(`/c/${id}`)
  return true
}

/** Reconcile against fresh listings because another session can delete a canvas. */
export function pruneTabs(liveIds: ReadonlySet<string>) {
  const { tabs } = useTabs.getState()
  const next = tabs.filter((t) => liveIds.has(t.id))
  if (next.length !== tabs.length) setTabs(next)
}

/** a canvas renamed elsewhere (Home): its open tab, if any, follows; opens none */
export function renameTab(id: string, name: string) {
  if (useTabs.getState().tabs.some((t) => t.id === id)) ensureTab(id, name)
}

export function closeTab(id: string, currentPath: string) {
  const { tabs } = useTabs.getState()
  const at = tabs.findIndex((t) => t.id === id)
  if (at < 0) return
  const next = tabs.filter((t) => t.id !== id)
  setTabs(next)
  /* closing the tab you're on lands you on its right neighbour, like Chrome */
  if (currentPath === `/c/${id}`) {
    const neighbour = next[Math.min(at, next.length - 1)]
    navigate(neighbour ? `/c/${neighbour.id}` : '/')
  }
}

export function closeOtherTabs(id: string, currentPath: string) {
  const keep = useTabs.getState().tabs.find((t) => t.id === id)
  if (!keep) return
  setTabs([keep])
  if (currentPath !== `/c/${id}`) navigate(`/c/${id}`)
}

export function moveTab(id: string, toIndex: number) {
  const { tabs } = useTabs.getState()
  const from = tabs.findIndex((t) => t.id === id)
  if (from < 0) return
  const to = Math.max(0, Math.min(toIndex, tabs.length - 1))
  const tab = tabs[from]
  if (!tab || to === from) return
  const next = tabs.filter((t) => t.id !== id)
  next.splice(to, 0, tab)
  setTabs(next)
}

export const TAB_SHORTCUTS: readonly Chord[] = Array.from({ length: 9 }, (_, i) => ({
  code: `Digit${i + 1}`,
  mod: true,
}))

/** Where a tab shortcut goes: '/' for ⌘1, a tab's canvas for ⌘2 onwards.
 *  Null when the keys are no tab shortcut or name a tab that isn't open. */
export function tabShortcutTarget(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  tabs: readonly CanvasTab[],
  mac?: boolean,
): string | null {
  const slot = TAB_SHORTCUTS.findIndex((chord) => matchesChord(e, chord, mac))
  if (slot < 0) return null
  if (slot === 0) return '/'
  const tab = tabs[slot - 1]
  return tab ? `/c/${tab.id}` : null
}

/** ⌘, (Ctrl+, elsewhere) opens Settings, as every Mac app and most desktop
 *  apps on Windows and Linux bind it. By physical key, like the tab chords. */
const SETTINGS_SHORTCUT: Chord = { code: 'Comma', mod: true }

/** Where a shell-wide shortcut goes: a tab (tabShortcutTarget) or Settings.
 *  Null when the keys are neither. */
export function shellShortcutTarget(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  tabs: readonly CanvasTab[],
  mac?: boolean,
): string | null {
  if (matchesChord(e, SETTINGS_SHORTCUT, mac)) return '/settings'
  return tabShortcutTarget(e, tabs, mac)
}

/* ---------- ⌘N: a new canvas from any page ---------- */

/** How a page makes a canvas; a promise settles once the canvas is made or
 *  the attempt has failed. */
type MakeCanvas = () => Promise<void> | void

let pageNewCanvas: MakeCanvas | null = null
/* a canvas is on its way: the key waits for it */
let makingCanvas = false

/** Allow the active page to choose the workspace for a new canvas. */
export function claimNewCanvas(make: MakeCanvas): () => void {
  pageNewCanvas = make
  return () => {
    if (pageNewCanvas === make) pageNewCanvas = null
  }
}

/** A fresh canvas in a tab of its own: the strip's + button, and ⌘N on a
 *  page that makes no canvases itself (Settings, Community). */
export async function openNewCanvas() {
  const canvas = await api.createCanvas('Untitled canvas')
  posthog.capture('canvas_created', { workspace: false })
  openCanvasTab(canvas.id, canvas.name)
}

export function newCanvasFromShortcut() {
  if (makingCanvas) return
  const make = pageNewCanvas ?? (userId ? openNewCanvas : null)
  if (!make) return
  makingCanvas = true
  new Promise<void>((resolve) => resolve(make())).catch(console.error).finally(() => {
    makingCanvas = false
  })
}

export function closeAllTabs() {
  setTabs([])
  navigate('/')
}

function closeActiveTab() {
  const path = location.pathname
  const id = path.match(/^\/c\/([^/]+)/)?.[1]
  if (id) {
    closeTab(id, path)
    return
  }
  shellWindow.__TAURI__?.window?.getCurrentWindow?.().close().catch(console.error)
}

/* ---------- sign-in handoff from the system browser ---------- */

/** Detect deep-link support at runtime because older shells can load a newer web app. */
export function supportsBrowserSignIn(): boolean {
  return receivesDesktopLinks()
}

/** Whether this shell delivers doop:// links to the page (from 0.2.1): the
 *  way back for anything the system browser finishes on the app's behalf. */
export function receivesDesktopLinks(): boolean {
  return typeof shellWindow.__TAURI__?.deepLink?.getCurrent === 'function'
}

export async function beginBrowserSignIn(
  provider: DesktopSignInProvider,
  redirects: ProviderRedirects,
): Promise<boolean> {
  const open = browserOpener()
  if (!open) return false
  const challenge = newChallenge()
  if (!rememberPendingSignIn(challenge)) return false
  try {
    await open(desktopSignInURL(location.origin, { provider, challenge, ...redirects }))
    return true
  } catch (err) {
    console.error(err)
    forgetPendingSignIn()
    return false
  }
}

/** Ignore unsolicited links and replays after a completed sign-in. */
async function completeBrowserSignIn(urls: readonly string[]) {
  const link = urls.map(parseDesktopAuthDeepLink).find((l) => l !== null && isPendingSignIn(l.challenge))
  if (!link) return
  /* Keep the pending challenge if verification throws. A later delivery can retry after a network failure. */
  const res = await authClient.oneTimeToken.verify({ token: link.token })
  forgetPendingSignIn()
  if (res.error) {
    /* expired or already used: the sign-in form explains and offers a retry */
    location.assign('/auth?error=desktop_handoff')
    return
  }
  location.assign(link.to)
}

/* ---------- integration connect handoff from the system browser ---------- */

/** Providers whose completion request is on its way; cleared only by the
 *  reload that follows an answer, or by a request that never got one. */
const connectsInFlight = new Set<string>()

/** Complete the provider redirect under the desktop session. */
async function completeDesktopConnect(urls: readonly string[]) {
  const link = urls
    .map(parseDesktopConnectLink)
    .find((l) => l !== null && isPendingConnect(l.provider) && !connectsInFlight.has(l.provider))
  if (!link) return
  /* a second "Open doop" during a slow exchange must not spend the
     single-use state twice and replace the success with an error */
  connectsInFlight.add(link.provider)
  let landed: { to: string } | undefined
  try {
    landed = await call('POST /api/integrations/:provider/complete', {
      provider: link.provider,
      body: { query: link.query },
    })
  } catch (err) {
    if (!(err instanceof ApiError)) {
      console.error(err)
      connectsInFlight.delete(link.provider)
      return
    }
  }
  forgetPendingConnect(link.provider)
  location.assign(
    safeRelativeTarget(landed?.to) ??
      `/integrations?${link.provider}Error=${encodeURIComponent('Could not finish connecting. Try again.')}`,
  )
}

async function handleDesktopLinks(urls: readonly string[]) {
  const setup = urls.map((url) => codexSetupTarget(url) ?? vibeSetupTarget(url)).find((target) => target !== null)
  if (setup) navigate(setup)
  await completeBrowserSignIn(urls)
  await completeDesktopConnect(urls)
}

function listenForDesktopLinks() {
  const tauri = shellWindow.__TAURI__
  tauri?.event
    ?.listen?.<string[]>('deep-link://new-url', (e) => void handleDesktopLinks(e.payload).catch(console.error))
    .catch(console.error)
  /* the link that launched the app: the person quit doop while the browser
     was still busy, and the callback relaunched it */
  tauri?.deepLink
    ?.getCurrent?.()
    .then((urls) => (urls ? handleDesktopLinks(urls) : undefined))
    .catch(console.error)
}

/* ---------- external links ---------- */

function browserOpener(): ((url: string) => Promise<unknown>) | null {
  const tauri = shellWindow.__TAURI__
  const invoke = tauri?.core?.invoke
  if (shellWindow.__DOOP_OPEN_EXTERNAL__ === true && typeof invoke === 'function') {
    return (url) => invoke('open_external', { url })
  }
  const openUrl = tauri?.opener?.openUrl
  return typeof openUrl === 'function' ? (url) => openUrl(url) : null
}

/** Hand a web URL to the system browser through the shell. False for any
 *  other scheme, on pre-0.1.2 shells (no IPC) and in plain browsers. */
export function openExternal(url: string): boolean {
  /* the shell's browser path takes web links only; a mailto: or tel: link is
     the caller's to assign, which the shell's navigation handler passes on */
  if (!/^https?:/i.test(url)) return false
  const open = browserOpener()
  if (!open) return false
  open(url).catch(console.error)
  return true
}

/** WKWebView can drop target="_blank" clicks when no popup handler is installed. */
export function initDesktopShell() {
  if (!isDesktopShell()) return
  /* Windows: the page's caption buttons take over from the native frame */
  initWindowFrame().catch(console.error)
  /* The macOS menu can consume the shortcut before it reaches the page. */
  shellWindow.__TAURI__?.event?.listen?.('close-tab', closeActiveTab).catch(console.error)
  initAppMenu()
  syncViewMenu(NO_CANVAS)
  shellWindow.__TAURI__?.event
    ?.listen?.<unknown>('view-command', (e) => {
      if (isViewCommand(e.payload)) runViewCommand(e.payload)
    })
    .catch(console.error)
  listenForDesktopLinks()
  /* Capture before fields that stop propagation. */
  document.addEventListener(
    'keydown',
    (e) => {
      if (matchesChord(e, NEW_CANVAS_SHORTCUT)) {
        e.preventDefault()
        /* a held key makes one canvas */
        if (!e.repeat) newCanvasFromShortcut()
        return
      }
      const target = shellShortcutTarget(e, useTabs.getState().tabs)
      if (target === null) return
      e.preventDefault()
      if (target !== location.pathname) navigate(target)
    },
    true,
  )
  document.addEventListener('keydown', (e) => {
    if (pressedKey(e) !== 'w' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return
    e.preventDefault()
    closeActiveTab()
  })
  document.addEventListener(
    'click',
    (e) => {
      const a = (e.target as Element | null)?.closest?.('a[target="_blank"]') as HTMLAnchorElement | null
      if (!a?.href || !/^https?:/i.test(a.href)) return
      e.preventDefault()
      if (openExternal(a.href)) return
      /* Older shells rely on their navigation handler to open external origins. */
      if (new URL(a.href).host !== location.host) location.assign(a.href)
    },
    true,
  )
}
