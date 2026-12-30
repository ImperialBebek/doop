import { elementPath } from '../../../../shared/elementPath'
import { turnedDropRect } from '../../../../shared/frameRotation'
import type { Frame } from '../../../../shared/types'
import type { Point } from '../../../lib/drawing'
import {
  drawingDropFrame,
  drawingPreview,
  movableDrawing,
  moveDrawing,
  placeDrawing,
  type DrawingHit,
  type DrawingRect,
} from '../../../lib/drawingMove'
import { elementMoveTarget } from '../../../lib/frameBridge'
import { copyLayerOut, dropLayer, dropLayerCopy, styledCopy } from '../../../lib/layerEdits'
import { useStore } from '../../../lib/store'
import { showCopy, showLanding, type ElementDrag, type Held } from './elementDrag'

/** The page a drawn shape floats on over the canvas: laid out from its untransformed geometry, so a turned
 *  shape keeps its size. No selector: the shape of a standalone element. */
export function floatingDrawing(frame: Frame, hit: DrawingHit, selector?: string): string | null {
  const el = movableDrawing(frame, selector)
  if (!el) return null
  placeDrawing(el, hit.rect, undefined, hit.geometry)
  return drawingPreview(frame.html, elementPath(el), el)
}

/** A drawn shape the layer move would not take: it floats over the canvas for the whole drag, and lands in a
 *  box of its own frame, in another frame or on the canvas. */
export function drawingHold(
  drag: ElementDrag,
  { hit, html, standalone }: { hit: DrawingHit; html: string; standalone: boolean },
): Held {
  const { frame, session, space, marks } = drag
  const { selector } = hit
  const box = space.onFrame(hit.rect)
  const snapTargets = space.snapTargets(hit.snapRects)
  let rect = box
  let target: Frame | null = null
  /* Over its own frame it can go into a box there, as a layer dragged on the
     canvas does: a slot in a flex box or a div (the blue line), or a spot in
     a group that places its layers by hand. Asked of the frame as the pointer
     moves, one question at a time. */
  let over: Point | null = null
  let asking = false
  let originalShown = false

  async function boxUnder(point: Point, moved = selector) {
    const pointer = space.toDocument(point)
    const at = { ...space.toDocument(rect), width: rect.width, height: rect.height }
    const place = await elementMoveTarget(frame.id, moved, pointer.x, pointer.y, at)
    return place && !place.free ? place.drop : null
  }

  async function markBox() {
    if (asking || !over) return
    asking = true
    const asked = over
    const drop = await boxUnder(asked)
    asking = false
    if (drag.closed) return
    marks.drop(over && drop)
    if (over !== asked) void markBox()
  }

  /* a standalone shape left on the canvas moves its own frame by the
     drag's world travel; a drawing written into a frame's document goes
     through the turns of the frame it left and the frame it lands in */
  const landingRect = (): DrawingRect =>
    standalone && !target ? rect : turnedDropRect(box, rect, frame, target ?? undefined)

  /* let go over its own frame: into the box under the pointer, asked once
     more where it was let go, else moved to where it was dropped */
  async function land(): Promise<string | undefined> {
    const drop = over && (await boxUnder(over))
    if (drop && drag.unchanged()) return dropLayer(frame, selector, drop.target, drop.styles) ? frame.id : undefined
    return moveDrawing(frame, selector, landingRect(), target?.id, hit)
  }

  /* ⌥ held at the release: the drawing stays where it was and a copy lands
     where it would have moved: into the box under the pointer, a spot in its
     own or another frame, or onto the canvas */
  async function landCopy(): Promise<string | undefined> {
    const drop = over && (await boxUnder(over))
    if (over && drop && drag.unchanged()) {
      /* a flow drop is hit-tested again only once the copy really takes
         room in the document, as the picked-layer branch does: a same-tag
         copy shifts later siblings' nth-of-type paths, and dropLayerCopy
         resolves its target in the document that holds the copy */
      const copy = styledCopy(frame.html, selector)
      if (!copy || !(await showCopy(drag, copy.html))) return undefined
      const onto = (await boxUnder(over, copy.selector)) ?? drop
      if (drag.unchanged() && dropLayerCopy(frame, selector, onto.target, onto.styles)) return frame.id
      await session.show()
      return undefined
    }
    return (await copyLayerOut(frame, selector, landingRect(), target ?? undefined)) ? target?.id : undefined
  }

  return {
    selector,
    ownClick: true,
    pick() {
      if (!standalone) useStore.getState().pickElement({ frameId: frame.id, selector })
    },
    /* dragged as one, it is simply shown again where it was */
    syncCopies() {
      if (drag.closed) return
      if (!drag.copying) {
        if (originalShown) marks.hideOriginal(selector)
        originalShown = false
      } else if (!originalShown && drag.moved) originalShown = marks.showOriginal()
    },
    follow(point, place) {
      rect = place(box, snapTargets)
      target = drawingDropFrame(point, standalone ? frame.id : undefined)
      /* staying in its own frame is a plain move: only a new frame is marked */
      const home = target?.id === frame.id
      over = home ? point : null
      if (home) void markBox()
      else marks.drop(null)
      marks.preview({ rect, html, target: home ? null : target, selector })
    },
    release: () => ({ landed: (drag.copying ? landCopy() : land()).then((into) => showLanding(drag, into)) }),
    end: () => undefined,
  }
}
