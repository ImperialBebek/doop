import { fail } from '../../../shared/componentCommands.ts'
import { USE_TAG } from '../../../shared/components.ts'
import { refusesUnclosed } from '../../../shared/frameCommands.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { updateFrame, type PreparedEdit } from '../actions/frames.ts'
import { memoryStreams } from '../actions/playback.ts'
import type { ChangeInstancesCommand, DetachFrameCommand, InsertInstanceCommand } from '../canvasWrites.ts'
import { changeInstances, detachInFrame, insertInstance, instancesIn } from '../components/componentActions.ts'
import { answered } from './frameChange/answers.ts'
import { CanvasBusyError, changeFrames, type Basis } from './frameChange/change.ts'
import type { InstancesInput } from './frameChange/changeInstances.ts'
import { onlyInPlace } from './frameChange/place.ts'
import { laneOf } from './frameChange/run.ts'
import { isLarge } from './frameChange/size.ts'
import { frameMeta } from './frameHtml.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { writesAhead } from './frameChange/order.ts'
import type { FrameOutcome } from './propagation.ts'
import { store } from '../store.ts'
import { optional } from '../workBudget.ts'

/**
 * Instances placed in a frame, changed and cut loose. On this thread in a small frame (server/canvas/components/componentActions.ts), and
 * by the same rules on a worker in a large one (server/canvas/frames/frameChange/changeInstances.ts).
 */

type Inserted = ReturnType<typeof insertInstance>
type Changed = ReturnType<typeof changeInstances> & { instances?: ReturnType<typeof instancesIn> }

export function insertWithWorker(canvasId: string, command: InsertInstanceCommand): Inserted | Promise<Inserted> {
  const { input: placed, actor, ids } = command
  const { frameId, component, props = {} } = placed
  const frame = largeFrame(canvasId, frameId, [`<${USE_TAG} component="${component}">`, JSON.stringify(props)])
  if (!frame) return insertInstance(canvasId, placed, actor, ids)
  return changeFrames<'insertInstance', Inserted>({
    canvasId,
    frameId,
    job: 'insertInstance',
    lane: laneOf(actor),
    input: (basis) => ({ ...inputOf(basis, frame, actor, ids?.seed), placed }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }) => written(frame, actor, changed),
    overtaken: onlyInPlace(frame, placed.target),
    gone: () => gone(frameId),
  })
}

export function changeWithWorker(canvasId: string, command: ChangeInstancesCommand): Changed | Promise<Changed> {
  const { frameId, changes, actor, ids, view, detachComponents } = command
  const frame = largeFrame(canvasId, frameId, [JSON.stringify(changes)])
  if (frame) return changeLarge(frame, command, { lane: laneOf(actor) })
  const changed = changeInstances(canvasId, frameId, changes, actor, ids, detachComponents)
  /* the change is in: reading the instances back is a courtesy the budget may not cover */
  return { ...changed, instances: view ? optional(() => instancesIn(changed.frame)) : undefined }
}

/** A frame's turn in the queue that cuts every instance of a component loose. Nobody waits for it at a screen, and a
 *  frame that changed meanwhile has its turn again later. */
export async function detachWithWorker(canvasId: string, command: DetachFrameCommand): Promise<FrameOutcome> {
  const { frameId, componentIds, actor, turn } = command
  const waiting = store.getFrame(frameId)
  /* a save on its way would find the frame changed under it */
  if (waiting) await writesAhead(waiting)
  return detachInFrame(canvasId, frameId, componentIds, actor, turn, (detachComponents) => {
    const frame = largeFrame(canvasId, frameId, [])
    if (!frame) return changeInstances(canvasId, frameId, [], actor, undefined, detachComponents)
    const overtaken = () => {
      throw new CanvasBusyError()
    }
    return changeLarge(frame, { frameId, changes: [], detachComponents, actor }, { lane: 'agent', turn, overtaken })
  })
}

function changeLarge(
  frame: Frame,
  { frameId, changes, detachComponents, view, actor, ids }: Omit<ChangeInstancesCommand, 'type'>,
  how: Pick<Parameters<typeof changeFrames<'changeInstances', Changed>>[0], 'lane' | 'turn' | 'overtaken'>,
): Promise<Changed> {
  return changeFrames<'changeInstances', Changed>({
    ...how,
    canvasId: frame.canvasId,
    frameId,
    job: 'changeInstances',
    input: (basis) => ({ ...inputOf(basis, frame, actor, ids?.seed), changes, detachComponents, view }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }) => written(frame, actor, changed),
    gone: () => gone(frameId),
  })
}

/** The frame, where changing it is work for a worker. */
function largeFrame(canvasId: string, frameId: string, texts: readonly string[]): Frame | undefined {
  const canvas = store.getCanvas(canvasId)
  const frame = store.getFrame(frameId)
  return canvas && frame?.canvasId === canvasId && isLarge(canvas, frame, texts) ? frame : undefined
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
