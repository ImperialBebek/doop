import { useCallback, useEffect, type RefObject } from 'react'
import { useCamera } from '../../lib/camera'
import { MAX_ZOOM, MIN_ZOOM } from '../../lib/layoutZoom'
import { useStore } from '../../lib/store'
import { onViewCommand } from '../../lib/viewMenu'
import type { StageFit } from './useStageFit'

const ZOOM_STEP = 1.25

/* zoom to an absolute level pivoting on the view center — the world point in
   the middle of the stage stays in the middle */
function zoomCentered(el: HTMLElement, next: number) {
  const cx = el.clientWidth / 2
  const cy = el.clientHeight / 2
  const vp = useCamera.getState().viewport
  const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next))
  const scale = zoom / vp.zoom
  useStore.getState().setViewport({
    x: cx - (cx - vp.x) * scale,
    y: cy - (cy - vp.y) * scale,
    zoom,
  })
}

/** The zoom pill's steps and levels, which the desktop app's View menu runs too. */
export function useZoomCommands(
  ref: RefObject<HTMLDivElement | null>,
  { fit, fitSelection }: Pick<StageFit, 'fit' | 'fitSelection'>,
) {
  const zoomTo = useCallback(
    (zoom: number) => {
      if (ref.current) zoomCentered(ref.current, zoom)
    },
    [ref],
  )
  const zoomIn = useCallback(() => zoomTo(useCamera.getState().viewport.zoom * ZOOM_STEP), [zoomTo])
  const zoomOut = useCallback(() => zoomTo(useCamera.getState().viewport.zoom / ZOOM_STEP), [zoomTo])
  useEffect(
    () =>
      onViewCommand((command) => {
        if (command === 'zoom-in') zoomIn()
        else if (command === 'zoom-out') zoomOut()
        else if (command === 'zoom-reset') zoomTo(1)
        else if (command === 'zoom-fit') fit()
        else if (command === 'zoom-selection') fitSelection()
      }),
    [zoomIn, zoomOut, zoomTo, fit, fitSelection],
  )
  return { zoomIn, zoomOut, zoomTo }
}
