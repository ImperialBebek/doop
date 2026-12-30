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
 * Everything behind GET /i/<frameId>.<ext> except HTTP: the in-process
 * image cache, the render rate limit, and the dispatch between the three
 * ways an image can be produced (persisted thumbnail, preview render,
 * full-size render). The route stays thin — params, auth callback,
 * headers — and this module stays testable without a server.
 *
 * Freshness model, one layer per lifetime:
 *  - imgCache: per-process, ~minutes. Holds the render *promise*, not the
 *    buffer, so concurrent requests for the same key share one render.
 *    May serve a just-revalidated thumb's previous bytes for up to
 *    IMG_CACHE_MS — accepted, previews only claim minutes-freshness.
 *  - thumbs (previews only): persisted across deploys, stale-while-
 *    revalidate. See thumbs.ts.
 *  - a full-size render is cached here alone, unless browsers are sent to the
 *    bucket for bytes (storage.redirectsOn): then a whole-frame render rests in
 *    the bucket under `render/`, the cache keeps its key in place of its bytes,
 *    and `/i/` answers with a redirect. A canvas of twenty frames that each
 *    embed the same six frame images asks for every one twenty times (sandboxed
 *    frames share no browser cache), and this process is not what sends them.
 *    Public links can find today's version in the bucket even
 *    across restarts. A lifecycle rule expires the files independently.
 */

/* `stamp`: the frame's own version and what its canvas supplied to the render
   (styleVersion.ts), so a change to a token it names or to a component it uses, which
   writes no frame, still retires the image, and a change to anything else does not */
const imgCache = new Map<string, { image: Promise<Rendered>; stamp: RenderStamp; at: number }>()

/** A finished image: its bytes, or the storage key they rest under (`render/…`). */
type Rendered = { buf: Buffer } | { stored: string }
const IMG_CACHE_MS = 5 * 60_000
const IMG_CACHE_MAX = 200

/* Renders boot Chromium pages; cached serves and persisted-thumb serves are
   cheap and never metered. The budget is per IP because its purpose is
   anonymous hotlink abuse — authenticated users bypass it (verified by the
   caller, and only checked when the budget is actually exhausted). */
const renders = rateLimiter({ limit: env.PREVIEW_RENDERS_PER_MIN, windowMs: 60_000 })

export interface ImageRequest {
  ext: 'png' | 'jpg'
  /** output density, already parsed and fitted (shared/exportScale.ts) */
  scale: number
  quality: number
  /** dashboard-card variant: small, clipped, jpeg, persisted. Only
   *  meaningful for jpg — a png?preview would serve jpeg bytes under an
   *  image/png content-type, so the flag is ignored there. */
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

  /* previews first try the persisted thumbnail: survives redeploys, serves
     instantly even when stale (thumbs revalidates in the background), and
     costs no Chromium boot — so it isn't metered either */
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

/** Where a whole-frame render is kept: in the bucket when browsers are sent there for it, so
 *  the cache holds a key and no bytes; here otherwise, and when the bucket would not take it. */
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

/**
 * The picture an agent looks at (MCP `get_frame_screenshot`, the resident's `screenshot_frame`): a
 * JPEG, a capture taking half the time of a PNG and a third of its bytes on the remote browser. A
 * frame with no background of its own is drawn on white, as the page is.
 *
 * It is the image `/i/<id>.jpg?scale=…&quality=90&card` serves and lives in the same cache under the
 * same key, so a frame nobody changed is not rendered again, a burst of calls is one render, and
 * the agent app's preview card, which loads that URL right after the tool answers from a
 * cookie-less sandbox iframe (anonymous, so metered), is a cached serve. Not metered itself: the
 * caller is an agent with access to the frame, not an IP.
 *
 * `frame` carries its HTML. `maxHeight` cuts a taller frame to its top, as an image of its own.
 */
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
  /* kept here, not in the bucket: the card that loads it is served from this origin, and most
     screenshots are never asked for again. Nothing is awaited between finding the cache without
     the image and this, so a burst of one image is one render, and the stamp is the frame as it
     was handed over: an edit landing while Chromium renders leaves this image under the older
     version, never the newer one for the next five minutes */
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
  /* the object is gone (expired, deleted): the entry naming it is replaced by a render kept here,
     for the calls that found it with this one, the next screenshot and the card, which would
     otherwise answer 500. The first call back from the bucket begins it; the rest find it */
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

/** One render off this IP's budget for the minute, or false when it has none left. It answers at
 *  once: awaited, it let every request of a burst past the empty cache to a render of its own. */
function takeRenderBudget(ip: string): boolean {
  return renders.take(ip)
}

/** The image in the cache for `key`, if it is still what the frame renders to and not too old. */
function cachedImage(frame: Frame, key: string): Promise<Rendered> | null {
  const cached = imgCache.get(key)
  return cached && stampCurrent(frame, cached.stamp) && Date.now() - cached.at < IMG_CACHE_MS ? cached.image : null
}

/* lazy so dev never pays for puppeteer-core until the first render;
   single-flight because concurrent import() of one module can serialize */
let screenshot: Promise<typeof import('./screenshot.ts')> | undefined
const loadScreenshot = () => (screenshot ??= import('./screenshot.ts'))
