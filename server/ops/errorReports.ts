import type express from 'express'
import { analyticsEnabled, capture } from './analytics.ts'
import { pathOf, routePattern, segmentsOf } from '../../shared/routePattern.ts'

/* Unexpected failures, where people can see them. An error a person's request ran into, or a
   background failure that loses work, was a line in stdout and nothing else; `reportError` still
   writes that line (now naming the route, the person and the canvas) and also sends the error to
   PostHog error tracking as an `$exception` event.

   What is sent: the error's name, its message cut short and its stack, with where it happened.
   Never a request body, a header, a cookie, a query string or frame HTML: the route is the
   pattern (`/api/canvases/:id/pages/:pageId/duplicate`), not the address asked for.

   An expected refusal is not an error (a 4xx, a spent work budget, a busy renderer): it is logged
   by whoever answers it, if at all, and never reported. One error repeating is reported once per
   `REPORT_WINDOW_MS`, with the number left out since, so a loop cannot flood PostHog. */

/** What the server's reports are filed under when no signed-in person is involved. */
export const SERVER_DISTINCT_ID = 'doop-server'

const REPORT_WINDOW_MS = 5 * 60 * 1000
/* across every error: a burst of different failures (a database outage) is capped too */
const REPORTS_PER_MINUTE = 60
const MAX_FINGERPRINTS = 2000
const MAX_MESSAGE_LENGTH = 500
const MAX_FRAMES = 50
const MAX_CAUSES = 3

/** Errors that say "not now" or "not this": answered as a refusal, never a failure of ours. */
const REFUSAL_NAMES = new Set([
  'WorkBudgetError',
  'RendererBusyError',
  'WriteRefusedError',
  'FrameVersionConflict',
  'FrameInUseError',
  'CanvasBusyError',
  'CanvasMismatchError',
  'ClaimOutcomeUnknownError',
  /* reported where the write failed, with its cause (server/db/writes/notSaved.ts, server/db/writes/commitQueue.ts) */
  'NotSaved',
  'AccessNotSaved',
  'AbortError',
])

export interface ErrorContext {
  /** a short stable tag for the place: `pages.duplicate`, `db.write`, `process.unhandled_rejection` */
  where: string
  /** the request that failed, when there is one: its method, route pattern and signed-in person are read */
  req?: express.Request
  /** the person it happened to, when there is no request to read them from */
  userId?: string
  canvasId?: string
  /** the status the request was answered with; anything under 500 is a refusal and is not reported */
  status?: number
  /** false for what nothing caught (an unhandled rejection) */
  handled?: boolean
}

interface Reported {
  at: number
  suppressed: number
}

const takeReportSlot = reportLimiter()

/** Log an unexpected failure and report it to PostHog. Never throws and waits for nothing, so
 *  it is safe on the way to a response; with no PostHog key it only logs. */
export function reportError(error: unknown, context: ErrorContext): void {
  try {
    const request = requestFields(context)
    console.error(logLine(context.where, request), error)
    if (isExpectedRefusal(error, context.status) || !analyticsEnabled()) return
    const suppressed = takeReportSlot(fingerprint(error, context.where), Date.now())
    if (suppressed === null) return
    capture(request.userId ?? SERVER_DISTINCT_ID, '$exception', {
      $exception_list: exceptionList(error, context.handled ?? true),
      $exception_level: 'error',
      $lib: 'doop-server',
      /* a server report must not make a person profile of its own */
      ...(request.userId ? {} : { $process_person_profile: false }),
      source: 'server',
      where: context.where,
      handled: context.handled ?? true,
      status: context.status ?? 500,
      ...(request.method ? { method: request.method, route: request.route } : {}),
      ...(request.canvasId ? { canvas_id: request.canvasId } : {}),
      ...(suppressed > 0 ? { occurrences_suppressed: suppressed } : {}),
    })
  } catch (failure) {
    /* reporting must never be the thing that fails a request */
    console.error('[error-report] could not report', failure)
  }
}

