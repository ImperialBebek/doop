import { useEffect, useLayoutEffect, type RefObject } from 'react'
import { useCamera, type Viewport } from '../../lib/camera'
import { useStore } from '../../lib/store'
import { throttle } from '../../lib/throttle'
import { sendWs } from '../../lib/ws'

export const sendCursor = throttle((x: number, y: number) => sendWs({ type: 'cursor', x, y }), 50)
/* same cadence as the cursor */
const sendViewport = throttle(
  (vp: Viewport, el: HTMLElement) =>
    sendWs({
      type: 'viewport',
      viewport: {
        ...vp,
        pageId: useStore.getState().activePageId ?? undefined,
        width: el.clientWidth,
        height: el.clientHeight,
      },
    }),
  50,
)

/** Tells the room where the camera is, so others can follow it. */
export function useSharedCamera(ref: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    function announce() {
      if (ref.current) sendViewport(useCamera.getState().viewport, ref.current)
    }
    /* a (re)connect needs the camera announced afresh — the server only
       knows what this socket has sent */
    const unsub = useStore.subscribe((s, prev) => {
      if (s.connected && !prev.connected) announce()
    })
    const unsubCamera = useCamera.subscribe(announce)
    return () => {
      unsub()
      unsubCamera()
    }
  }, [ref])

  /* A resize changes the viewport that followers need to see. */
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => sendViewport(useCamera.getState().viewport, el))
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
}
