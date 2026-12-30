import { frameDesignPoint, rotateVector, turnedDropRect } from '../../../../shared/frameRotation'
import type { Frame } from '../../../../shared/types'
import type { HitInfo } from '../../../frame-runtime/hit'
import type { Point } from '../../../lib/drawing'
import { drawingDropFrame, moveDrawing, type DrawingHit, type DrawingRect } from '../../../lib/drawingMove'
import { copyLayerOut, layerCopyDocument } from '../../../lib/layerEdits'
import { currentPageCanvas } from '../../../lib/pages'
import { useStore } from '../../../lib/store'
import { floatingDrawing } from './drawingHold'
import { showLanding, type ElementDrag, type Held } from './elementDrag'
import { copyPlan, originCopies } from './layerCopies'
import { layerGesture } from './layerGesture'

/* a dragged layer lands on whole design px, as a design tool places
   one: the pointer at a fractional zoom is never a place anyone
   means. An axis the drag did not move (Shift holds it) keeps its
   value, and align and distribute, which move layers through the
   same edit, keep exact placement */
const onGrid = (from: number, by: number) => (by === 0 ? from : Math.round(from + by))

/** A layer under the pointer, which moves in place in its document. Past its frame's edge, which clips it, a
 *  copy ⌥ makes or a drawn shape rides over the canvas as a floating preview and lands where it is let go:
 *  in the frame under the pointer, else on the canvas. */
export function layerHold(
  drag: ElementDrag,
  {
    layer,
    followers,
    leaving,
    onHit,
  }: {
    layer: HitInfo
    /** the rest of a multi-pick that holds the layer pressed: they travel with it, as one undo step */
    followers: string[]
    /** the layer as a drawn shape, with the geometry its landing off the frame needs */
    leaving: DrawingHit | null
    onHit: (hit: HitInfo) => void
  },
): Held {
  const { frame, marks, space } = drag
  const { selector } = layer
  const box = space.onFrame(layer.rect)
  const canvasBox = space.toCanvas(layer.rect)
  const snapTargets = space.snapTargets(layer.snapRects)
  let floating: string | null = null
  /* the leg off the frame, and the layer its floating copy hides */
  let out: { rect: DrawingRect; into: Frame | null; hidden: string } | null = null
  const isOut = () => out !== null
  const copies = copyPlan(frame, selector, followers)
  const gesture = layerGesture(drag, { layer, followers, copies, isOut, onHit })

  /* only a single layer's copy leaves its frame: several move together
     inside it, as a multi-pick move does */
  function leavesFrame(point: Point) {
    if (!(drag.copying || leaving) || copies()?.followers.length) return false
    const { x, y } = frameDesignPoint(point, frame)
    return x < 0 || y < 0 || x > frame.width || y > frame.height
  }

  function float(rect: DrawingRect, point: Point) {
    floating ??= leaving ? floatingDrawing(frame, leaving, selector) : layerCopyDocument(frame.html, selector)
    /* the floating copy stands in for the copy ⌥ makes, which leaves the
       original showing at its origin, or for the shape itself, hidden */
    const hidden = drag.copying ? copies()?.selector : selector
    if (!floating || !hidden) return
    /* the original back at its origin, where it shows as the copy left
       behind; the drag's own position comes back when it re-enters */
    if (!out) gesture.goBack()
    /* the copy goes into the document even when the drag left the frame
       at once, held at the original's spot, so the preview hides the copy
       and never a layer its path names in the original's document */
    gesture.hold(space.toDocument(drag.origin))
    const into = drawingDropFrame(point, frame.id)
    marks.drop(null)
    marks.preview({ rect, html: floating, target: into, selector: hidden })
    /* the copy hides its stand-in once it paints; ⌥ pressed or let go
       out here swaps which one that is */
    if (out && out.hidden !== hidden) marks.hideOriginal(hidden)
    out = { rect, into, hidden }
  }

  return {
    selector,
    ownClick: !!leaving,
    pick() {
      /* a drag of one of several picked layers keeps the pick, the pressed
         layer now its primary */
      const { pickElement, pickElements } = useStore.getState()
      if (followers.length) pickElements(frame.id, [...followers, selector])
      else pickElement({ frameId: frame.id, selector })
      onHit(layer)
    },
    syncCopies: originCopies(drag, { layer, followers, box, isOut }),
    follow(point, place) {
      /* off its frame, the copy lines up with the frames on the page */
      if (leavesFrame(point))
        return float(place(canvasBox, currentPageCanvas()?.frames.filter((f) => !f.hidden) ?? []), point)
      const rect = place(box, snapTargets)
      if (out) {
        out = null
        marks.endPreview()
      }
      /* the layer's place in its document: where it was, plus the drag's
         travel turned back by the frame's rotation; the pointer likewise */
      const travel = rotateVector({ x: rect.x - box.x, y: rect.y - box.y }, -(frame.rotation ?? 0))
      gesture.to({
        x: onGrid(layer.rect.x, travel.x),
        y: onGrid(layer.rect.y, travel.y),
        pointer: space.toDocument(point),
      })
    },
    release() {
      if (!out) return { commit: true }
      const { rect } = out
      const into = out.into ?? undefined
      /* let go off its frame: the copy lands there, the source is left as
         it was; the preview holds until the copy shows */
      if (drag.copying) return { landed: copyLayerOut(frame, selector, rect, into).then(() => undefined) }
      /* ⌥ went before the release: no copy leaves the frame after all */
      if (!leaving) return {}
      /* a drawn shape let go off its frame moves there. The drag's travel is
         carried through the frame's turn as the canvas box was; the
         floating copy holds until the move shows */
      const moved = { ...box, x: box.x + rect.x - canvasBox.x, y: box.y + rect.y - canvasBox.y }
      return {
        landed: moveDrawing(frame, selector, turnedDropRect(box, moved, frame, into), into?.id, leaving).then((id) =>
          showLanding(drag, id),
        ),
      }
    },
    end: gesture.end,
  }
}
