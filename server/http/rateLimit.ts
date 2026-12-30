/* Limits are local to this process. A refused attempt must not extend the window. */

export interface RateLimiter {
  /** Take the whole amount or leave the window unchanged. */
  take(key: string, now?: number, amount?: number): boolean
  /** Milliseconds until the requested amount fits. */
  retryAfter(key: string, now?: number, amount?: number): number
  /** How many keys are held, for tests. */
  readonly size: number
}

export function rateLimiter({ limit, windowMs }: { limit: number; windowMs: number }): RateLimiter {
  const hits = new Map<string, { at: number; amount: number }[]>()
  let sweptAt = 0

  /** drops every key whose newest take has left the window; a caller's `now` far from the last
   *  sweep either way sweeps again, so one take stamped in the future cannot stop the sweeps */
  const sweep = (now: number) => {
    if (Math.abs(now - sweptAt) < windowMs) return
    sweptAt = now
    for (const [key, times] of hits) if (now - (times.at(-1)?.at ?? 0) >= windowMs) hits.delete(key)
  }

  /** the key's takes still inside the window, oldest first */
  const recent = (key: string, now: number) => (hits.get(key) ?? []).filter(({ at }) => now - at < windowMs)

  return {
    take(key, now = Date.now(), amount = 1) {
      sweep(now)
      const times = recent(key, now)
      const used = times.reduce((sum, hit) => sum + hit.amount, 0)
      if (amount <= 0 || used + amount > limit) return false
      const last = times.at(-1)
      if (last?.at === now) last.amount += amount
      else times.push({ at: now, amount })
      hits.set(key, times)
      return true
    },
    retryAfter(key, now = Date.now(), amount = 1) {
      let total = amount
      for (const hit of recent(key, now).reverse()) {
        total += hit.amount
        if (total > limit) return hit.at + windowMs - now
      }
      return 0
    },
    get size() {
      return hits.size
    },
  }
}
