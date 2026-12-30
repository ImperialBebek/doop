import type { Frame } from '../../../../shared/types'
import type { HitInfo } from '../../../frame-runtime/hit'
import type { DrawingRect } from '../../../lib/drawingMove'
import { inspectElement } from '../../../lib/frameBridge'
import { composeFrame } from '../../../lib/frameCompose'
import { isLayerLocked, layerCopyDocument, styledCopies } from '../../../lib/layerEdits'
import { outermostSelectors } from '../../../lib/layers'
import type { ElementDrag } from './elementDrag'
import type { OriginCopy } from './useMoveMarks'

/** The document an ⌥ drag lands: the pressed layer's copy, the other picked layers' copies following. */
export interface CopyPlan {
  html: string
  selector: string
  followers: string[]
}

/** Works out the copies' document the first time it is asked for; null when there is nothing to copy. */
export function copyPlan(frame: Frame, pressed: string, followers: string[]): () => CopyPlan | null {
  function plan(): CopyPlan | null {
    const pick = followers.length ? outermostSelectors(frame.html, [...followers, pressed]) : null
    /* a press inside another picked layer copies the layer pressed alone */
    const sources = pick?.includes(pressed) ? pick : [pressed]
    /* a locked layer is not copied, and as ⌘D does, it stops the copy of
       the pick it is in */
    if (sources.some((selector) => isLayerLocked(frame, selector))) return null
    const copies = styledCopies(frame.html, sources)
    if (!copies) return null
    const at = sources.indexOf(pressed)
    return {
      html: copies.html,
      selector: copies.selectors[at]!,
      followers: copies.selectors.filter((_, i) => i !== at),
    }
  }
  let made: CopyPlan | null | undefined
  return () => (made === undefined ? (made = plan()) : made)
}

/** While ⌥ is held a copy of every dragged layer shows at its origin, each a floating copy of its own: the
 *  document itself is never touched for them, so they come and go with the chord without disturbing the drag. */
export function originCopies(
  drag: ElementDrag,
  { layer, followers, box, isOut }: { layer: HitInfo; followers: string[]; box: DrawingRect; isOut: () => boolean },
) {
  const { frame, marks, space } = drag
  let shown = false
  let others: OriginCopy[] = []

  function sync() {
    const wanted = drag.copying && drag.moved && !isOut() && !drag.closed
    if (wanted === shown) return
    const html = wanted ? layerCopyDocument(frame.html, layer.selector) : null
    if (wanted && !html) return
    shown = wanted
    marks.copies(html ? [{ rect: box, document: composeFrame(html) }, ...others] : null)
  }

  /* the followers' boxes and copies, read once at the press */
  async function readOthers() {
    const infos = await Promise.all(followers.map((selector) => inspectElement(frame.id, selector)))
    others = infos.flatMap((info, i) => {
      const html = info ? layerCopyDocument(frame.html, followers[i]!) : null
      return info && html ? [{ rect: space.onFrame(info.rect), document: composeFrame(html) }] : []
    })
    if (!shown) return
    shown = false
    sync()
  }
  if (followers.length) void readOthers()

  return sync
}
