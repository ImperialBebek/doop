import { placeInHead } from '../../shared/htmlSlots.ts'
import { DEFAULT_CAPTURE_DELAY_MS } from '../lib/renderLimits.ts'
import { FONT_SETTLE_MS, MAX_FONT_ROUNDS, settleFontsInPage } from './renderFonts.ts'

/**
 * A screenshot as one HTTP request to Cloudflare Browser Run's REST endpoint
 * ("Quick Actions"), in place of a page on a browser session of ours.
 *
 * A session is billed for as long as it is open, its idle tail included, and
 * a pool of them cost five times the one browser it replaced. This endpoint
 * is billed for the browser time of the request alone (the response says how
 * much), Cloudflare runs the browsers, and it was as fast as a warm session:
 * a 1280x5400 frame at 2x in 3.2s, eight of them at once in 4.1s.
 *
 * It takes a document and returns its picture, so it serves a whole-frame
 * render only. What runs code in the page (inspection, a layer's box, fitting
 * a frame to its content) keeps a session. Its browser is on Cloudflare's
 * network, not ours, so the request guard a session page wears (publicUrl.ts)
 * has nothing to protect here. Every failure here is a reason to
 * render on a session instead, never an error for the caller: `renderFrame`
 * falls back.
 */

/** One Cloudflare account's screenshot endpoint, from the CDP URL the remote
 *  browser is configured with; null for any other provider. */
export function quickScreenshotEndpoint(remoteBrowserUrl: string | undefined): string | null {
  if (!remoteBrowserUrl) return null
  let url: URL
  try {
    url = new URL(remoteBrowserUrl)
  } catch {
    return null
  }
  const account = /^\/client\/v4\/accounts\/([0-9a-f]+)\/browser-run\/devtools\/browser\/?$/.exec(url.pathname)?.[1]
  if (url.hostname !== 'api.cloudflare.com' || !account) return null
  return `https://api.cloudflare.com/client/v4/accounts/${account}/browser-run/screenshot`
}

/** @isolated - shared by the endpoint's marker script and a session's page.evaluate.
 *  Finishing a reveal can start another in an animationend or finish handler.
 *  Bound both the chain and the wait for paint in a background tab. */
export async function finishAnimationsInPage(): Promise<void> {
  for (let pass = 0; pass < 6; pass++) {
    let finished = false
    for (const animation of document.getAnimations()) {
      if (animation.playState !== 'running' || animation.playbackRate === 0 || animation.timeline !== document.timeline)
        continue
      if (!Number.isFinite(animation.effect?.getComputedTiming().endTime)) continue
      try {
        animation.finish()
        finished = true
      } catch {
        /* Leave an animation the browser cannot finish as it is. */
      }
    }
    if (!finished) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 100)
      requestAnimationFrame(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

/** On `<html>` once the document is ready: what the endpoint waits for. */
const SETTLED_ATTRIBUTE = 'data-doop-render-settled'

/* what a session render gives a slow page before capturing what it has */
const LOAD_TIMEOUT_MS = 8000

/** `html` with a script that marks the document once it has loaded and its
 *  fonts have settled (`settleFontsInPage`, the same wait a session render
 *  does from outside the page). */
export function withSettleMarker(html: string, finishAnimations = false, delayMs = DEFAULT_CAPTURE_DELAY_MS): string {
  const mark = `document.documentElement.setAttribute(${JSON.stringify(SETTLED_ATTRIBUTE)},'')`
  const finish = finishAnimations ? `await (${finishAnimationsInPage.toString()})().catch(function(){})` : ''
  const script =
    `<script>addEventListener('load',async function(){` +
    `await (${settleFontsInPage.toString()})(${FONT_SETTLE_MS},${MAX_FONT_ROUNDS}).catch(function(){});` +
    `setTimeout(async function(){${finish};${mark}},${delayMs})})</script>`
  return placeInHead(html, script, 'end')
}

/** False for a document whose own policy may keep the marker's script from
 *  running: the endpoint would wait out its timeout for it. */
export function canCarrySettleMarker(html: string): boolean {
  return !/http-equiv\s*=\s*["']?content-security-policy/i.test(html)
}

export interface QuickShot {
  delayMs?: number
  finishAnimations?: boolean
  /** the whole document, its `<base>` included */
  html: string
  /** the viewport, in design px */
  width: number
  height: number
  scale: number
  type: 'png' | 'jpeg'
  quality?: number
  /** capture this much of the page instead of the viewport */
  clip?: { x: number; y: number; width: number; height: number }
}

export interface QuickScreenshotStatus {
  served: number
  /** requests that failed and were rendered on a session instead */
  failed: number
  inFlight: number
  /** browser time billed for, as the responses report it */
  browserMs: number
}

export interface QuickScreenshots {
  /** false while as many requests as it allows are in flight */
  hasRoom(): boolean
  capture(shot: QuickShot): Promise<Buffer>
  status(): QuickScreenshotStatus
}

export function createQuickScreenshots(options: {
  endpoint: string
  token: string
  maxAtOnce: number
  timeoutMs: number
  fetch?: typeof fetch
}): QuickScreenshots {
  const request = options.fetch ?? fetch
  let served = 0
  let failed = 0
  let inFlight = 0
  let browserMs = 0

  async function post(shot: QuickShot): Promise<Buffer> {
    const response = await request(options.endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        html: withSettleMarker(shot.html, shot.finishAnimations, shot.delayMs),
        viewport: { width: shot.width, height: shot.height, deviceScaleFactor: shot.scale },
        screenshotOptions: {
          type: shot.type,
          ...(shot.type === 'jpeg' ? { quality: shot.quality ?? 90 } : {}),
          ...(shot.clip ? { clip: shot.clip } : {}),
          ...(shot.finishAnimations && shot.clip ? { captureBeyondViewport: false } : {}),
        },
        gotoOptions: { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS },
        waitForSelector: { selector: `html[${SETTLED_ATTRIBUTE}]`, timeout: LOAD_TIMEOUT_MS + (shot.delayMs ?? 0) },
      }),
      signal: AbortSignal.timeout(options.timeoutMs),
    })
    const used = Number(response.headers.get('x-browser-ms-used'))
    if (Number.isFinite(used)) browserMs += used
    const type = response.headers.get('content-type') ?? ''
    if (!response.ok || !type.startsWith('image/')) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      throw new Error(`the screenshot endpoint answered ${response.status}: ${detail}`)
    }
    const image = Buffer.from(await response.arrayBuffer())
    if (!image.length) throw new Error('the screenshot endpoint answered with no image')
    return image
  }

  return {
    hasRoom: () => inFlight < options.maxAtOnce,
    async capture(shot) {
      inFlight++
      try {
        const image = await post(shot)
        served++
        return image
      } catch (error) {
        failed++
        throw error
      } finally {
        inFlight--
      }
    },
    status: () => ({ served, failed, inFlight, browserMs: Math.round(browserMs) }),
  }
}
