import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import type { Frame } from '../../../shared/types'
import type { FrameSession } from '../../lib/frameSession'
import { MoveMarks } from './elementMove/MoveMarks'
import { startElementMove, type PressHandlers, type PressMemory } from './elementMove/startElementMove'
import { useMoveMarks } from './elementMove/useMoveMarks'

/** Moving a layer or a drawn shape of the frame by dragging it: in its document, into another frame, or onto the canvas. */
export function useElementMove(frame: Frame, session: FrameSession, layoutZoom: number) {
  const { marksOf, moving, shown } = useMoveMarks(frame.id)
  const memory = useRef<PressMemory>({ press: null, saving: Promise.resolve(), lastClick: null })
  useEffect(() => () => memory.current.press?.cancel(), [])

  return {
    /** False when the press is not for an element of the frame. */
    start: (e: ReactPointerEvent<HTMLDivElement>, handlers: PressHandlers) =>
      startElementMove(e, { frame, session, marksOf, memory: memory.current, ...handlers }),
    /** The press under way, including a released click still waiting for its hit test. */
    press: () => memory.current.press,
    moving,
    preview: <MoveMarks shown={shown} layoutZoom={layoutZoom} />,
  }
}
