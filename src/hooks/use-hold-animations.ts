import { useEffect } from 'react'
import { setFramesHeld } from '../lib/frameBridge'
import { useStore } from '../lib/store'
import { useCamera } from '../lib/camera'

/* Repainting animated frames at every zoom step can stall the camera. */

/** how long after the last zoom step the frames go on: past the settle (Stage), whose relayout draws every frame
 *  again at the new zoom */
const RESUME_MS = 500

export function useHoldAnimationsWhileZooming(): void {
  useEffect(() => {
    let resume = 0
    const release = () => {
      window.clearTimeout(resume)
      setFramesHeld(false)
    }
    const unsubscribe = useStore.subscribe((s, prev) => {
      if (s.prototypeMode && !prev.prototypeMode) release()
    })
    const unsubscribeCamera = useCamera.subscribe((s, prev) => {
      if (useStore.getState().prototypeMode || s.viewport.zoom === prev.viewport.zoom) return
      setFramesHeld(true)
      window.clearTimeout(resume)
      resume = window.setTimeout(release, RESUME_MS)
    })
    return () => {
      unsubscribe()
      unsubscribeCamera()
      release()
    }
  }, [])
}
