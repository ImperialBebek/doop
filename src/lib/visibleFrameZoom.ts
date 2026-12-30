import { askFrameWindow } from './frameBridge'
import { zoomPreview } from './frameRaster'
import { layoutZoomFor, MAX_ZOOM } from './layoutZoom'

// A snapshot is optional. If two fresh animation ticks take too long,
// change the density directly instead of waiting on a busy renderer.
const READY_TIMEOUT_MS = 150
const DEEP_ZOOM = 4
// A recent animation callback doesn't mean the compositor has the new tiles.
// A slow photo frame can take a second. This only limits the backing layer's
// lifetime, never how long the user waits for the live iframe.
const PREVIEW_LIFETIME_MS = 2000

/* Chromium may only have tiles for a small part of a magnified iframe. Keep
   one small rendering of the main visible document ready, outside the DOM.
   On a deep zoom out it goes UNDER the iframe, so live pixels always win. */
type Preview = { controller: AbortController; canvas: HTMLCanvasElement | null; cleanup?: number }
const previews = new WeakMap<HTMLIFrameElement, Preview>()

export function discardZoomPreview(frame: HTMLIFrameElement) {
  const preview = previews.get(frame)
  if (!preview) return
  previews.delete(frame)
  window.clearTimeout(preview.cleanup)
  preview.controller.abort()
  preview.canvas?.remove()
}

function prepareZoomPreview(frame: HTMLIFrameElement) {
  const id = frame.parentElement?.dataset.frameHome
  if (!id) return
  const existing = previews.get(frame)
  if (existing) {
    window.clearTimeout(existing.cleanup)
    existing.cleanup = undefined
    existing.canvas?.remove()
    return
  }
  const preview: Preview = { controller: new AbortController(), canvas: null }
  previews.set(frame, preview)
  const signal = AbortSignal.any([preview.controller.signal, AbortSignal.timeout(2000)])
  const width = parseFloat(frame.style.width)
  const height = parseFloat(frame.style.height)
  // An unreadable document still zooms normally.
  void zoomPreview(id, width, height, signal)
    .catch(() => null)
    .then((canvas) => {
      if (previews.get(frame) !== preview) return
      if (!canvas || signal.aborted) return discardZoomPreview(frame)
      canvas.className = 'pointer-events-none absolute inset-0 size-full'
      canvas.setAttribute('aria-hidden', 'true')
      preview.canvas = canvas
      // A fast reversal can land while the preview is finishing.
      if (preview.cleanup !== undefined) frame.before(canvas)
    })
}

function showZoomPreview(frame: HTMLIFrameElement) {
  const preview = previews.get(frame)
  if (!preview || preview.cleanup !== undefined) return
  if (preview.canvas) frame.before(preview.canvas)
  preview.cleanup = window.setTimeout(() => discardZoomPreview(frame), PREVIEW_LIFETIME_MS)
}

/* Scoped transitions are available in newer Chromium. A document transition
   would capture unrelated panels and take the whole editor out of hit testing. */
type Stage = HTMLElement & Partial<Pick<Document, 'startViewTransition'>>

/** Chromium passes an iframe's own CSS zoom into its document as pixel
 *  density. Scale the box back around its top left to keep its place in the
 *  world. */
export function setFrameDensity(frame: HTMLIFrameElement, density: number) {
  frame.style.zoom = String(density)
  frame.style.transform = density === 1 ? '' : `scale(${1 / density})`
}

/** A zoomed-in document only has pixels for the exposed part of the frame.
 * Let Chrome draw the full frame during a deep zoom out, before the
 * camera settles. Parked documents need only the base density. */
export function releaseFrameDensity(frame: HTMLIFrameElement, zoom: number | 'parked') {
  const density = Number(frame.style.zoom)
  // Keep normal zoom steps sharp. At four times the required density Chrome
  // would be drawing sixteen times the pixels for the newly exposed area.
  if (zoom === 'parked') discardZoomPreview(frame)
  if (density > 1 && (zoom === 'parked' || density >= DEEP_ZOOM * Math.max(1, zoom))) setFrameDensity(frame, 1)
}

/** One pending change per stage. A camera move invalidates both late replies
 *  from the old viewport and callbacks from a skipped transition. */
