import { createHash } from 'node:crypto'
import { MAX_PREVIEW_SIDE, type ComponentDef } from '../../shared/components.ts'
import { withIdStream } from '../../shared/elementId.ts'
import type { Frame } from '../../shared/types.ts'
import { previewDocument, previewFrame } from './componentPreview.ts'
import { rateLimiter } from '../http/rateLimit.ts'
import { renderGrown } from './screenshot.ts'
import { getObject, putObject } from '../assets/storage.ts'

// The shared renderer already limits concurrent background pages. Bound the number
// of sheets waiting for them too, including their writes to storage.
const pending = new Set<string>()
const budget = rateLimiter({ limit: 120, windowMs: 60_000 })
const retries = rateLimiter({ limit: 1, windowMs: 30_000 })
const MAX_PENDING = 16

async function save(key: string, frame: Frame) {
  const { image, laidOut, incomplete } = await renderGrown(
    frame,
    MAX_PREVIEW_SIDE,
    ({ width, height }) => ({ scale: Math.min(1, 720 / Math.max(width, height)) }),
    { priority: 'background' },
  )
  // Keep the live sheet if a capture would be clipped.
  if (incomplete || Math.max(laidOut.width, laidOut.height) > MAX_PREVIEW_SIDE) return
  const { default: sharp } = await import('sharp')
  const webp = await sharp(image).webp({ quality: 88 }).toBuffer()
  await putObject(key, webp, 'image/webp')
}

/** The first viewer gets the live sheet while its thumbnail is saved. Read only
 * after the usual canvas or library access check. Never accept a storage key
 * from a client or redirect a private card to a public image URL. */
export async function componentThumbnail(canvasId: string, def: ComponentDef, userId?: string) {
  // Rendering mints instance IDs. Make them repeatable for this isolated document.
  // The sheet includes nested markup, styles, tokens and fonts. A dependency may
  // change independently of the revision of the outer component.
  const sheet = withIdStream('component-card-v1', () => previewDocument(canvasId, def))
  const digest = createHash('sha256')
    .update(JSON.stringify([canvasId, def.id, def.rev, sheet.width, sheet.height]))
    .update(sheet.html)
    .digest('hex')
  const key = `render/component_v1_${digest}.webp`
  if (pending.has(key)) return sheet
  try {
    const stored = await getObject(key, AbortSignal.timeout(1500))
    // A disk read concurrent with a writer in another process may see a partial file.
    if (
      stored &&
      stored.length >= 12 &&
      stored.readUInt32LE(4) + 8 === stored.length &&
      stored.toString('ascii', 8, 12) === 'WEBP'
    )
      return { image: 'data:image/webp;base64,' + stored.toString('base64') }
  } catch (error) {
    console.warn('[component preview] read failed', error)
    return sheet
  }
  if (
    userId &&
    !pending.has(key) &&
    pending.size < MAX_PENDING &&
    !budget.retryAfter(userId) &&
    retries.take(key) &&
    budget.take(userId)
  ) {
    pending.add(key)
    void save(key, previewFrame(canvasId, def, sheet))
      .catch((error: unknown) => console.warn('[component preview] capture failed', error))
      .finally(() => pending.delete(key))
  }
  return sheet
}
