import { useContext, useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { PropertyScrubContext } from '../ui/property-field'

export const percent = (n: number) => Math.min(100, Math.max(0, Math.round(n)))

type Gesture = {
  finish: (cancel?: boolean) => void
  nudge?: (delta: number) => void
}

// A drag or a burst of arrow keys makes one undo step. Keep the first
// callback for the burst so each repeat builds on the last preview.
export function useFillGesture() {
  const scrub = useContext(PropertyScrubContext)
  const active = useRef<Gesture | null>(null)
  useEffect(() => () => active.current?.finish(), [])

  function begin(pointer?: ReactPointerEvent) {
    const controller = new AbortController()
    const { signal } = controller
    const target = pointer?.currentTarget
    let started = false
    function start() {
      if (!started) scrub?.onStart()
      started = true
    }
    // A blur commits key repeats but cancels an interrupted drag.
    function finish(cancel = !!pointer) {
      controller.abort(cancel)
      if (pointer && target?.hasPointerCapture(pointer.pointerId)) target.releasePointerCapture(pointer.pointerId)
      active.current = null
      if (started) scrub?.onEnd(cancel)
    }
    active.current = { finish }
    window.addEventListener('blur', () => finish(), { signal })
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          finish(true)
        } else if (!pointer && !event.key.startsWith('Arrow') && event.key !== 'Shift') finish()
      },
      { capture: true, signal },
    )
    return { start, finish, signal }
  }

  function drag(
    e: ReactPointerEvent,
    preview: (event: PointerEvent) => (() => void) | undefined,
    clearPreview: (cancelled: boolean) => void,
    immediate = false,
  ) {
    if (e.button !== 0 || !e.isPrimary || active.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const { start, finish, signal } = begin(e)
    let pending: (() => void) | undefined
    let frame: number | undefined
    function flush() {
      frame = undefined
      if (!pending) return
      const write = pending
      pending = undefined
      start()
      write()
    }
    signal.addEventListener('abort', () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      clearPreview(signal.reason === true)
    })
    function update(event: PointerEvent) {
      if (event.pointerId !== e.pointerId) return
      const write = preview(event)
      if (!write) return
      pending = write
      frame ??= requestAnimationFrame(flush)
    }
    window.addEventListener('pointermove', update, { signal })
    window.addEventListener(
      'pointerup',
      (event) => {
        if (event.pointerId !== e.pointerId) return
        if (frame !== undefined) cancelAnimationFrame(frame)
        flush()
        finish(false)
      },
      { signal },
    )
    e.currentTarget.addEventListener('lostpointercapture', () => finish(), { signal })
    if (immediate) update(e.nativeEvent)
  }

  function nudge(step: number, move: (delta: number) => void) {
    if (!active.current) {
      const { start, finish, signal } = begin()
      start()
      let timer: number | undefined
      const clear = () => window.clearTimeout(timer)
      signal.addEventListener('abort', clear)
      window.addEventListener('pointerdown', () => finish(), { capture: true, signal })
      window.addEventListener(
        'keyup',
        (event) => {
          if (!event.key.startsWith('Arrow')) return
          clear()
          timer = window.setTimeout(() => finish(), 200)
        },
        { signal },
      )
      active.current = {
        finish,
        nudge(delta) {
          clear()
          move(delta)
        },
      }
    }
    active.current.nudge?.(step)
  }
  return { drag, nudge }
}