export function visibleFrameZoom() {
  let generation = 0
  let main: HTMLIFrameElement | undefined
  let prepareTimer = 0
  let settleTimer = 0
  let redraw = false
  let active: { stage: Stage; swap: ViewTransition } | undefined

  function cancel() {
    generation++
    window.clearTimeout(prepareTimer)
    window.clearTimeout(settleTimer)
    settleTimer = 0
    if (active) {
      active.swap.skipTransition()
      active.stage.style.viewTransitionName = ''
    }
    active = undefined
  }

  function schedule(stage: Stage, world: HTMLElement, zoom: number, reason: 'camera' | 'frames') {
    if (reason === 'camera') cancel()
    else if (settleTimer) {
      // Background batches must not restart the timer or cancel the change
      // while we wait for a reply. Recheck frames that arrive during it.
      redraw = true
      return
    }
    preview(stage, world, zoom)
    redraw = false
    const current = generation
    // At high magnification the stretched pixels are particularly visible.
    // Leave enough time to coalesce successive steps of a pinch. A page
    // still out of sight (usePageCover) is to appear sharp.
    const rest = zoom >= DEEP_ZOOM ? 50 : 250
    settleTimer = window.setTimeout(
      () => {
        void settle(stage, world, layoutZoomFor(zoom, MAX_ZOOM)).finally(() => {
          if (current !== generation) return
          settleTimer = 0
          if (redraw) schedule(stage, world, zoom, 'frames')
        })
      },
      stage.inert ? 0 : rest,
    )
  }

  function preview(stage: HTMLElement, world: HTMLElement, zoom: number) {
    if (main && !main.isConnected) main = undefined
    if (zoom <= 1 && main) showZoomPreview(main)
    if (zoom < DEEP_ZOOM) return

    // Start the first preview as soon as the camera step finishes. Only
    // reconsider which frame to use after a pause in a magnified pan.
    const delay = main && previews.has(main) ? 50 : 0
    prepareTimer = window.setTimeout(() => {
      const bounds = stage.getBoundingClientRect()
      let candidate: HTMLIFrameElement | undefined
      let largest = 0
      for (const frame of world.querySelectorAll<HTMLIFrameElement>(
        '[data-frame-home] > iframe:not([data-standalone])',
      )) {
        const r = frame.getBoundingClientRect()
        const w = Math.min(bounds.right, r.right) - Math.max(bounds.left, r.left)
        const h = Math.min(bounds.bottom, r.bottom) - Math.max(bounds.top, r.top)
        if (w <= 0 || h <= 0 || w * h < largest) continue
        candidate = frame
        largest = w * h
      }
      if (main && main !== candidate) discardZoomPreview(main)
      main = candidate
      if (main) prepareZoomPreview(main)
    }, delay)
  }

  /** Until the old pixels are captured Chromium finds nothing inside the stage, and at times not the stage either: a
   *  press on a frame would be one on the empty canvas, or on what is around it. It ends the swap instead, and goes to
   *  what is under it. */
  function passOn(press: PointerEvent) {
    if (!active || !(press.target instanceof Node && press.target.contains(active.stage))) return
    active.swap.skipTransition()
    const under = document.elementFromPoint(press.clientX, press.clientY)
    if (!under || under === press.target || !active.stage.contains(under)) return
    press.stopImmediatePropagation()
    if (!under.dispatchEvent(new PointerEvent(press.type, press))) press.preventDefault()
  }

  async function settle(stage: Stage, world: HTMLElement, density: number) {
    const current = generation
    const bounds = stage.getBoundingClientRect()
    const visible = [...world.querySelectorAll<HTMLIFrameElement>('[data-frame-home] > iframe')].filter((frame) => {
      if (Number(frame.style.zoom || 1) === density) return false
      const r = frame.getBoundingClientRect()
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.right > bounds.left &&
        r.left < bounds.right &&
        r.bottom > bounds.top &&
        r.top < bounds.bottom
      )
    })
    if (!visible.length) return

    function update() {
      for (const frame of visible) {
        if (world.contains(frame)) setFrameDensity(frame, density)
      }
    }
    // Out of sight there are no old pixels to keep.
    if (!stage.startViewTransition || stage.inert) return update()

    /* After a large overview Chrome can still have seconds of iframe paints
       queued. Starting a capture then can stall the editor's animation frames.
       Only ask the documents we are about to change. */
    const since = performance.timeOrigin + performance.now()
    const replies = await Promise.all(
      visible.map(async (frame) => {
        const win = frame.contentWindow
        if (!win) return null
        return askFrameWindow(win, 'doop:zoom-ready', { since, timeout: READY_TIMEOUT_MS }, READY_TIMEOUT_MS)
      }),
    )
    if (current !== generation) return
    // A throttled or unresponsive document must not block sharpening forever.
    if (replies.some((reply) => !reply)) return update()

    const swap = stage.startViewTransition(() => {
      if (current !== generation) return
      // Keep the old pixels only. The live canvas remains clickable during the hold.
      stage.style.viewTransitionName = 'none'
      update()
    })
    active = { stage, swap }
    window.addEventListener('pointerdown', passOn, true)
    void swap.ready.catch(() => {}) // a pan may skip the capture
    await swap.finished.finally(() => window.removeEventListener('pointerdown', passOn, true))
    if (active?.swap === swap) {
      stage.style.viewTransitionName = ''
      active = undefined
    }
  }
  return { schedule, cancel }
}
