/* The page being left: closed, reloaded, or on its way to another address. It sees no answer from then on, so a save
   that waits for one goes out at once, in a request that outlives the page. Imports nothing. */

let leaving = false
const waiting = new Set<() => void>()

/** The browser has asked whether the page may be left: what is sent from here on has to outlive it too. The page can
 *  still stay, as after a link to a file. */
let asked = false
const ASKED_MS = 10_000

/** what browsers let the pages they have closed still send, in all */
const MAX_KEPT_BYTES = 64 * 1024
let keptBytes = 0

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    if (asked) return
    asked = true
    keptBytes = 0
    setTimeout(() => (asked = false), ASKED_MS)
  })
  window.addEventListener('pagehide', () => {
    leaving = true
    if (!asked) keptBytes = 0
    for (const go of waiting) go()
  })
  /* shown again, kept by the browser for its Back button */
  window.addEventListener('pageshow', () => {
    leaving = asked = false
  })
}

export const isLeaving = () => leaving

/** Resolves when `answer` has settled, or the page is left first. */
export function untilLeaving(answer: Promise<unknown>): Promise<void> {
  if (leaving) return Promise.resolve()
  return new Promise((resolve) => {
    const go = () => {
      waiting.delete(go)
      resolve()
    }
    waiting.add(go)
    void answer.then(go, go)
  })
}

/** What lets a request outlive the page it is sent from. A browser refuses one that is too large for it. */
export function keptAlive(body: RequestInit['body']): { keepalive?: true } {
  if (!(leaving || asked) || typeof body !== 'string') return {}
  const bytes = new TextEncoder().encode(body).length
  if (keptBytes + bytes > MAX_KEPT_BYTES) return {}
  keptBytes += bytes
  return { keepalive: true }
}
