import type { Frame } from '../../../../shared/types'
import type { Point } from '../../../lib/drawing'
import type { DrawingRect } from '../../../lib/drawingMove'
import { showFrameDocument } from '../../../lib/frameBridge'
import type { FrameSession } from '../../../lib/frameSession'
import type { DragSpace } from './dragSpace'
import type { DragMarks } from './useMoveMarks'

/** One press that may become a drag, as what it took hold of sees it (startElementMove runs it). */
export interface ElementDrag {
  readonly frame: Frame
  readonly session: FrameSession
  readonly space: DragSpace
  readonly marks: DragMarks
  /** where on the canvas the press was */
  readonly origin: Point
  /** the save of the drag before this one: nothing is asked of the document until it is through */
  readonly before: Promise<void>
  /** ⌥ is held: the drag makes a copy and leaves the original. Read live, from the press to the release */
  copying: boolean
  /** the pointer went far enough for a drag */
  moved: boolean
  /** over: an answer that comes in now shows nothing */
  closed: boolean
  /** whether the frame is still as it was pressed, for a drag of it to be saved */
  unchanged(): boolean
  cancel(): void
}

/** The dragged box for a start box and what lines up with it: moved by the pointer's travel, and snapped. */
export type Place = (start: DrawingRect, targets: DrawingRect[]) => DrawingRect

/** What a release does: `commit` saves the move made inside the document, `landed` is a save under way,
 *  which the floating copy waits for. Neither: the drag comes to nothing. */
export interface Landing {
  commit?: boolean
  landed?: Promise<void>
}

/** What a press took hold of: a layer (layerHold) or a drawn shape (drawingHold). */
export interface Held {
  selector: string
  /** a click on it is its own, with no probe after it, which would pick a group back after a double-click
   *  went into it */
  ownClick: boolean
  pick(): void
  follow(point: Point, place: Place): void
  /** show the original at its origin, or stop to, as ⌥ is pressed and let go */
  syncCopies(): void
  release(): Landing
  /** The drag is over: resolves once the document is settled, when it was touched. */
  end(commit: boolean): Promise<void> | undefined
}

/** Put a document with a copy in it on show only: the store keeps the original until the drag commits, so
 *  the copy and its move land as one undo step, and a cancelled drag leaves nothing. */
export async function showCopy(drag: ElementDrag, html: string): Promise<boolean> {
  if ((await drag.session.show(html)) && drag.unchanged()) return true
  await drag.session.show()
  return false
}

/** Until the source, and the frame it went into, show what was saved. */
export async function showLanding({ session, frame }: ElementDrag, into: string | undefined): Promise<void> {
  await Promise.all([session.show(), into && into !== frame.id && showFrameDocument(into)])
}
