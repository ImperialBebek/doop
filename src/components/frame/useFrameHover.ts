import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import type { Frame } from '../../../shared/types'
import type { HoverHit } from '../../frame-runtime/hit'
import type { FrameSession } from '../../lib/frameSession'
import { pickedIn, useStore } from '../../lib/store'
import { designPoint } from './coordinates'
import { useSessionState } from './useFrameSession'

type Point = { x: number; y: number }

/* pointermove fires every frame: one question per this many ms is plenty */
const ASK_EVERY_MS = 40

interface HoverOptions {
  frame: Frame
  session: FrameSession
  /** the Text tool, which outlines text alone */
  text: boolean
  blocked: boolean
}

/** The outline of the element under the pointer, or of the one whose Layers row is. */
export function useFrameHover({ frame, session, text, blocked }: HoverOptions) {
  const [hover, setHover] = useState<HoverHit | null>(null)
  const drawn = useRef<HoverHit | null>(null)
  /* where the pointer is while it is over this frame, in design px: the document can change without it moving */
  const pointer = useRef<Point | null>(null)
  /* The last point asked about, and the one the drawn hover answers: moves are throttled with no trailing question, so
     that can be a spot the pointer has left. */
  const asked = useRef<Point | null>(null)
  const answered = useRef<Point | null>(null)
  const lastMove = useRef(0)

  const draw = useCallback((hit: HoverHit | null) => {
    /* only re-render when the outlined element actually changes */
    if (JSON.stringify(hit) === JSON.stringify(drawn.current)) return
    drawn.current = hit
    setHover(hit)
  }, [])

  async function ask(at: Point, moving = false) {
    pointer.current = asked.current = at
    const turn = session.turn('hover')
    const question = { ...at, text, selected: pickedIn(frame.id) }
    const reply = await session.ask('doop:hover', question, { turn, peek: true })
    if (!reply) return
    answered.current = at
    /* A pan can cross many layers. Keep the current one while the pointer still hits it, then wait for the camera to
       settle before picking another. */
    draw(moving && reply.hit?.selector !== drawn.current?.selector ? null : reply.hit)
  }

  function clearHover() {
    session.cancel('hover')
    draw(null)
  }

  function leaveHover() {
    pointer.current = null
    clearHover()
  }

  /* The document changed under a still pointer (⌫ took the hovered layer, a save landed): the element now under it is
     outlined, or nothing is. */
  const shown = useSessionState(session, (s) => s.shown)
  const refresh = useEffectEvent(() => {
    if (!pointer.current) return
    if (blocked) clearHover()
    else void ask(pointer.current)
  })
  useEffect(() => refresh(), [shown, text])

  const row = useStore((s) => (s.hoveredLayer?.frameId === frame.id ? s.hoveredLayer.selector : null))
  useEffect(() => {
    if (!row) return
    const unwatch = session.watch([row], ({ tag, box }) =>
      draw(box && { tag: tag ?? '', selector: row, rect: box.rect, href: null, linkRect: null }),
    )
    return () => {
      unwatch()
      /* on the way to another row, the outline stays until that one's is known */
      if (useStore.getState().hoveredLayer?.frameId !== frame.id) draw(null)
    }
  }, [session, frame.id, row, draw])

  function onCameraMove(at: Point | null, moving: boolean) {
    if (row) return
    if (!at) return leaveHover()
    if (blocked || !frame.html || (moving && !hover)) return
    /* Zooming around the pointer usually leaves its design point unchanged. */
    const last = asked.current
    if (moving && last && Math.hypot(at.x - last.x, at.y - last.y) < 0.01) return
    void ask(at, moving)
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    /* Where the pointer is stays current through a drag or a resize too: once the gesture's save lands, the hover is
       asked for again at the pointer's spot, which the gesture has moved. */
    const at = designPoint(e, e.currentTarget, frame.rotation)
    pointer.current = at
    const now = Date.now()
    if (blocked || !frame.html || now - lastMove.current < ASK_EVERY_MS) return
    lastMove.current = now
    void ask(at)
  }

  /** What is under a point, when the last answer was about that very spot. `hover` shows it a render later. */
  function hitAt(at: Point): HoverHit | null {
    const spot = answered.current
    return spot && Math.hypot(at.x - spot.x, at.y - spot.y) <= 2 ? drawn.current : null
  }
  return { hover, clearHover, leaveHover, onPointerMove, onCameraMove, hitAt }
}
