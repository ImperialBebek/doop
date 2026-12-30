import { DOOP_ATTR } from '../../../../shared/doopAttrs'
import { frameDesignPoint } from '../../../../shared/frameRotation'
import type { HitInfo } from '../../../frame-runtime/hit'
import { captureLoadFailed, prepareCaptureStyles } from '../../../lib/captureStyleAssets'
import { requestFrame } from '../../../lib/frameBridge'
import { linkedLayers } from '../../../lib/layerTargets'
import { drawingHold, floatingDrawing } from './drawingHold'
import type { ElementDrag, Held } from './elementDrag'
import { layerHold } from './layerHold'

/** What the press took hold of. `still`: a click picks it, but it is a component's inside and does not move.
 *  'frame': nothing to move, so the press is the frame's. Null: the press comes to nothing. */
type Pressed = { held: Held; still: boolean } | 'frame' | null

/** Ask the frame what is under the press, in the document the drag checks against, not the one it still shows
 *  while a newer version is on its way in. */
export async function pressedElement(
  drag: ElementDrag,
  {
    standalone,
    shell,
    picked,
    onHit,
  }: {
    /** the frame is a canvas element with a layer inside it picked, `shell` its root */
    standalone: boolean
    shell: string | null
    /** every picked layer of this frame, the primary last: a press on one of them, or inside one, moves them all */
    picked: string[]
    onHit: (hit: HitInfo) => void
  },
): Promise<Pressed> {
  const { frame, session } = drag
  /* a copy is made of a layer, a drawing included, by the layer move */
  const asksDrawing = frame.html.includes(DOOP_ATTR.drawing) && !drag.copying
  await drag.before
  const styles = prepareCaptureStyles(frame.html)
  if (styles && !(await styles.then(() => true).catch((error: unknown) => captureLoadFailed(error, frame.canvasId))))
    return null
  if (!(await session.show())) return null

  const at = { ...frameDesignPoint(drag.origin, frame), selected: picked.length > 1 ? picked : picked[0] }
  const isInside = (selectors: string[]) => linkedLayers(frame, selectors) === 'internal'
  const drawing = asksDrawing
    ? ((await requestFrame(frame.id, 'doop:drawing-hit', { ...at, standalone }))?.hit ?? null)
    : null
  if (drag.closed) return null
  const layer = drawing && standalone ? null : ((await requestFrame(frame.id, 'doop:move-hit', at))?.hit ?? null)
  if (drag.closed) return null

  /* a drawn shape the layer move takes as it is moves as a layer, in place and
     in its stacking, while it is over its frame, and floats over the canvas
     only once it leaves; one it would not take floats from the start */
  if (drawing && layer?.selector !== drawing.selector) {
    const html = drag.unchanged() ? floatingDrawing(frame, drawing, standalone ? undefined : drawing.selector) : null
    const still = isInside([drawing.selector])
    if (!html && !still) return null
    return { held: drawingHold(drag, { hit: drawing, html: html ?? '', standalone }), still }
  }
  /* a standalone's own root moves with its shell, by the frame drag */
  if (!layer || layer.selector === shell) return 'frame'
  const { selector } = layer
  const followers = picked.includes(selector) ? picked.filter((other) => other !== selector) : []
  return {
    held: layerHold(drag, { layer, followers, leaving: drawing, onHit }),
    still: isInside([selector, ...followers]),
  }
}
