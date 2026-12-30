import { describe, expect, it } from 'vitest'
import { rateLimiter } from '../server/http/rateLimit.ts'

const WINDOW = 60_000

describe('rateLimiter', () => {
  it('allows `limit` takes per key within a window, each key on its own', () => {
    const limiter = rateLimiter({ limit: 3, windowMs: WINDOW })
    for (let i = 0; i < 3; i++) expect(limiter.take('a', 1_000 + i)).toBe(true)
    expect(limiter.take('a', 1_010)).toBe(false)
    expect(limiter.take('b', 1_010)).toBe(true)
  })

  it('slides: a slot comes back when the take holding it leaves the window', () => {
    const limiter = rateLimiter({ limit: 2, windowMs: WINDOW })
    expect(limiter.take('a', 0)).toBe(true)
    expect(limiter.take('a', 30_000)).toBe(true)
    expect(limiter.take('a', 59_999)).toBe(false)
    expect(limiter.take('a', 60_000)).toBe(true)
    expect(limiter.take('a', 60_001)).toBe(false)
  })

  it('uses nothing on a refusal, so hammering a full window does not push the reset back', () => {
    const limiter = rateLimiter({ limit: 1, windowMs: WINDOW })
    expect(limiter.take('a', 0)).toBe(true)
    for (let at = 1_000; at < WINDOW; at += 1_000) expect(limiter.take('a', at)).toBe(false)
    expect(limiter.take('a', WINDOW)).toBe(true)
  })

  it('says how long until the next slot', () => {
    const limiter = rateLimiter({ limit: 2, windowMs: WINDOW })
    expect(limiter.retryAfter('a', 0)).toBe(0)
    limiter.take('a', 0)
    limiter.take('a', 20_000)
    expect(limiter.retryAfter('a', 30_000)).toBe(30_000)
    expect(limiter.retryAfter('a', 60_000)).toBe(0)
  })

  it('takes a batch atomically and waits for enough slots to retry the whole batch', () => {
    const limiter = rateLimiter({ limit: 10, windowMs: WINDOW })
    expect(limiter.take('a', 0, 3)).toBe(true)
    expect(limiter.take('a', 10_000, 4)).toBe(true)
    expect(limiter.take('a', 20_000, 7)).toBe(false)
    expect(limiter.retryAfter('a', 20_000, 7)).toBe(50_000)
    expect(limiter.take('a', 20_000, 3)).toBe(true)
    expect(limiter.take('a', 70_000, 7)).toBe(true)
  })

  it('forgets keys whose window has passed', () => {
    const limiter = rateLimiter({ limit: 5, windowMs: WINDOW })
    for (let i = 0; i < 100; i++) limiter.take(`user-${i}`, 0)
    expect(limiter.size).toBe(100)
    limiter.take('late', WINDOW)
    expect(limiter.size).toBe(1)
  })

  it('keeps sweeping after a take stamped in the future', () => {
    const limiter = rateLimiter({ limit: 5, windowMs: WINDOW })
    limiter.take('future', 10 * WINDOW)
    for (let i = 0; i < 10; i++) limiter.take(`user-${i}`, 0)
    limiter.take('now', 2 * WINDOW)
    expect(limiter.size).toBe(2)
  })
})
