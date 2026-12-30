import type { Frame } from '../../../shared/types.ts'
import { restoreFrameVersion, type RestoredFrame } from '../actions/restore.ts'
import type { RestoreVersionCommand } from '../canvasWrites.ts'
import * as persist from '../../db/persist.ts'
import { answered } from './frameChange/answers.ts'
import { changeFrames } from './frameChange/change.ts'
import { jobOutput, laneOf } from './frameChange/run.ts'
import { resourcesOf } from './frameCompose.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { store } from '../store.ts'

/** Put a frame back to one of its recorded versions, worked out on a worker
 *  (server/canvas/frames/frameChange/restoreFrame.ts). `null`: the frame has no such version. */
export async function restoreVersion({
  frameId,
  versionId,
  actor,
}: RestoreVersionCommand): Promise<RestoredFrame | null | undefined> {
  const version = await persist.getFrameVersion(frameId, versionId)
  if (!version) return null
  const frame = store.getFrame(frameId)
  if (!frame) return undefined
  const { canvasId } = frame
  return changeFrames<'restoreFrame', RestoredFrame | undefined>({
    canvasId,
    frameId,
    job: 'restoreFrame',
    lane: laneOf(actor),
    input: ({ defs, supplies }) => {
      const document = frameSnapshots()(frame)
      return { canvasId, frameId, document, version: version.html, by: actor.name, defs, supplies }
    },
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit({ restored }) {
      if (!restored) throw new Error('A restore was committed before it was complete')
      return restoreFrameVersion(frameId, version, actor, restored)
    },
    gone: () => undefined,
  })
}

/** A version as a preview shows it: a document of its own, with the canvas's components and styles as they are now
 *  (a version keeps the frame's source, not what the canvas supplied then). */
export async function versionAsShown({ id: frameId, canvasId }: Frame, version: string): Promise<string> {
  /* an older version can hold instances made from an earlier revision of their component */
  await store.revisions.load(canvasId)
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return version
  return jobOutput(canvasId, 'showVersion', { canvasId, frameId, version, resources: resourcesOf(canvas) }, 'editor')
}
