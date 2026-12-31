import { InputError } from '../../http/inputError.ts'
import { env } from '../../env.ts'
import { rateLimiter } from '../../http/rateLimit.ts'

/* Per-connecting-user rate limits, each overridable by environment variable
   for self-hosted instances that want a looser cap (see .env.example). The
   defaults are the conservative values that suit the hosted service. */
export const UPLOADS_PER_MIN = env.MCP_UPLOADS_PER_MIN
export const UPLOAD_BATCH_SIZE = Math.min(50, UPLOADS_PER_MIN)
export const UPLOAD_CONCURRENCY = 5
const uploads = rateLimiter({ limit: UPLOADS_PER_MIN, windowMs: 60_000 })
const byteLimit = env.MCP_UPLOAD_MIB_PER_MIN * 1024 * 1024
const bytes = rateLimiter({ limit: byteLimit, windowMs: 60_000 })
const active = new Map<string, number>()

export function takeUploadSlots(key: string, count = 1): string | null {
  const now = Date.now()
  if (uploads.take(key, now, count)) return null
  const retryIn = Math.ceil(uploads.retryAfter(key, now, count) / 1000)
  return `upload rate limit: at most ${UPLOADS_PER_MIN} uploads a minute per account. Retry in ${retryIn}s.`
}

export class UploadLimitError extends Error {
  retryAfter: number

  constructor(message: string, seconds: number) {
    super(`${message}. Retry in ${seconds}s.`)
    this.retryAfter = seconds
  }
}

export function startUpload(key: string) {
  const running = active.get(key) ?? 0
  if (running >= UPLOAD_CONCURRENCY)
    throw new UploadLimitError(`at most ${UPLOAD_CONCURRENCY} simultaneous uploads per account`, 1)
  active.set(key, running + 1)
  return {
    charge: (size: number) => {
      if (!size) return
      if (size > byteLimit)
        throw new InputError(`file exceeds the upload budget of ${env.MCP_UPLOAD_MIB_PER_MIN} MiB per minute`)
      // Group streamed chunks by second so the window holds at most 60 entries per account.
      const now = Math.floor(Date.now() / 1000) * 1000
      if (bytes.take(key, now, size)) return
      const seconds = Math.ceil(bytes.retryAfter(key, now, size) / 1000)
      throw new UploadLimitError(`upload limit of ${env.MCP_UPLOAD_MIB_PER_MIN} MiB per minute per account`, seconds)
    },
    [Symbol.dispose]() {
      const remaining = active.get(key)! - 1
      if (remaining) active.set(key, remaining)
      else active.delete(key)
    },
  }
}

/* photo search burns the shared Pexels quota (200 req/hour on the free tier) */
export const searches = rateLimiter({ limit: env.MCP_SEARCHES_PER_MIN, windowMs: 60_000 })

/* generation spends the payer's subscription quota or money — keep a burst
   of retries from draining it */
export const generations = rateLimiter({ limit: env.MCP_GENERATIONS_PER_MIN, windowMs: 60_000 })

/* importing writes a potentially large HTML frame, so keep it at the same
   conservative per-user rate as the browser UI's import endpoint */
export const imports = rateLimiter({ limit: env.MCP_IMPORTS_PER_MIN, windowMs: 60_000 })
