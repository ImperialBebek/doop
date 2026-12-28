import {
  runFrameDetailsCommand,
  type FrameDetailsCommand,
  type FrameDetailsStore,
  type FrameMetaOutcome,
} from '../../../shared/frameMetaCommands.ts'
import type { FrameWriteStore } from '../../../shared/framePipeline.ts'
import type { StackWrite } from '../../../shared/frameStack.ts'
import { canvasPages, pageFrames } from '../../../shared/pages.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { writeStoreFor } from '../components/components.ts'
import { stampAll, stampOne } from '../frames/frameChange/stampElement.ts'
import { frameFields } from '../frames/frameHtml.ts'
import { atomic } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { broadcastComponent } from './componentEvents.ts'
import { resolveActor } from './effects.ts'
import { fileDeletion, fileFrame, type FrameFiling } from './frameFiling.ts'
import { frameStatusesFor } from './frameStatuses.ts'

/** The server's store for the commands about a frame's details (shared/frameMetaCommands.ts): the canvas in memory,
 *  each frame they write or delete filed as `how` says (frameFiling.ts). */
export function detailsStoreOf(canvasId: string, how: FrameFiling): FrameWriteStore & FrameDetailsStore {
  const { actor } = how
  const canvas = () => store.getCanvas(canvasId)!
  const htmlOf = (frameId: string) => store.getFrame(frameId)!.html
  return {
    ...writeStoreFor(canvasId),
    /* how a row is stored is worked out as it is written (server/db/persist.ts) */
    compactFrames: false,
    frame(frameId) {
      const frame = store.getFrame(frameId)
      return frame?.canvasId === canvasId ? frameFields(frame) : undefined
    },
    pages: () => canvasPages(canvas()).map((page) => page.id),
    pageFrames: (pageId) => pageFrames(canvas(), pageId),
    stackedFrameIds: () => canvas().frames.map((frame) => frame.id),
    stampElement: (frameId, request) => stampOne(htmlOf(frameId), request),
    stampElements: (frameId, selectors, ids) => stampAll(htmlOf(frameId), selectors, ids),
    updateFrame: (fields, written) => void fileFrame({ fields, html: written?.html, map: written?.map }, how),
    deleteFrame: (frameId) => void fileDeletion(frameId, actor),
    saveComponent(def) {
      store.saveComponent(canvasId, def)
      broadcastComponent(canvasId, def, actor)
    },
  }
}

/** Stamps a worker worked out, in place of parsing the frame here. */
export type StampsMade = Partial<Pick<FrameDetailsStore, 'stampElement' | 'stampElements'>>

/** Run a command about a frame's details on the canvas as the server keeps it. */
export const runFrameDetails = atomic(function runFrameDetails(
  canvasId: string,
  command: FrameDetailsCommand,
  how: FrameFiling,
  stamps: StampsMade = {},
): FrameMetaOutcome {
  return runFrameDetailsCommand({ ...detailsStoreOf(canvasId, how), ...stamps }, command)
})

/** Several frames' places in the stack at once; undefined when a frame is gone or on another canvas. */
export function restackFrames(canvasId: string, frames: StackWrite[], actor: Actor): Frame[] | undefined {
  const command = { type: 'restack-frames' as const, frames, by: actor.name }
  const { ok } = runFrameDetails(canvasId, command, { actor, kind: 'write' })
  return ok ? frames.map(({ id }) => store.getFrame(id)!) : undefined
}

/** Sign a frame off (the workspace's first approved status) or move it back to its first draft status. */
export function setFrameApproval(
  frameId: string,
  ready: boolean,
  user: { id: string; name: string },
): Frame | undefined {
  const frame = store.getFrame(frameId)
  if (!frame) return undefined
  const { canvasId } = frame
  const actor = resolveActor({ name: user.name, kind: 'user' })
  const statuses = frameStatusesFor(canvasId)
  const command = { type: 'set-approval' as const, frameId, ready, statuses, user, by: actor.name }
  runFrameDetails(canvasId, command, { actor, kind: 'approval', approval: { user } })
  return frame
}

export function deleteFrame(frameId: string, actor: Actor): Frame | undefined {
  const frame = store.getFrame(frameId)
  if (frame)
    runFrameDetails(frame.canvasId, { type: 'delete-frame', frameId, by: actor.name }, { actor, kind: 'write' })
  return frame
}
