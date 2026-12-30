import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { Frame } from '../../shared/types'
import { iframeBleed } from '../lib/frameBleed'
import { useCamera } from '../lib/camera'
import { FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY, layoutZoomFor, MAX_ZOOM } from '../lib/layoutZoom'
import { releaseFrameDensity, setFrameDensity } from '../lib/visibleFrameZoom'

/*
 * Stationary off-screen frames avoid camera updates. Use moveBefore to preserve live documents. Keep the parking
 * area clipped inside the viewport because Chrome can discard iframe contents outside it.
 */

type Camera = { x: number; y: number; zoom: number }
type Size = { width: number; height: number }

const CAN_PARK = typeof Element !== 'undefined' && 'moveBefore' in Element.prototype

type ParkedFrame = { iframe: HTMLIFrameElement; box: HTMLElement | null }
const parked = new WeakMap<HTMLElement, ParkedFrame>()

function parkFrame(home: HTMLElement, iframe: HTMLIFrameElement, into: HTMLElement): ParkedFrame {
  const holder = document.createElement('div')
  holder.className = 'absolute left-0 top-0'
  into.append(holder)
  releaseFrameDensity(iframe, 'parked')
  holder.moveBefore(iframe, null)
  const entry = { iframe, box: home.closest<HTMLElement>('[data-frame-box]') }
  parked.set(home, entry)
  return entry
}

/** Return the iframe before React removes its parent or it can survive in the parking area. */
export function unpark(home: HTMLElement | null): void {
  const entry = home && parked.get(home)
  if (!home || !entry) return
  parked.delete(home)
  const { iframe, box } = entry
  const holder = iframe.parentElement
  box?.style.removeProperty('display')
  if (home.isConnected) home.moveBefore(iframe, null)
  holder?.remove()
}

/** Account for paint outside the frame when deciding whether it has left the stage. */
export function farOffscreen(
  frame: Pick<Frame, 'x' | 'y' | 'width' | 'height' | 'rotation'>,
  vp: Camera,
  stage: Size,
  bleed = 0,
  reach = 1,
): boolean {
  /* a turned frame covers its turned box's bounds, about the same centre */
  const turn = ((frame.rotation ?? 0) * Math.PI) / 180
  const cos = Math.abs(Math.cos(turn))
  const sin = Math.abs(Math.sin(turn))
  const width = frame.width + 2 * bleed
  const height = frame.height + 2 * bleed
  const halfW = ((width * cos + height * sin) / 2) * vp.zoom
  const halfH = ((width * sin + height * cos) / 2) * vp.zoom
  const cx = vp.x + (frame.x + frame.width / 2) * vp.zoom
  const cy = vp.y + (frame.y + frame.height / 2) * vp.zoom
  return (
    cx + halfW < -reach * stage.width ||
    cx - halfW > (1 + reach) * stage.width ||
    cy + halfH < -reach * stage.height ||
    cy - halfH > (1 + reach) * stage.height
  )
}

export function useParkedFrames(
  stageRef: RefObject<HTMLElement | null>,
  worldRef: RefObject<HTMLElement | null>,
  parkRef: RefObject<HTMLElement | null>,
  onVisibilityChange: () => void,
): (frames: readonly Frame[]) => void {
  const update = useRef(() => {})
  const drawn = useRef<readonly Frame[]>([])
  useLayoutEffect(() => {
    const stage = stageRef.current
    const world = worldRef.current
    const park = parkRef.current
    if (!stage || !world || !park) return
    if (!CAN_PARK && !FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY) return
    const placed = new WeakSet<HTMLIFrameElement>()
    /* out of reach of Tab and of screen readers: a parked frame is nowhere to be seen (React 18 does not know the
       attribute) */
    park.inert = true
    let size: Size = { width: stage.clientWidth, height: stage.clientHeight }
    let byId = new Map<string, Frame>()
    let indexed: readonly Frame[] | undefined
    update.current = () => {
      const framesChanged = drawn.current !== indexed
      if (framesChanged) {
        indexed = drawn.current
        byId = new Map(indexed.map((f) => [f.id, f]))
      }
      const vp = useCamera.getState().viewport
      for (const home of world.querySelectorAll<HTMLElement>('[data-frame-home]')) {
        const frame = byId.get(home.dataset.frameHome ?? '')
        const away = parked.get(home)
        const iframe = away?.iframe ?? home.querySelector('iframe')
        if (!frame || !iframe) continue
        const first = framesChanged && FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY && !placed.has(iframe)
        if (first) placed.add(iframe)
        if (!CAN_PARK && !first) continue
        const bleed = iframeBleed(iframe)
        const far = farOffscreen(frame, vp, size, bleed)
        if (far || farOffscreen(frame, vp, size, bleed, 0)) {
          if (!CAN_PARK) continue
          const { box } = away ?? parkFrame(home, iframe, park)
          const display = far ? 'none' : ''
          if (box && box.style.display !== display) box.style.display = display
        } else if (first && vp.zoom > 1) {
          // A new document has no previous pixels to preserve. Start it sharp
          // so a delayed stage capture cannot swallow the next drawing press.
          setFrameDensity(iframe, layoutZoomFor(vp.zoom, MAX_ZOOM))
        } else if (away) unpark(home)
        else releaseFrameDensity(iframe, vp.zoom)
      }
    }
    update.current()
    const unsub = useCamera.subscribe(({ viewport }, prev) => {
      if (CAN_PARK) return update.current()
      // Older Chromium can still drop the high density on a deep zoom out.
      if (viewport.zoom >= prev.viewport.zoom) return
      for (const frame of world.querySelectorAll<HTMLIFrameElement>('[data-frame-home] > iframe')) {
        releaseFrameDensity(frame, viewport.zoom)
      }
    })
    const resize = new ResizeObserver(() => {
      size = { width: stage.clientWidth, height: stage.clientHeight }
      update.current()
    })
    resize.observe(stage)
    return () => {
      unsub()
      resize.disconnect()
      update.current = () => {}
    }
  }, [stageRef, worldRef, parkRef])
  return useCallback(
    (frames: readonly Frame[]) => {
      drawn.current = frames
      update.current()
      // A frame can enter the viewport without a camera move.
      onVisibilityChange()
    },
    [onVisibilityChange],
  )
}
