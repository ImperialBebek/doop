import type { HitInfo } from '../../../frame-runtime/hit'
import type { Point } from '../../../lib/drawing'
import {
  editElementGeometry,
  elementMoveTarget,
  styleGesture,
  type ElementInfo,
  type LayoutDrop,
} from '../../../lib/frameBridge'
import { dropLayer, dropLayerCopy, saveFrameHtml } from '../../../lib/layerEdits'
import { useStore } from '../../../lib/store'
import { showCopy, type ElementDrag } from './elementDrag'
import type { CopyPlan } from './layerCopies'

/** Where a layer is put in its document, and the pointer there. */
interface LayerPoint extends Point {
  pointer: Point
}

/** A layer moving inside its own document, through the frame's style gesture: each step shows there at once,
 *  and the end saves one of them, or puts the layer back. The followers travel with it. */
export function layerGesture(
  drag: ElementDrag,
  {
    layer,
    followers,
    copies,
    isOut,
    onHit,
  }: {
    layer: HitInfo
    followers: string[]
    copies: () => CopyPlan | null
    /** the layer is off its frame, where no place in the layout takes it */
    isOut: () => boolean
    onHit: (hit: HitInfo) => void
  },
) {
  const { frame, session, marks } = drag
  const { selector } = layer
  let begun: Promise<ElementInfo | null> | null = null
  let work: Promise<void> = Promise.resolve()
  let wanted: LayerPoint | null = null
  /* the point the last finished step put the layer at */
  let applied: LayerPoint | null = null
  let stepping = false

  const put = (moved: string, { x, y }: Point) => editElementGeometry(frame.id, moved, { kind: 'move', x, y })

  /* where the layer may go: a layout drop (a new place in the flow) is for
     one layer alone, so several picked layers always move freely, by
     translation */
  const placeFor = ({ pointer }: LayerPoint) =>
    followers.length
      ? Promise.resolve({ free: true, drop: null })
      : elementMoveTarget(frame.id, selector, pointer.x, pointer.y)

  function note(info: ElementInfo | null) {
    const state = useStore.getState()
    const live = state.canvas?.frames.find((f) => f.id === frame.id)
    if (info && live?.html === frame.html && state.selectedElement?.selector === selector)
      onHit({ ...layer, rect: info.rect })
  }

  /* one step at a time: the points that came in meanwhile are skipped for the last of them */
  function step() {
    if (drag.closed || !wanted || stepping) return
    begun ??= drag.before.then(() => (drag.unchanged() ? styleGesture(frame.id, selector, 'begin', followers) : null))
    stepping = true
    const point = wanted
    work = begun.then(async (info) => {
      if (drag.closed) return
      if (!info) return drag.cancel()
      note(await put(selector, point))
      applied = point
      if (drag.closed) return
      const place = await placeFor(point)
      if (drag.closed) return
      if (wanted === point) marks.drop(place?.drop && !isOut() ? place.drop : null)
      stepping = false
      if (wanted !== point) step()
    })
  }

  async function settle(info: ElementInfo | null, commit: boolean, copying: boolean) {
    if (!info) return
    // Drain a step before restoring styles or saving. A slow hit-test
    // must never repaint after Escape, or commit the previous pointer slot.
    await work
    const point = wanted
    if (!commit || !point || !drag.unchanged()) return putBack()
    /* put the layer where it was let go before asking where it lands:
       on a busy main thread the last step can trail the pointer,
       and a drop reads the layer's live box */
    if (point !== applied) note(await put(selector, point))
    const place = drag.unchanged() ? await placeFor(point) : null
    if (!place || !drag.unchanged()) return putBack()
    if (copying) return landCopies(point, place)
    if (place.free) return note(await styleGesture(frame.id, selector, 'commit'))
    await putBack()
    if (place.drop && drag.unchanged()) dropLayer(frame, selector, place.drop.target, place.drop.styles)
  }

  async function putBack() {
    note(await styleGesture(frame.id, selector, 'cancel'))
  }

  /** ⌥ at the release: the original stays where it was and a copy of it lands where the drag ended. */
  async function landCopies(point: LayerPoint, place: { free: boolean; drop: LayoutDrop | null }) {
    const plan = copies()
    /* the original's move is called off before the copies' document
       goes in: the gesture holds its followers as live nodes, which
       that document's morph would hand to the copies, and a cancel
       would then restore another layer's styles onto them. A locked
       layer in the pick refuses the copy, as it does ⌘D, and the
       drag comes to nothing at all */
    await putBack()
    if (!plan || !drag.unchanged()) return
    if (place.free) return placeCopies(plan, point)
    if (place.drop) return dropCopy(plan, point, place.drop)
  }

  async function placeCopies(plan: CopyPlan, point: LayerPoint) {
    /* let go where it started: the copies sit on their originals,
       which is the copies' document as it is, and a gesture with
       nothing to move would save nothing */
    if (point.x === layer.rect.x && point.y === layer.rect.y) {
      saveFrameHtml(frame, plan.html)
      pickCopies(plan)
      return
    }
    if (!(await showCopy(drag, plan.html))) return
    /* the copy taken where the drag ended, inside a gesture of its
       own so its followers ride and the commit is the one undo step */
    await styleGesture(frame.id, plan.selector, 'begin', plan.followers)
    await put(plan.selector, point)
    if (!drag.unchanged()) {
      await styleGesture(frame.id, plan.selector, 'cancel')
      await session.show()
      return
    }
    const done = await styleGesture(frame.id, plan.selector, 'commit')
    pickCopies(plan)
    note(done)
  }

  /* the copies are the pick, the pressed layer's copy its primary */
  function pickCopies(plan: CopyPlan) {
    const { pickElement, pickElements } = useStore.getState()
    if (plan.followers.length) pickElements(frame.id, [...plan.followers, plan.selector])
    else pickElement({ frameId: frame.id, selector: plan.selector })
  }

  async function dropCopy(plan: CopyPlan, { x, y, pointer }: LayerPoint, seen: LayoutDrop) {
    /* a flow drop is hit-tested again only once the copy really
       takes room in the document: the room a copy vacates for itself
       shifts everything below it, and dropLayerCopy reads a target
       found in the document that holds the copy. The copy sits by
       its original there, so a group placing its layers by hand is
       told where the drag drew it */
    if (!(await showCopy(drag, plan.html))) return
    const at = { x, y, width: layer.rect.width, height: layer.rect.height }
    const place = await elementMoveTarget(frame.id, plan.selector, pointer.x, pointer.y, at)
    const onto = place?.drop ?? seen
    if (!drag.unchanged() || !dropLayerCopy(frame, selector, onto.target, onto.styles)) await session.show()
  }

  return {
    to(point: LayerPoint) {
      wanted = point
      step()
    },
    /** Hold the layer where it is, when the drag has not moved it yet. */
    hold(pointer: Point) {
      if (wanted) return
      wanted = { x: layer.rect.x, y: layer.rect.y, pointer }
      step()
    },
    /** Put it back where it was for now; the drag's own position comes with the next step. Nothing to put
     *  back when the drag never moved it, and no gesture to ride either, without which the edit would save
     *  itself out from under the drag. */
    goBack() {
      if (!begun) return
      work = work.then(async () => {
        if (!drag.closed) await put(selector, layer.rect)
      })
    },
    /** Finishes after the asynchronous begin, even if a flick or Escape beat it. */
    end: (commit: boolean): Promise<void> | undefined => {
      const { copying } = drag
      return begun?.then((info) => settle(info, commit, copying))
    },
  }
}
