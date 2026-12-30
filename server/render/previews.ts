import { env } from '../env.ts'
import type { Frame } from '../../shared/types.ts'
import { randomBytes } from 'node:crypto'
import { hasStoredRender, markStored, renderKey } from './renderStore.ts'
import * as storage from '../assets/storage.ts'
import * as thumbs from './thumbs.ts'
import { renderSource } from '../canvas/frames/unloadedFrames.ts'
import { stampRender } from '../canvas/frames/frameCompose.ts'
import { renderStamp, stampCurrent, type RenderStamp } from '../canvas/frames/styleVersion.ts'
import { rateLimiter } from '../http/rateLimit.ts'

/**
 * Cache the promise so concurrent requests share one render. Persisted thumbnails can be served stale during
 * revalidation, including until the in-memory entry expires.
 */

/* Include canvas-supplied styles because they can change without a new frame version. */
const imgCache = new Map<string, { image: Promise<Rendered>; stamp: RenderStamp; at: number }>()

/** A finished image: its bytes, or the storage key they rest under (`render/…`). */
type Rendered = { buf: Buffer } | { stored: string }
const IMG_CACHE_MS = 5 * 60_000
const IMG_CACHE_MAX = 200

/* Charge for rendering, never for a cache hit. */
const renders = rateLimiter({ limit: env.PREVIEW_RENDERS_PER_MIN, windowMs: 60_000 })

export interface ImageRequest {
  ext: 'png' | 'jpg'
  /** output density, already parsed and fitted (shared/exportScale.ts) */
  scale: number
  quality: number
  preview: boolean
  /** An agent app's preview shares the finished screenshot, separate from downloads. */
  card?: boolean
  /** Only a public image redirect may reuse today's file after a memory miss. */
  reuseStored?: boolean
  /** a layer export: the CSS selector of the element to cut the render to */
  layer?: string
  ip: string
  /** consulted only when the render budget is exhausted */
  isAuthenticated: () => Promise<boolean>
}

export type ImageResult = ({ status: 'ok' } & Rendered) | { status: 'rate-limited' }

/** May reject when the render itself fails — the caller owns the 500. */
export async function getImage(frame: Frame, req: ImageRequest): Promise<ImageResult> {
  const preview = req.preview && req.ext === 'jpg'
  /* Keep public files separate from downloads and agent checks, even in memory.
     Only a public link can tolerate a shared style from earlier today. */
  const daily = !preview && !req.layer && req.reuseStored && storage.redirectsOn()
  let key = daily
    ? renderKey(frame, req)
    : imageKey(
        frame.id,
        req.ext,
        req.scale,
        req.ext === 'jpg' ? req.quality : '',
        preview ? 'preview' : req.card ? 'card' : 'image',
        req.layer,
      )
  let pending = cachedImage(frame, key)

  if (!pending && preview) {
    const stored = await thumbs.getStored(frame)
    if (stored) {
      pending = Promise.resolve({ buf: stored })
      /* as current as the thumb is known to be; unknown after a restart */
      remember(key, pending, thumbs.stampOf(frame) ?? renderStamp(frame))
    }
  }

  if (!pending && daily) {
    const found = await hasStoredRender(key, req.ip, IMG_CACHE_MS)
    /* A frame edit or midnight can change the name while checking the bucket. */
    const current = renderKey(frame, req)
    if (found && current === key) return { status: 'ok', stored: key }
    key = current
  }

  /* while storage was read, another request for this image may have begun its render:
     look again before a render is taken off the budget, so a burst spends one */
  pending ??= cachedImage(frame, key)
  if (!pending && !takeRenderBudget(req.ip)) {
    if (!(await req.isAuthenticated())) return { status: 'rate-limited' }
    if (daily) key = renderKey(frame, req)
    pending = cachedImage(frame, key)
  }
  /* from here to `remember` nothing is awaited, so a burst of one image is one render: the first
     request to get here begins it */

  if (!pending) {
    /* what the render is supplied is known once it reads the frame's HTML: until then the
       stamp is the frame's version alone */
    const stamp = renderStamp(frame)
    pending = preview
      ? /* renders AND persists — the next cold start serves from storage */
        thumbs.create(frame, stamp).then((buf) => ({ buf }))
      : loadScreenshot().then(async ({ renderFrame }) => {
          const source = await renderSource(frame)
          stampRender(stamp, source)
          const buf = await renderFrame(source, req.scale, {
            type: req.ext === 'jpg' ? 'jpeg' : 'png',
            quality: req.quality,
            layer: req.layer,
            finishAnimations: req.card,
          })
          if (!stampCurrent(frame, stamp)) {
            if (imgCache.get(key)?.stamp === stamp) imgCache.delete(key)
            return { buf }
          }
          if (req.layer || !storage.redirectsOn()) return { buf }
          /* A late public upload must never overwrite a fresh download. */
          const stored = daily ? key : `render/${frame.id}_${randomBytes(12).toString('base64url')}.${req.ext}`
          return atRest(stored, req.ext, buf)
        })
    remember(key, pending, stamp)
  }

  return { status: 'ok', ...(await pending) }
}

