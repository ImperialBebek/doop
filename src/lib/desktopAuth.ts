/*
 * Start and finish provider sign-in in the same browser because OAuth state depends on its cookies. Accept the
 * handoff only for a matching pending challenge so an unsolicited link cannot switch the app to someone else's
 * account.
 */

import { safeRelativeTarget } from './safeTarget'

export const DESKTOP_SIGNIN_PATH = '/desktop/signin'
export const DESKTOP_HANDOFF_PATH = '/desktop/handoff'

/** better-auth's social providers, plus 'oidc' for the genericOAuth SSO plugin. */
export type DesktopSignInProvider = 'google' | 'microsoft' | 'github' | 'apple' | 'oidc'
const PROVIDERS: readonly DesktopSignInProvider[] = ['google', 'microsoft', 'github', 'apple', 'oidc']

export interface ProviderRedirects {
  /** same-origin path for an existing account */
  callbackURL: string
  /** same-origin path for a brand-new account */
  newUserCallbackURL: string
}

/** What the app asked the browser to do, carried through every hop. */
export interface DesktopSignInRequest extends ProviderRedirects {
  provider: DesktopSignInProvider
  /** random per-attempt value the app compares against its pending sign-in */
  challenge: string
}

/** 128 random bits, URL-safe. */
export function newChallenge(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

const CHALLENGE_PATTERN = /^[0-9a-f]{32}$/

/** The browser-side page that begins a provider sign-in for the desktop app. */
export function desktopSignInURL(origin: string, request: DesktopSignInRequest): string {
  const params = new URLSearchParams({
    provider: request.provider,
    challenge: request.challenge,
    to: request.callbackURL,
    newUserTo: request.newUserCallbackURL,
  })
  return `${origin}${DESKTOP_SIGNIN_PATH}?${params}`
}

export function parseDesktopSignInQuery(search: string): DesktopSignInRequest | null {
  const params = new URLSearchParams(search)
  const provider = PROVIDERS.find((p) => p === params.get('provider'))
  const challenge = params.get('challenge')
  if (!provider || !challenge || !CHALLENGE_PATTERN.test(challenge)) return null
  const callbackURL = safeRelativeTarget(params.get('to')) ?? '/'
  const newUserCallbackURL = safeRelativeTarget(params.get('newUserTo')) ?? callbackURL
  return { provider, challenge, callbackURL, newUserCallbackURL }
}

/** Registered by the shell (desktop/src-tauri/tauri.conf.json, plugins.deep-link). */
export const DESKTOP_SCHEME = 'doop'

export interface DesktopAuthLink {
  token: string
  challenge: string
  /** same-origin path to land on once signed in */
  to: string
}

/** Where the browser-side sign-in should return to: the handoff page,
 *  carrying the challenge and the in-app path the person was headed for. */
export function desktopHandoffURL(challenge: string, to: string): string {
  const params = new URLSearchParams({ challenge, to })
  return `${DESKTOP_HANDOFF_PATH}?${params}`
}

/** The handoff page's view of its own query; null without a challenge. */
export function parseDesktopHandoffQuery(search: string): { challenge: string; to: string } | null {
  const params = new URLSearchParams(search)
  const challenge = params.get('challenge')
  if (!challenge || !CHALLENGE_PATTERN.test(challenge)) return null
  return { challenge, to: safeRelativeTarget(params.get('to')) ?? '/' }
}

export function desktopAuthDeepLink(token: string, challenge: string, to: string): string {
  const params = new URLSearchParams({ token, challenge, to })
  return `${DESKTOP_SCHEME}://auth?${params}`
}

/** Null for anything that is not a well-formed sign-in deep link. The
 *  `to` path is re-checked here — the link came from outside the app. */
export function parseDesktopAuthDeepLink(url: string): DesktopAuthLink | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== `${DESKTOP_SCHEME}:` || parsed.host !== 'auth') return null
  const token = parsed.searchParams.get('token')
  const challenge = parsed.searchParams.get('challenge')
  if (!token || !challenge) return null
  return { token, challenge, to: safeRelativeTarget(parsed.searchParams.get('to')) ?? '/' }
}

/* ---------- the app's pending sign-in ---------- */

/** The challenge must survive a cold launch when the app was closed during browser sign-in. */
const PENDING_KEY = 'doop-desktop-signin'

/** Bound how long the app waits for a handoff independently of the token lifetime. */
export const PENDING_TTL_MS = 10 * 60 * 1000

interface PendingSignIn {
  challenge: string
  startedAt: number
}

/** False when storage is blocked: the returning link could never be
 *  recognised, so the caller must not send the browser off at all. */
export function rememberPendingSignIn(challenge: string, now = Date.now()): boolean {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ challenge, startedAt: now } satisfies PendingSignIn))
    return true
  } catch {
    return false
  }
}

export function forgetPendingSignIn() {
  try {
    localStorage.removeItem(PENDING_KEY)
  } catch {
    /* nothing to forget */
  }
}

/** Whether `challenge` is the sign-in this app is currently waiting for. */
export function isPendingSignIn(challenge: string, now = Date.now()): boolean {
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    if (!raw) return false
    const pending: unknown = JSON.parse(raw)
    if (typeof pending !== 'object' || pending === null) return false
    const { challenge: expected, startedAt } = pending as Partial<PendingSignIn>
    return expected === challenge && typeof startedAt === 'number' && now - startedAt <= PENDING_TTL_MS
  } catch {
    return false
  }
}
