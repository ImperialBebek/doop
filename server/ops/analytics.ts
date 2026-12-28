import { env } from '../env.ts'
import { createHash, randomUUID } from 'node:crypto'
/* Server-side PostHog capture — for events that happen where posthog-js
 * can't see them (MCP agents, background work). Events use the user's id
 * as distinct_id, the same id the web client identifies with, so they land
 * on the same PostHog person as the browser events.
 *
 * The key is the same public project token the client bundle ships with;
 * VITE_POSTHOG_KEY is a Railway service variable, so it is present at
 * runtime too, not only as a build arg. No key → captures are no-ops
 * (local dev, self-hosted installs with analytics off). */

const PH_INGEST = env.POSTHOG_INGEST_HOST
const PH_KEY = env.POSTHOG_KEY ?? env.VITE_POSTHOG_KEY

/** Whether `capture` sends anything: false with no key, when every capture is a no-op. */
export function analyticsEnabled(): boolean {
  return PH_KEY !== undefined
}

/* What the native apps need to send their own events: the browser's public
 * project token, and they post through this server's same-origin /relay.
 * No key → the app sends nothing (self-hosted installs with analytics off). */
export interface AnalyticsConfig {
  posthogKey: string | null
}

export function analyticsConfig(): AnalyticsConfig {
  return { posthogKey: env.VITE_POSTHOG_KEY ?? env.POSTHOG_KEY ?? null }
}

export function capture(distinctId: string, event: string, properties: Record<string, unknown> = {}) {
  if (!PH_KEY) return
  void send(distinctId, event, properties)
}

/** Whether PostHog took the event; never rejects, since analytics must never
 *  take a request down with it. */
function send(distinctId: string, event: string, properties: Record<string, unknown>): Promise<boolean> {
  return fetch(`${PH_INGEST}/capture/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: PH_KEY, event, distinct_id: distinctId, properties }),
  }).then(
    (res) => res.ok,
    () => false,
  )
}

/* Per-(distinct_id, event) rate limit for signals that fire on every request
 * but only mean something once per session-ish window (an agent streaming a
 * design makes dozens of tool calls per minute). */
const lastCapture = new Map<string, number>()

export function captureThrottled(
  distinctId: string,
  event: string,
  properties: Record<string, unknown> = {},
  windowMs = 30 * 60 * 1000,
) {
  const key = `${distinctId}\n${event}`
  const now = Date.now()
  const last = lastCapture.get(key)
  if (last && now - last < windowMs) return
  lastCapture.set(key, now)
  if (lastCapture.size > 10_000) {
    for (const [k, t] of lastCapture) if (now - t >= windowMs) lastCapture.delete(k)
  }
  capture(distinctId, event, properties)
}

/* Once per (distinct_id, event, scope) per UTC day, for signals sent far more
 * often than they mean anything new: MCP clients re-initialize every few
 * seconds, and each `initialize` once cost an event. The day's keys live in
 * memory, so a restart may send a second one that day. A key is a fixed-size
 * digest, since the scope can be any string a client sends, and a client
 * sending made-up scopes only fills the set to its cap, which clears it.
 * A key is held while its send is in flight, so a burst sends once, and let
 * go if the send fails, so the client's next `initialize` tries again. */
const DAILY_KEYS_CAP = 50_000
let captureDay = ''
let capturedToday = new Set<string>()

export function captureDaily(distinctId: string, event: string, properties: Record<string, unknown> = {}, scope = '') {
  if (!PH_KEY) return
  const day = new Date().toISOString().slice(0, 10)
  if (day !== captureDay || capturedToday.size >= DAILY_KEYS_CAP) {
    captureDay = day
    capturedToday = new Set<string>()
  }
  const key = createHash('sha256')
    .update(JSON.stringify([distinctId, event, scope]))
    .digest('base64url')
    .slice(0, 22)
  if (capturedToday.has(key)) return
  const keys = capturedToday
  keys.add(key)
  void send(distinctId, event, properties).then((ok) => {
    if (!ok) keys.delete(key)
  })
}

/** For events that trigger other actions, retried with backoff and logged
 *  on final failure, unlike the fire-and-forget captures above. One uuid
 *  across the attempts, so a retry after a slow 200 cannot double the
 *  event (PostHog dedupes on it). Still best effort — a PostHog outage
 *  longer than the retries loses the event, and the log is the record. */
export async function captureDurable(
  distinctId: string,
  event: string,
  properties: Record<string, unknown> = {},
  attempts = 4,
): Promise<boolean> {
  if (!PH_KEY) return false
  const uuid = randomUUID()
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${PH_INGEST}/capture/`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: PH_KEY, event, distinct_id: distinctId, uuid, properties }),
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok) return true
      if (res.status < 500 && res.status !== 429) break
    } catch {
      // Retry transient network failures with the same event id.
    }
    if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** i))
  }
  console.error(`[analytics] failed to send ${event} (uuid ${uuid})`)
  return false
}
