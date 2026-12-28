import type { Frame } from '../../../shared/types.ts'
import { changeFrames } from './frameChange/change.ts'
import type { Lane } from './frameChange/run.ts'
import { isLargeFrame } from './frameChange/size.ts'
import { hasElement } from './frameChange/stampElement.ts'
import { frameSnapshots } from './frameSnapshot.ts'

/** Is the element with this id in the frame's saved HTML, as it is when this answers? A worker reads a large frame. */
export async function frameHoldsElement(frame: Frame, id: string, lane: Lane): Promise<boolean> {
  if (!isLargeFrame(frame)) return hasElement(frame.html, id)
  const { canvasId } = frame
  return changeFrames<'holdsElement', boolean>({
    canvasId,
    frameId: frame.id,
    job: 'holdsElement',
    lane,
    input: () => ({ canvasId, document: frameSnapshots()(frame), id }),
    commit: ({ held }) => held,
    readOnly: true,
    frameAlone: true,
    gone: () => false,
  })
}
