import { OTHER_ROUTES, routePatterns } from '../../shared/pathPattern'

/* API calls the server failed (a 5xx) or that never got an answer, reported to analytics. The
   request helper throws an `ApiError` that callers catch and show as a notice, so without this a
   failed save or duplicate is seen by the person and by nobody else. A 4xx is the server saying
   no (validation, access, a limit, a conflict) and is not reported; nor is a 503 that says when
   to come back (`Retry-After`: a busy renderer, a canvas being handed to its actor), which is
   also the one answer the request helper sends again by itself.

   This module only decides and shapes; `src/lib/posthog.ts` is the sink (`onApiFailure`), so the
   request helper does not load the analytics client where there is none. */

/** The PostHog event a failed API call is sent as. */
export const API_FAILURE_EVENT = 'api_request_failed'

export interface ApiFailure {
  method: string
  /** its path, with `:id` for each value in it */
  route: string
  /** the HTTP status; 0 when the request got no answer */
  status: number
  kind: 'http' | 'network'
}

/* One route failing over and over (a poll during an outage) is one report per window. */
const REPEAT_WINDOW_MS = 60_000
const MAX_REMEMBERED = 200

type Sink = (failure: ApiFailure) => void

let sink: Sink | null = null
const lastReported = new Map<string, number>()

/** Where reports go. Called once by the analytics module; null takes it away again. */
export function onApiFailure(next: Sink | null): void {
  sink = next
  lastReported.clear()
}

/** The route of a URL that is fetched as it is, not called by its key in shared/api. */
export const routeOf = routePatterns(OTHER_ROUTES)

/** A response that is not ok: reported when the server failed, not when it refused. */
export function reportFailedResponse(method: string | undefined, route: string, res: Response): void {
  if (res.status < 500) return
  if (res.status === 503 && res.headers.get('Retry-After') !== null) return
  report({ method: methodOf(method), route, status: res.status, kind: 'http' })
}

/** A request that got no answer. A request its own caller called off, or one made while the
 *  browser knows it is offline, is not a failure of the server's. */
export function reportNetworkFailure(method: string | undefined, route: string, error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') return
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return
  report({ method: methodOf(method), route, status: 0, kind: 'network' })
}

function methodOf(method: string | undefined): string {
  return (method ?? 'GET').toUpperCase()
}

function report(failure: ApiFailure): void {
  if (!sink) return
  try {
    const key = `${failure.method} ${failure.route} ${failure.status}`
    const now = Date.now()
    const last = lastReported.get(key)
    if (last !== undefined && now - last < REPEAT_WINDOW_MS) return
    if (lastReported.size >= MAX_REMEMBERED) lastReported.clear()
    lastReported.set(key, now)
    sink(failure)
  } catch {
    /* reporting must never change what the caller of the request sees */
  }
}
