import type { Frame } from '../../shared/types.ts'
import type { ImageRequest } from './previews.ts'
import { bucketObjectExists } from '../assets/storage.ts'
import { rateLimiter } from '../http/rateLimit.ts'

/** Public links reuse the saved frame version for the UTC day, even across
 *  shared style edits. Decimal scales and JPEG qualities use "p"
 *  because storage keys allow only one dot, before the extension. */
export function renderKey(
  frame: Pick<Frame, 'id' | 'updatedAt'>,
  req: Pick<ImageRequest, 'scale' | 'ext' | 'quality'>,
): string {
  const variant = req.ext === 'jpg' ? `${req.scale}x_q${req.quality}` : `${req.scale}x`
  const day = new Date().toISOString().slice(0, 10)
  return `render/${frame.id}_${frame.updatedAt}_${variant.replaceAll('.', 'p')}_${day}.${req.ext}`
}

/* Share hits and misses, including requests that arrive together. These checks run
   before the render budget, so bound how many different files one IP can probe. */
const MAX_CHECKS = 200
const checks = new Map<string, { at: number; pending: Promise<boolean> }>()
const budget = rateLimiter({ limit: MAX_CHECKS, windowMs: 60_000 })

/** A successful upload replaces the cached miss for this filename. */
export function markStored(key: string) {
  const check = checks.get(key)
  if (check) check.pending = Promise.resolve(true)
}

export function hasStoredRender(key: string, ip: string, cacheMs: number): Promise<boolean> {
  const check = checks.get(key)
  const now = Date.now()
  if (check && now - check.at < cacheMs) return check.pending
  if (!budget.take(ip)) return Promise.resolve(false)
  checks.delete(key)
  if (checks.size >= MAX_CHECKS) checks.delete(checks.keys().next().value!)
  const pending = bucketObjectExists(key).catch((error: unknown) => {
    console.error(`[previews] could not check ${key}:`, error)
    return false
  })
  checks.set(key, { at: now, pending })
  return pending
}
