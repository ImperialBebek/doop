/**
 * Sliding-window rate limits held in this process's memory: at most `limit` takes per key within
 * any `windowMs`. Every per-account and per-IP budget on the server is one of these (uploads,
 * searches, image generation, imports, PDF exports, renders, provider probes, feedback, ingest).
 *
 * A refused take uses nothing, so a caller hammering a full window does not push its own reset
 * further away. Keys whose window has passed are swept at most once per window, so the map holds
 * the keys active in about the last two windows, never everyone who ever called.
 *
 * In memory, so a limit is per process: the server runs as one (see server/workspaces/workspaces.ts).
 */

export interface RateLimiter {
  /** Takes one slot for `key`: true when it had one, false when its window is full. */
  take(key: string, now?: number): boolean
  /** Milliseconds until `key` has a slot again; 0 when it has one now. */
  retryAfter(key: string, now?: number): number
  /** How many keys are held, for tests. */
  readonly size: number
}

export function rateLimiter({ limit, windowMs }: { limit: number; windowMs: number }): RateLimiter {
  const hits = new Map<string, number[]>()
  let sweptAt = 0

  /** drops every key whose newest take has left the window; a caller's `now` far from the last
   *  sweep either way sweeps again, so one take stamped in the future cannot stop the sweeps */
  const sweep = (now: number) => {
    if (Math.abs(now - sweptAt) < windowMs) return
    sweptAt = now
    for (const [key, times] of hits) if (now - (times.at(-1) ?? 0) >= windowMs) hits.delete(key)
  }

  /** the key's takes still inside the window, oldest first */
  const recent = (key: string, now: number) => (hits.get(key) ?? []).filter((at) => now - at < windowMs)

  return {
    take(key, now = Date.now()) {
      sweep(now)
      const times = recent(key, now)
      const allowed = times.length < limit
      if (allowed) times.push(now)
      if (times.length) hits.set(key, times)
      else hits.delete(key)
      return allowed
    },
    retryAfter(key, now = Date.now()) {
      const times = recent(key, now)
      if (times.length < limit) return 0
      /* the take that frees a slot is the one `limit` back from the newest */
      return times[times.length - limit]! + windowMs - now
    },
    get size() {
      return hits.size
    },
  }
}