async function atRest(stored: string, ext: 'png' | 'jpg', buf: Buffer): Promise<Rendered> {
  try {
    await storage.putObject(stored, buf, ext === 'jpg' ? 'image/jpeg' : 'image/png')
    markStored(stored)
    return { stored }
  } catch (error) {
    console.error(`[previews] ${stored} could not be stored, serving it from memory:`, error)
    return { buf }
  }
}

function imageKey(
  id: string,
  ext: 'png' | 'jpg',
  scale: number,
  quality: number | '',
  variant: 'preview' | 'card' | 'image',
  layer = '',
  /** the height a taller frame was cut to, when the image is not the whole frame */
  crop: number | '' = '',
): string {
  return `${id}:${ext}:${scale}:${quality}:${variant}:${crop}:${layer}`
}

/** JPEG quality of the picture an agent is shown, and of the preview card that loads the same image. */
export const SCREENSHOT_QUALITY = 90

/** Use the preview card's cache key so loading the card after an agent screenshot costs no extra render. */
export async function frameScreenshot(
  frame: Frame,
  scale: number,
  {
    maxHeight,
    delayMs,
    finishAnimations = delayMs === undefined,
  }: { maxHeight?: number; finishAnimations?: boolean; delayMs?: number } = {},
): Promise<Buffer> {
  const crop = maxHeight !== undefined && maxHeight < frame.height ? maxHeight : ''
  const key = imageKey(frame.id, 'jpg', scale, SCREENSHOT_QUALITY, 'card', '', crop)
  /* the frame object itself, not a copy: what marks a whole document goes by identity (frameCompose.ts) */
  const render = () =>
    loadScreenshot().then(({ renderFrame }) =>
      renderFrame(frame, scale, { type: 'jpeg', quality: SCREENSHOT_QUALITY, maxHeight, finishAnimations, delayMs }),
    )
  /* A natural capture is a fresh moment, never the card's cached still. */
  if (!finishAnimations || delayMs !== undefined) return render()
  /* Keep this render local because the card loads it from this origin. */
  const begin = () => {
    const rendering: Promise<Rendered> = render().then((buf) => ({ buf }))
    remember(key, rendering, stampRender(renderStamp(frame), frame))
    return rendering
  }
  const pending = cachedImage(frame, key) ?? begin()
  const image = await pending
  if ('buf' in image) return image.buf
  /* a browser asked for this image first and it rests in the bucket */
  const stored = await storage.getObject(image.stored)
  if (stored) return stored
  /* A bucket entry may expire independently of the in-memory cache. */
  const current = cachedImage(frame, key)
  const replacement = await (current && current !== pending ? current : begin())
  return 'buf' in replacement ? replacement.buf : render()
}

/** A timed capture belongs to one chat card. A public request can only
 *  retrieve its JPEG, never start a delayed render. */
export function cacheCapture(frame: Frame, buf: Buffer, stamp: RenderStamp): string {
  const id = randomBytes(16).toString('base64url')
  remember(`capture:${frame.id}:${id}`, Promise.resolve({ buf }), stamp)
  return `${env.BETTER_AUTH_URL}/i/${frame.id}.jpg?capture=${id}`
}

export async function cachedCapture(frame: Frame, id: string): Promise<Buffer | undefined> {
  const image = await cachedImage(frame, `capture:${frame.id}:${id}`)
  return image && 'buf' in image ? image.buf : undefined
}

function remember(key: string, pending: Promise<Rendered>, stamp: RenderStamp) {
  imgCache.set(key, { image: pending, stamp, at: Date.now() })
  /* a failed render must not be served for IMG_CACHE_MS — drop it so the
     next request retries */
  pending.catch(() => {
    if (imgCache.get(key)?.image === pending) imgCache.delete(key)
  })
  if (imgCache.size > IMG_CACHE_MAX) {
    const oldest = [...imgCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) imgCache.delete(oldest[0])
  }
}

function takeRenderBudget(ip: string): boolean {
  return renders.take(ip)
}

/** The image in the cache for `key`, if it is still what the frame renders to and not too old. */
function cachedImage(frame: Frame, key: string): Promise<Rendered> | null {
  const cached = imgCache.get(key)
  return cached && stampCurrent(frame, cached.stamp) && Date.now() - cached.at < IMG_CACHE_MS ? cached.image : null
}

let screenshot: Promise<typeof import('./screenshot.ts')> | undefined
const loadScreenshot = () => (screenshot ??= import('./screenshot.ts'))
