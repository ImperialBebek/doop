import { useCallback, useEffect, useRef } from 'react'

type Gesture = {
  move?: (e: PointerEvent) => void
  release: (e: PointerEvent) => void
  cleanup?: () => void
  escape?: boolean
}

/** A touch pan can coexist with a pending comment tap and other fingers.
 * Only the initiating pointer can release it. Cancellation never clicks. */
export function usePointerGesture() {
  const active = useRef(new Set<() => void>())
  useEffect(() => {
    const pending = active.current
    const cancelAll = () => {
      for (const cancel of pending) cancel()
    }
    window.addEventListener('blur', cancelAll)
    return () => {
      window.removeEventListener('blur', cancelAll)
      cancelAll()
    }
  }, [])

  return useCallback(function watch(pointerId: number, handlers: Gesture) {
    const pending = active.current
    function move(e: PointerEvent) {
      if (e.pointerId === pointerId) handlers.move?.(e)
    }
    function up(e: PointerEvent) {
      if (e.pointerId !== pointerId) return
      end()
      handlers.release(e)
    }
    function cancel(e: PointerEvent) {
      if (e.pointerId === pointerId) end()
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') end()
    }
    function end() {
      if (!pending.delete(end)) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', key)
      handlers.cleanup?.()
    }
    pending.add(end)
    if (handlers.move) window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    if (handlers.escape) window.addEventListener('keydown', key)
    return end
  }, [])
}
