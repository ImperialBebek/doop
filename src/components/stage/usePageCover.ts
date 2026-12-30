import { useLayoutEffect, useState, type RefObject } from 'react'
import { farOffscreen } from '../../hooks/use-parked-frames'
import { useCamera } from '../../lib/camera'
import { editorSession } from '../../lib/editorSession'
import { requestFrame } from '../../lib/frameBridge'
import { currentPageCanvas } from '../../lib/pages'
import { useStore } from '../../lib/store'

/* A page of very many designs, or one whose HTML does not come, must not stay out of sight. */
const LIMIT_MS = 8000

function framesInView(stage: HTMLElement) {
  const { viewport } = useCamera.getState()
  const size = { width: stage.clientWidth, height: stage.clientHeight }
  return (currentPageCanvas()?.frames ?? []).filter((f) => !f.hidden && !farOffscreen(f, viewport, size, 0, 0))
}

/** Is the page that opens still to be kept out of sight? Until the designs in view are drawn, so that they appear
 *  together. Frames out of view come in behind it. A rejoin of the page on screen covers nothing.
 *
 *  Call it after the effect that places the camera on the page. */
export function usePageCover(stageRef: RefObject<HTMLElement | null>, pageLoading: boolean): boolean {
  const page = useStore((s) => s.canvas && `${s.canvas.id}/${s.activePageId}`)
  /* of this visit: leaving a page takes its designs down, so coming back waits for them again */
  const [visit, setVisit] = useState({ page, opened: false })
  if (visit.page !== page) setVisit({ page, opened: false })
  const { opened } = visit
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || pageLoading || opened) return
    let left = false
    let next = 0
    const drawn = new Set<string>()
    const open = () => setVisit({ page, opened: true })
    const limit = window.setTimeout(open, LIMIT_MS)

    /* again after each answer: the zoom controls work meanwhile, and can bring more designs into view */
    function check() {
      if (left) return
      const { pendingFrames } = useStore.getState()
      const { startingFrames } = editorSession()
      const frames = framesInView(stage!).filter((f) => !drawn.has(f.id))
      if (!frames.length) return open()
      if (frames.some((f) => (pendingFrames[f.id] && !f.html) || startingFrames.has(f.id))) {
        next = requestAnimationFrame(check)
        return
      }
      const asked = frames.map(async (f) => {
        await requestFrame(f.id, 'doop:painted', {}, { timeout: LIMIT_MS })
        drawn.add(f.id)
      })
      void Promise.all(asked).then(check)
    }
    check()
    return () => {
      left = true
      window.clearTimeout(limit)
      cancelAnimationFrame(next)
    }
  }, [stageRef, pageLoading, page, opened])
  return pageLoading || !opened
}
