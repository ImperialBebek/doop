import { useLayoutEffect, type RefObject } from 'react'
import { useCamera } from '../../lib/camera'
import { useStore } from '../../lib/store'
import type { PageCamera } from './usePageCamera'
import type { StageFit } from './useStageFit'

const DURATION_MS = 700
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)

/** Glides the camera to what the store asks for: a frame fitted with padding, or a bare world
 *  point centred at the zoom we already have (a peer's cursor). */
export function useFlyTo(
  ref: RefObject<HTMLDivElement | null>,
  fitView: StageFit['fitView'],
  cameraPageRef: PageCamera['cameraPageRef'],
  insetsRef: StageFit['insetsRef'],
) {
  const flyTo = useStore((s) => s.flyTo)
  useLayoutEffect(() => {
    const el = ref.current
    if (!flyTo || !el) return
    const { canvas, activePageId, setViewport } = useStore.getState()
    const from = useCamera.getState().viewport
    let target = from
    if ('point' in flyTo) {
      target = {
        x: el.clientWidth / 2 - flyTo.point.x * from.zoom,
        y: el.clientHeight / 2 - flyTo.point.y * from.zoom,
        zoom: from.zoom,
      }
    } else if ('section' in flyTo) {
      cameraPageRef.current = activePageId
      if (flyTo.reveal) {
        const { x, y, width, height } = flyTo.section
        const { left, top, right, bottom } = insetsRef.current
        const screenX = from.x + x * from.zoom
        const screenY = from.y + y * from.zoom
        if (
          screenX < left + 8 ||
          screenY < top + 40 ||
          screenX + width * from.zoom > el.clientWidth - right - 8 ||
          screenY + height * from.zoom > el.clientHeight - bottom - 8
        ) {
          const after = fitView(el, flyTo.section, from.zoom)
          if (typeof flyTo.reveal === 'function') flyTo.reveal(from, after)
          setViewport(after)
        }
        return
      }
      target = fitView(el, flyTo.section, 1.25)
    } else {
      /* the frame's box, even while its page's HTML is on its way */
      const frame = canvas?.frames.find((f) => f.id === flyTo.frameId)
      if (!frame) return
      target = fitView(el, frame, 1)
      /* the page it flies to is focused on the frame: fitting the whole page when
         it arrives would take the camera off it */
      cameraPageRef.current = activePageId
    }
    const start = performance.now()
    let raf = requestAnimationFrame(function step(now: number) {
      const k = ease(Math.min(1, (now - start) / DURATION_MS))
      setViewport({
        x: from.x + (target.x - from.x) * k,
        y: from.y + (target.y - from.y) * k,
        zoom: from.zoom + (target.zoom - from.zoom) * k,
      })
      if (now - start < DURATION_MS) raf = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(raf)
  }, [flyTo, ref, fitView, cameraPageRef, insetsRef])
}
