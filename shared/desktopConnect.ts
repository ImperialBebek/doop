/*
 * The system browser can be signed into a different account. Relay the callback to the desktop app and verify
 * state under its session before exchanging the code.
 */

export const DESKTOP_STATE_PREFIX = 'desktop~'
export const DESKTOP_CONNECT_PATH = '/desktop/connect'

/** Replace only state. Re-encoding the query could change provider scopes. */
export function markDesktopState(authorizeUrl: string): string {
  const marked = authorizeUrl.replace(/([?&]state=)/, `$1${DESKTOP_STATE_PREFIX}`)
  if (marked === authorizeUrl) throw new Error('the authorize URL carries no state')
  return marked
}

export function isDesktopState(state: unknown): state is string {
  return typeof state === 'string' && state.startsWith(DESKTOP_STATE_PREFIX)
}

/** The provider's own state, with the desktop mark removed if present. */
export function unmarkDesktopState(state: string): string {
  return isDesktopState(state) ? state.slice(DESKTOP_STATE_PREFIX.length) : state
}
