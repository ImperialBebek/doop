import { fail, type CommandIds, type InsertInput } from '../../../shared/componentCommands.ts'
import type { AgentInstance } from '../../../shared/agentFrame.ts'
import { refusesUnclosed } from '../../../shared/frameCommands.ts'
import { isApproved } from '../../../shared/frameStatuses.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import * as actions from '../actions.ts'
import { updateFrame, type PreparedEdit } from '../actions/frames.ts'
import { memoryStreams } from '../actions/playback.ts'
import type { ChangeInstancesCommand, DetachFrameCommand } from '../canvasWrites.ts'
import { instancesOf } from '../components/componentUsage.ts'
import { answered } from './frameChange/answers.ts'
import { CanvasBusyError, changeFrames, type Basis } from './frameChange/change.ts'
import type { InstancesInput } from './frameChange/changeInstances.ts'
import { onlyInPlace } from './frameChange/place.ts'
import { laneOf } from './frameChange/run.ts'
import { frameMeta } from './frameHtml.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { writesAhead } from './frameChange/order.ts'
import * as propagation from './propagation.ts'
import { store } from '../store.ts'

/**
 * Instances placed in a frame, changed and cut loose, by the rules of shared/componentCommands.ts, on a worker
 * (server/canvas/frames/frameChange/changeInstances.ts).
 */

type Inserted = { frame: Frame; instanceId: string }
type Changed = { frame: Frame; missing: string[]; detached?: number; instances?: readonly AgentInstance[] }

export async function insertInstance(
  canvasId: string,
  placed: InsertInput,
  actor: Actor,
  ids?: CommandIds,
): Promise<Inserted> {
  const { frameId, target } = placed
  const frame = frameOn(canvasId, frameId)
  return changeFrames<'insertInstance', Inserted>({
    canvasId,
    frameId,
    job: 'insertInstance',
    lane: laneOf(actor),
    input: (basis) => ({ ...inputOf(basis, frame, actor, ids?.seed), placed }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }) => written(frame, actor, changed),
    overtaken: onlyInPlace(frame, target),
    gone: () => gone(frameId),
  })
}

/** One frame write however many instances change, so the whole batch is one undo step. */
export async function changeInstances(
  canvasId: string,
  { frameId, changes, detachComponents, view, actor, ids }: Omit<ChangeInstancesCommand, 'type'>,
  how: Pick<Parameters<typeof changeFrames<'changeInstances', Changed>>[0], 'lane' | 'turn' | 'overtaken'> = {
    lane: laneOf(actor),
  },
): Promise<Changed> {
  const frame = frameOn(canvasId, frameId)
  return changeFrames<'changeInstances', Changed>({
    ...how,
    canvasId,
    frameId,
    job: 'changeInstances',
    input: (basis) => ({ ...inputOf(basis, frame, actor, ids?.seed), changes, detachComponents, view }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }) => written(frame, actor, changed),
    gone: () => gone(frameId),
  })
}

/** One frame's turn in the detach queue, which cuts every instance of these components loose: an ordinary write, so
 *  history is filed, sign-off on an approved frame goes back to review and the room sees it. Nobody waits for it at a
 *  screen, and a frame that changed meanwhile has its turn again later. */
export async function detachInFrame(
  canvasId: string,
  { frameId, componentIds, actor, turn }: Omit<DetachFrameCommand, 'type'>,
): Promise<propagation.FrameOutcome> {
  const waiting = store.getFrame(frameId)
  /* a save on its way would find the frame changed under it */
  if (waiting) await writesAhead({ changes: [waiting] })
  turn?.signal.throwIfAborted()
  const canvas = store.getCanvas(canvasId)
  const frame = store.getFrame(frameId)
  if (!canvas || !frame || frame.canvasId !== canvasId) return {}
  /* a frame an agent is streaming into is not rewritten under it. The request is kept until
     the stream closes (actions.finishStream resumes it), not dropped and not retried meanwhile */
  if (actions.isFrameMidStream(frameId)) return { defer: true }
  const detachComponents = componentIds.filter((id) => instancesOf(canvas, frame, id))
  if (!detachComponents.length) return {}
  const approvalLost = isApproved(frame.approval)
  const overtaken = () => {
    throw new CanvasBusyError()
  }
  try {
    const command = { frameId, changes: [], detachComponents, actor }
    const { frame: updated, detached } = await changeInstances(canvasId, command, { lane: 'agent', turn, overtaken })
    if (!detached) return {}
    return { count: detached, touched: { id: updated.id, name: updated.name, approvalLost } }
  } catch (error) {
    if (error instanceof RetryLaterError) return { requeue: true }
    throw error
  }
}

function detachDrained(canvasId: string, report: propagation.DrainReport, actor: Actor) {
  if (!report.count) return
  const names = report.components.flatMap((id) => {
    const def = store.getComponents(canvasId).find((candidate) => candidate.id === id)
    return def ? [`“${def.name}”`] : []
  })
  const frames = report.frames.length
  actions.logComponent(
    canvasId,
    actor,
    `detached ${report.count} instance${report.count === 1 ? '' : 's'} of ${names.join(', ')} in ${frames} frame${frames === 1 ? '' : 's'}; ${report.count === 1 ? 'it keeps its' : 'they keep their'} look as plain markup`,
  )
}

propagation.registerFrameTask('detach', {
  frame: (canvasId, frameId, componentIds, actor, turn) =>
    detachInFrame(canvasId, { frameId, componentIds, actor, turn }),
  drained: detachDrained,
})

function frameOn(canvasId: string, frameId: string): Frame {
  const frame = store.getFrame(frameId)
  return frame?.canvasId === canvasId ? frame : gone(frameId)
}

function inputOf({ canvas, defs, supplies }: Basis, frame: Frame, actor: Actor, seed?: string): InstancesInput {
  const writer = { by: actor.name, agent: actor.kind === 'agent' }
  return {
    canvasId: canvas.id,
    defs,
    supplies,
    frame: frameMeta(frame),
    document: frameSnapshots()(frame),
    ...writer,
    /* also throws for a write that must wait for another agent's stream */
    refuseUnclosed: refusesUnclosed(memoryStreams, { frameId: frame.id, ...writer }, Date.now()),
    seed,
  }
}

function written<Answer>(frame: Frame, actor: Actor, changed?: { answer: Answer; edit?: PreparedEdit }) {
  if (!changed) throw new Error('A change of instances was committed before it was complete')
  const { answer, edit } = changed
  const now = edit ? updateFrame(frame.id, {}, actor, { preparedEdit: edit }) : frame
  if (!now) fail('frame not found')
  return { frame: now, ...answer }
}

const gone = (frameId: string): never => fail(`no frame ${frameId} on this canvas`)