/** A refusal rather than a failure: the error names a 4xx itself, or is one of the server's
 *  own "not now" errors, or the request was answered with a status under 500. */
export function isExpectedRefusal(error: unknown, status?: number): boolean {
  if (status !== undefined && status < 500) return true
  if (typeof error !== 'object' || error === null) return false
  const { name, status: own, statusCode } = error as { name?: unknown; status?: unknown; statusCode?: unknown }
  if (typeof name === 'string' && REFUSAL_NAMES.has(name)) return true
  const code = typeof own === 'number' ? own : statusCode
  return typeof code === 'number' && code >= 400 && code < 500
}

/** The whole route a request failed on, as Express matched it
 *  (`/api/canvases/:id/pages/:pageId/duplicate`), never the query string.
 *
 *  `req.baseUrl` cannot be trusted for it: when an error leaves a mounted router Express puts
 *  `baseUrl` (and `params`) back and keeps only the router-relative `route.path`, so in the last
 *  error handler `/api/workspaces/:id/folders` would read `/:id/folders`. The route is instead
 *  laid over the end of the path that was asked for, and what is in front of it (the mounts) has
 *  its ids taken out. A route that does not fit the path (one that passed the request on before
 *  something else failed), one with a wildcard or an optional part, and no route at all are the
 *  path with its ids taken out. Answers the route's segments, one for each of the path's. */
function routeSegments(req: express.Request, asked: string[]): string[] {
  const unmatched = segmentsOf(routePattern(`/${asked.join('/')}`))
  const matched: unknown = (req.route as { path?: unknown } | undefined)?.path
  if (typeof matched !== 'string' || /[{}*]/.test(matched)) return unmatched
  const route = segmentsOf(matched)
  const mounts = asked.length - route.length
  if (mounts < 0) return unmatched
  const fits = route.every((segment, index) => segment.includes(':') || segment === asked[mounts + index])
  return fits ? [...unmatched.slice(0, mounts), ...route] : unmatched
}

interface RequestFields {
  method?: string
  route?: string
  userId?: string
  canvasId?: string
}

function requestFields({ req, userId, canvasId }: ErrorContext): RequestFields {
  if (!req) return { userId, canvasId }
  const asked = segmentsOf(pathOf(req.originalUrl))
  const route = routeSegments(req, asked)
  return {
    method: req.method,
    route: `/${route.join('/')}`,
    userId: userId ?? req.user?.id,
    canvasId: canvasId ?? canvasIdOf(route, asked),
  }
}

/** The canvas a request names in its path: what stands where the route has the parameter after
 *  `canvases`, or one called `:canvasId`. Read from the path, not `req.params`, which the last
 *  error handler no longer has. */
