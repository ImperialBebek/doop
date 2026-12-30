import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import { useCamera } from '../../lib/camera'
import { CanvasViews } from '../../lib/canvasViews'
import { editorViews } from '../../lib/editorSession'
import { useStore } from '../../lib/store'

/** Keeps the camera each page was left at. `cameraPageRef` is the page the camera has been placed on:
 *  null from a page switch until something places it. */
export function usePageCamera(ref: RefObject<HTMLDivElement | null>, canvasId: string | undefined) {
  const pageCameras = useMemo(() => (canvasId && editorViews(canvasId)) || new CanvasViews(), [canvasId])
  const cameraPageRef = useRef<string | null>(null)

  /* Keep storage off the gesture path. Leaving the page, closing the tab or
     starting a follow can happen before the last move has settled. */
  useLayoutEffect(() => {
    let pendingSave = 0
    const stage = ref.current
    function save(state = useStore.getState()) {
      window.clearTimeout(pendingSave)
      const page = state.activePageId
      if (!stage || !page || page !== cameraPageRef.current || state.following || state.canvas?.id !== canvasId) return
      const { source, viewport } = useCamera.getState()
      if (source !== 'local') return
      pageCameras.save(page, viewport, { width: stage.clientWidth, height: stage.clientHeight })
    }
    const flush = () => save()
    const onVisibility = () => {
      if (document.hidden) flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibility)
    const unsub = useStore.subscribe((s, prev) => {
      const left = s.canvas?.id !== prev.canvas?.id || s.activePageId !== prev.activePageId
      /* The outgoing camera is still in the store until setActivePage returns. */
      if (left || (s.following && !prev.following)) save(prev)
      if (left) cameraPageRef.current = null
    })
    const unsubCamera = useCamera.subscribe(({ source }) => {
      window.clearTimeout(pendingSave)
      if (source === 'local') pendingSave = window.setTimeout(flush, 300)
    })
    return () => {
      flush()
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibility)
      unsub()
      unsubCamera()
    }
  }, [ref, canvasId, pageCameras])

  const savedCamera = useCallback(
    (pageId: string) => {
      const el = ref.current
      return el ? pageCameras.get(pageId, { width: el.clientWidth, height: el.clientHeight }) : undefined
    },
    [ref, pageCameras],
  )
  return { cameraPageRef, savedCamera }
}

export type PageCamera = ReturnType<typeof usePageCamera>
