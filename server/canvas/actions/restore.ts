import { atomic } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import { keepFrameMap } from '../frames/frameMaps.ts'
import type { Actor, Frame, FrameVersion } from '../../../shared/types.ts'
import { broadcast, logActivity } from './effects.ts'
import { recordFrameWork } from './tasks.ts'
import { priorStateWithout, priorState, noteHtmlChange, agentWroteFrame } from './versions.ts'
import { finishReveal } from './playback.ts'
import { prepareWrite } from './components.ts'
import { takePrepared, type PreparedEdit } from './frames.ts'
import { propagateFromFrameWrite } from './propagation.ts'
import { finishStream } from './streams.ts'

/** canvas-actors: a frame of an actor canvas put back to one of its versions by its actor,
 *  filed as `restoreFrameVersion` files its own: any live stream or playback ends, the design
 *  replaced is filed as a version, and the room and the activity feed hear it. */
export function adoptRestoredVersion(
  frameId: string,
  patch: Parameters<typeof store.updateFrame>[1],
  updatedAt: number,
  actor: Actor,
  savedBy: string,
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const prior = htmlLoaded(before) ? priorState(before) : priorStateWithout(before)
  finishStream(frameId, false)
  finishReveal(frameId)
  const frame = store.updateFrame(frameId, patch, actor.name, { adopted: { updatedAt } })
  if (!frame) return undefined
  noteHtmlChange(prior, actor, 'replace')
  broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
  logActivity(frame.canvasId, actor, `restored “${frame.name}” to an earlier version by ${savedBy}`, frame.id)
  recordFrameWork(frame, actor)
  return frame
}

export type RestoredFrame = {
  frame: Frame
  /** the complete state the restore replaced — a client mid-reveal only
   *  holds a partial copy, so this is what its undo must put back */
  replaced: Pick<Frame, 'html' | 'width' | 'height'>
  /** whether an agent wrote the design the restore replaced. Read here,
   *  beside `replaced` and after the version has arrived, because a write
   *  landing during that read would make an answer taken earlier describe
   *  a design this restore never touched. */
  replacedByAgent: boolean
}

type Version = Pick<FrameVersion, 'html' | 'width' | 'height' | 'savedBy'>

/** Put a frame back to one of its recorded versions (HTML and size; the name
 *  and position stay). The state being replaced is filed as a version first, so
 *  a restore is itself reversible. `ahead`: its document as a worker prepared it
 *  (server/canvas/frames/frameRestore.ts), checked immediately before this call; `unchanged`
 *  when the frame shows that very design already. */
export const restoreFrameVersion = atomic(function restoreFrameVersion(
  frameId: string,
  version: Version,
  actor: Actor,
  ahead?: { edit: PreparedEdit; unchanged: boolean },
): RestoredFrame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const { canvasId, html, width, height } = before
  const replaced = { html, width, height }
  const replacedByAgent = agentWroteFrame(frameId)
  const sameSize = width === version.width && height === version.height
  /* a version is stored as a frame's row is, its instances as references: rendered from the
     components as they are now, then written like any other document */
  /* what waking it mints is the restore's own, from its id stream, as on a canvas actor
     (shared/frameWake.ts `ReadIds`) */
  const woken = ahead ? undefined : store.wakeHtml(canvasId, version.html, frameId, undefined, { ownIds: true })
  if (sameSize && (ahead?.unchanged ?? woken === html)) return { frame: before, replaced, replacedByAgent }
  /* prepared first: a refusal (the work budget) must find the frame's stream as it was */
  const prepared = ahead
    ? takePrepared(canvasId, frameId, actor.name, ahead.edit)
    : prepareWrite(canvasId, frameId, woken ?? '', html, actor.name)
  /* whoever restores takes over: any live stream or playback ends */
  finishStream(frameId, false)
  finishReveal(frameId)
  const prior = priorState(before)
  const patch = { html: prepared.html, width: version.width, height: version.height }
  const frame = store.updateFrame(frameId, patch, actor.name)
  if (!frame) return undefined
  if (prepared.map) keepFrameMap(frame, prepared.map)
  noteHtmlChange(prior, actor, 'replace')
  broadcast(canvasId, { type: 'frame:updated', frame, actor })
  if (prepared.changed.length) propagateFromFrameWrite(canvasId, prepared.changed, actor, frameId)
  logActivity(canvasId, actor, `restored “${frame.name}” to an earlier version by ${version.savedBy}`, frame.id)
  recordFrameWork(frame, actor)
  return { frame, replaced, replacedByAgent }
})