function canvasIdOf(route: string[], asked: string[]): string | undefined {
  const at = route.findIndex(
    (segment, index) => segment === ':canvasId' || (segment.startsWith(':') && route[index - 1] === 'canvases'),
  )
  const value = at < 0 ? undefined : asked[at]
  if (!value) return undefined
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function logLine(where: string, request: RequestFields): string {
  const parts = [`[error] ${where}`]
  if (request.method) parts.push(`${request.method} ${request.route}`)
  if (request.userId) parts.push(`user=${request.userId}`)
  if (request.canvasId) parts.push(`canvas=${request.canvasId}`)
  return parts.join(' ')
}

function fingerprint(error: unknown, where: string): string {
  return `${where}\n${errorName(error)}\n${errorMessage(error).slice(0, 200)}`
}

/** Keep operational signals from consuming the exception budget. */
export function reportLimiter() {
  const reported = new Map<string, Reported>()
  let minuteStart = 0
  let minuteCount = 0

  /** Whether this report may go out now: null when it is held back, else how many of the same
   *  error were held back since the last one sent. */
  return function takeReportSlot(key: string, now: number): number | null {
    const last = reported.get(key)
    if (last && now - last.at < REPORT_WINDOW_MS) {
      last.suppressed++
      return null
    }
    if (now - minuteStart >= 60_000) {
      minuteStart = now
      minuteCount = 0
    }
    if (minuteCount >= REPORTS_PER_MINUTE) return null
    minuteCount++
    if (!last && reported.size >= MAX_FINGERPRINTS) forgetOldReports(now)
    reported.set(key, { at: now, suppressed: 0 })
    return last?.suppressed ?? 0
  }

  function forgetOldReports(now: number) {
    for (const [key, entry] of reported) if (now - entry.at >= REPORT_WINDOW_MS) reported.delete(key)
    /* every one of them recent: the oldest go, so the map stays bounded whatever happens */
    for (const key of reported.keys()) {
      if (reported.size < MAX_FINGERPRINTS) break
      reported.delete(key)
    }
  }
}

interface StackFrame {
  platform: 'node:javascript'
  filename: string
  function?: string
  lineno?: number
  colno?: number
  in_app: boolean
}

interface ExceptionEntry {
  type: string
  value: string
  mechanism: { handled: boolean; synthetic: boolean }
  stacktrace?: { type: 'raw'; frames: StackFrame[] }
}

/** The error and the causes under it, in the shape PostHog error tracking reads. */
function exceptionList(error: unknown, handled: boolean): ExceptionEntry[] {
  const entries: ExceptionEntry[] = []
  let current: unknown = error
  for (let depth = 0; depth <= MAX_CAUSES; depth++) {
    entries.push(exceptionEntry(current, handled))
    current = current instanceof Error ? current.cause : undefined
    if (current === undefined || current === null) break
  }
  return entries
}

function exceptionEntry(error: unknown, handled: boolean): ExceptionEntry {
  const frames = error instanceof Error && error.stack ? stackFrames(error.stack) : []
  return {
    type: errorName(error),
    value: errorMessage(error),
    /* synthetic: something other than an Error was thrown, so there is no stack of its own */
    mechanism: { handled, synthetic: !(error instanceof Error) },
    ...(frames.length ? { stacktrace: { type: 'raw', frames } } : {}),
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name || 'Error' : 'Error'
}

/** The message, cut short. A failed query's message carries its parameters (drizzle's
 *  `Failed query: … params: …`), which can be anything a person typed: they are dropped. */
function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : describeThrown(error)
  return text.split('\nparams:', 1)[0]!.slice(0, MAX_MESSAGE_LENGTH)
}

function describeThrown(value: unknown): string {
  return `Non-error thrown: ${value === null ? 'null' : typeof value}`
}

const FRAME_WITH_FUNCTION = /^\s*at (?:async )?(.+?) \((.+?)(?::(\d+))?(?::(\d+))?\)$/
const FRAME_BARE = /^\s*at (?:async )?(.+?)(?::(\d+))?(?::(\d+))?$/

/** A V8 stack as PostHog's frames: the outermost call first, as its own SDKs send them. */
function stackFrames(stack: string): StackFrame[] {
  const frames: StackFrame[] = []
  for (const line of stack.split('\n').slice(0, MAX_FRAMES + 1)) {
    const frame = stackFrame(line)
    if (frame) frames.push(frame)
  }
  return frames.reverse()
}

function stackFrame(line: string): StackFrame | null {
  const named = FRAME_WITH_FUNCTION.exec(line)
  const bare = named ? null : FRAME_BARE.exec(line)
  if (!named && !bare) return null
  const filename = (named ? named[2] : bare?.[1]) ?? ''
  const lineno = Number(named ? named[3] : bare?.[2])
  const colno = Number(named ? named[4] : bare?.[3])
  return {
    platform: 'node:javascript',
    filename: filename.replace(/^file:\/\//, ''),
    ...(named?.[1] ? { function: named[1] } : {}),
    ...(Number.isFinite(lineno) && lineno > 0 ? { lineno } : {}),
    ...(Number.isFinite(colno) && colno > 0 ? { colno } : {}),
    in_app: !filename.startsWith('node:') && !filename.includes('/node_modules/'),
  }
}
