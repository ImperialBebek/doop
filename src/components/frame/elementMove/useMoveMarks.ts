import { useRef, useState } from 'react'
import type { Frame } from '../../../../shared/types'
import type { Point } from '../../../lib/drawing'
import type { DrawingRect } from '../../../lib/drawingMove'
import { requestFrame, type LayoutDrop } from '../../../lib/frameBridge'

/** The dragged element as a copy over the canvas: it may leave its frame, which clips. */
interface Preview {
  rect: DrawingRect
  html: string
  /** the frame it would land in, marked */
  target: Frame | null
  /** the element in its frame, hidden once this copy has painted */
  selector: string
}

/** A copy left at the origin while ⌥ is held, a document of its own. */
export interface OriginCopy {
  rect: DrawingRect
  document: string
}

/** What one drag shows. A finished drag clears only its own marks, never the next one's. */
export interface DragMarks {
  /** the element's outline, grips and size badge stay hidden until it lands, so only the element itself shows */
  moving(): void
  preview(preview: Preview): void
  /** take the floating copy away, the element showing in its frame again */
  endPreview(): void
  hideOriginal(selector: string): void
  /** False when this drag has nothing hidden. */
  showOriginal(): boolean
  copies(items: OriginCopy[] | null): void
  /** where in the document's layout a drop would go */
  drop(drop: LayoutDrop | null): void
  end: () => void
}

interface Shown {
  by: DragMarks
  /** the canvas's own layer, which the marks are drawn on */
  world: Element
}

export interface MoveMarksShown {
  preview: (Preview & Shown) | null
  copies: (Shown & { items: OriginCopy[] }) | null
  drop: (Shown & { at: LayoutDrop; corner: Point }) | null
}

/** What the drags of a frame's elements show over the canvas; MoveMarks draws it. */
export function useMoveMarks(frameId: string) {
  const [preview, setPreview] = useState<MoveMarksShown['preview']>(null)
  const [copies, setCopies] = useState<MoveMarksShown['copies']>(null)
  const [drop, setDrop] = useState<MoveMarksShown['drop']>(null)
  const [movingBy, setMovingBy] = useState<DragMarks | null>(null)
  const hiddenBy = useRef<DragMarks | null>(null)

  /** The marks of one drag. `corner`: the document's top-left corner on the canvas. */
  function marksOf(world: Element, corner: Point): DragMarks {
    let ended = false
    const unlessNewer = <T extends { by: DragMarks }>(current: T | null) => (current?.by === marks ? null : current)
    const marks: DragMarks = {
      moving: () => setMovingBy(marks),
      preview: (next) => setPreview({ ...next, by: marks, world }),
      endPreview() {
        setPreview(unlessNewer)
        marks.showOriginal()
      },
      hideOriginal(selector) {
        if (ended) return
        hiddenBy.current = marks
        void requestFrame(frameId, 'doop:drawing-moving', { selector })
      },
      showOriginal() {
        if (hiddenBy.current !== marks) return false
        hiddenBy.current = null
        void requestFrame(frameId, 'doop:drawing-moving', { selector: null })
        return true
      },
      copies: (items) => setCopies(items ? { by: marks, world, items } : unlessNewer),
      drop: (at) => setDrop(at && { by: marks, world, at, corner }),
      end() {
        ended = true
        setMovingBy((current) => (current === marks ? null : current))
        marks.endPreview()
      },
    }
    return marks
  }

  return { marksOf, moving: movingBy !== null, shown: { preview, copies, drop } }
}
