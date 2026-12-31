import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useParkedFrames } from '../../hooks/use-parked-frames'
import { useCamera, type Viewport } from '../../lib/camera'
import { FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY, layoutZoomFor, MAX_ZOOM } from '../../lib/layoutZoom'
import { useStore } from '../../lib/store'
import { visibleFrameZoom } from '../../lib/visibleFrameZoom'

/* Chromium leaves k at 1 and sharpens each visible iframe independently.
   Elsewhere the world takes the settled camera zoom k, and its
   transform carries only what the camera has moved since. WebKit rasterizes a
   composited layer at its CSS size and stretches it under a scale transform,
   so a world scaled by its transform alone went soft in the desktop app past
   100%. The element's own zoom also scales its translate, hence the /k. */
function worldTransform(vp: Viewport, k: number): string {
  return `translate(${vp.x / k}px, ${vp.y / k}px) scale(${vp.zoom / k})`
}

const MIN_FRAME_NAME_ZOOM = 0.25
const PIXEL_GRID_FROM = 3
const PIXEL_GRID_FULL = 5

function pixelGridOpacity(zoom: number): number {
  return Math.min(1, Math.max(0, (zoom - PIXEL_GRID_FROM) / (PIXEL_GRID_FULL - PIXEL_GRID_FROM)))
}

/** Shows the camera: writes it straight to the elements the returned refs go on, so that a pan or
 *  zoom step renders nothing, and sharpens the frames once a zoom has settled. */
export function useCameraPaint(ref: RefObject<HTMLDivElement | null>, canvasId: string | undefined) {
  const worldRef = useRef<HTMLDivElement>(null)
  /* where offscreen iframes wait, out of the camera's way */
  const parkRef = useRef<HTMLDivElement>(null)
  const pixelGridRef = useRef<HTMLDivElement>(null)
  const zoomLabelRef = useRef<HTMLSpanElement>(null)
  const [labelLayer, setLabelLayer] = useState<HTMLDivElement | null>(null)
  /* the same element for the camera writes, which run outside React */
  const labelLayerRef = useRef<HTMLDivElement | null>(null)
  const bindLabelLayer = useCallback((el: HTMLDivElement | null) => {
    labelLayerRef.current = el
    setLabelLayer(el)
  }, [])
  /* Defer layout zoom until the gesture settles. Below 1× the existing raster is already sharp enough. */
  const [layoutZoom, setLayoutZoom] = useState(1)
  const layoutZoomRef = useRef(1)
  const frameZoom = useMemo(() => visibleFrameZoom(), [])
  const settleTimer = useRef(0)
  const scheduleZoom = useCallback(() => {
    const zoom = useCamera.getState().viewport.zoom
    if (FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY) {
      if (ref.current && worldRef.current) frameZoom.schedule(ref.current, worldRef.current, zoom, 'camera')
      return
    }
    window.clearTimeout(settleTimer.current)
    settleTimer.current = window.setTimeout(() => setLayoutZoom(layoutZoomFor(zoom, MAX_ZOOM)), 250)
  }, [ref, frameZoom])
  const refreshZoom = useCallback(() => {
    if (FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY && ref.current && worldRef.current) {
      frameZoom.schedule(ref.current, worldRef.current, useCamera.getState().viewport.zoom, 'frames')
    }
  }, [ref, frameZoom])

  /* Update transforms directly to avoid React work on every camera step. */
  useLayoutEffect(() => {
    let appliedZoom = 0
    function apply(vp: Viewport) {
      const world = worldRef.current
      const stage = ref.current
      if (!world || !stage) return
      world.style.transform = worldTransform(vp, layoutZoomRef.current)
      /* a custom property inherits into every frame's chrome, so writing one
         on the stage restyles all of it: --zoom only when a zoom changed it */
      if (vp.zoom !== appliedZoom) {
        stage.style.setProperty('--zoom', String(vp.zoom))
        stage.toggleAttribute('data-hide-frame-names', vp.zoom < MIN_FRAME_NAME_ZOOM)
        appliedZoom = vp.zoom
      }
      /* Move the shared label layer once per pan instead of updating each label. */
      labelLayerRef.current?.style.setProperty('--vx', `${vp.x}px`)
      labelLayerRef.current?.style.setProperty('--vy', `${vp.y}px`)
      const pixels = pixelGridRef.current
      if (pixels) {
        const opacity = useStore.getState().viewOptions.pixelGrid ? pixelGridOpacity(vp.zoom) : 0
        pixels.hidden = opacity === 0
        pixels.style.opacity = String(opacity)
        /* the frames' own grids read the same fade */
        stage.style.setProperty('--pixel-grid', String(opacity))
        pixels.style.backgroundSize = `${vp.zoom}px ${vp.zoom}px`
        const px = (((vp.x % vp.zoom) + vp.zoom) % vp.zoom) - vp.zoom
        const py = (((vp.y % vp.zoom) + vp.zoom) % vp.zoom) - vp.zoom
        pixels.style.transform = `translate(${px}px, ${py}px)`
      }
      /* only on a change: rewriting the text replaces its node on every pan
         tick, and a node inserted anywhere re-runs `body:has(…)` rules */
      const zoomText = `${Math.round(vp.zoom * 100)}%`
      if (zoomLabelRef.current && zoomLabelRef.current.textContent !== zoomText)
        zoomLabelRef.current.textContent = zoomText
    }
    apply(useCamera.getState().viewport)
    const unsub = useStore.subscribe((s, prev) => {
      if (s.viewOptions.pixelGrid !== prev.viewOptions.pixelGrid) apply(useCamera.getState().viewport)
    })
    const unsubCamera = useCamera.subscribe(({ viewport }, { viewport: previous }) => {
      apply(viewport)
      // More wheel ticks at the zoom limit do not move the camera.
      if (viewport.zoom !== previous.zoom || viewport.x !== previous.x || viewport.y !== previous.y) scheduleZoom()
    })
    return () => {
      unsub()
      unsubCamera()
      window.clearTimeout(settleTimer.current)
      frameZoom.cancel()
    }
  }, [ref, frameZoom, scheduleZoom, canvasId])

  const framesDrawn = useParkedFrames(ref, worldRef, parkRef, refreshZoom)

  /* a new layout zoom lands in the same commit as the frames' counter-zoom
     (FrameView), so no paint sees one without the other */
  useLayoutEffect(() => {
    layoutZoomRef.current = layoutZoom
    const world = worldRef.current
    if (!world) return
    /* Suppress transitions during layout zoom to avoid animating between different coordinate systems. */
    world.dataset.rezoom = ''
    world.style.zoom = String(layoutZoom)
    world.style.transform = worldTransform(useCamera.getState().viewport, layoutZoom)
    void world.offsetWidth
    delete world.dataset.rezoom
  }, [layoutZoom])

  // Resizing can reveal frames at the same zoom, even when parking is unavailable.
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(scheduleZoom)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, scheduleZoom])

  return { worldRef, parkRef, pixelGridRef, zoomLabelRef, labelLayer, bindLabelLayer, layoutZoom, framesDrawn }
}
