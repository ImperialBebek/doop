import { nanoid } from 'nanoid'
import { fail, idSource, type CommandIds, type ComponentCommandStore } from '../../../shared/componentCommands.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import { canvasPages, COMPONENTS_PAGE } from '../../../shared/pages.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import * as actions from '../actions.ts'
import { newComponentId, writeStoreFor } from './components.ts'
import { usageOf } from './componentUsage.ts'
import * as persist from '../../db/persist.ts'
import { env } from '../../env.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import { atCommit, checkpoint, transaction } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { optional } from '../workBudget.ts'

/**
 * The server's store for the component commands (shared/componentCommands.ts): the in-memory
 * canvas, whose writes the journal records and undoes (server/db/writes/journal.ts), every frame written
 * through actions.ts, so history, sign-off, the room and propagation behave as for any other
 * edit, and the room, activity and propagation queue told what a command did. Made for one
 * command, written by `actor`; `ids` are the ids it writes under where the command was given
 * some, minted here otherwise (as they always were).
 */
export function componentStoreFor(canvasId: string, actor: Actor, ids?: CommandIds): ComponentCommandStore {
  const pipeline = writeStoreFor(canvasId)
  /* minted as the store and the components module always minted them */
  const source = idSource(ids, { component: newComponentId, frame: () => nanoid(10) })
  const own = (frameId: string): Frame | undefined => {
    const frame = store.getFrame(frameId)
    return frame?.canvasId === canvasId ? frame : undefined
  }
  return {
    canvasId,
    by: actor.name,
    agent: actor.kind === 'agent',
    components: () => pipeline.components(),
    frameHtml: (frameId) => pipeline.frameHtml(frameId),
    frameHoldsMain: (frameId, componentId) => pipeline.frameHoldsMain(frameId, componentId),
    saveComponent: (def) => pipeline.saveComponent(def),
    get leanFrames() {
      return pipeline.leanFrames
    },
    get compactFrames() {
      return pipeline.compactFrames
    },
    missingComponent: pipeline.missingComponent?.bind(pipeline),
    noteWork: pipeline.noteWork?.bind(pipeline),
    frame: own,
    readHtml: (frameId) => own(frameId)?.html,
    frameIds: () => (store.getCanvas(canvasId)?.frames ?? []).map((frame) => frame.id),
    usage: (componentId) => {
      const canvas = store.getCanvas(canvasId)
      return canvas ? usageOf(canvas, componentId) : { instances: 0, frames: [] }
    },
    writeFrame: (frameId, patch) => actions.updateFrame(frameId, patch, actor),
    createFrame: (frameId, input) => actions.createFrame(canvasId, { ...input, id: frameId }, actor),
    /* frame ids are global on the server */
    frameIdTaken: (frameId) => !!store.getFrame(frameId),
    componentsPage: () => {
      const canvas = store.getCanvas(canvasId)
      if (!canvas) fail('canvas not found')
      const pages = canvasPages(canvas)
      const existing = pages.find((page) => page.name === COMPONENTS_PAGE)
      if (existing) return existing.id
      const id = source.page ?? `page-${Date.now().toString(36)}`
      const next = actions.setCanvasPages(canvasId, [...pages, { id, name: COMPONENTS_PAGE }], actor)
      return next.find((page) => page.name === COMPONENTS_PAGE)?.id ?? pages[0]!.id
    },
    issuesOf: (frameId) => actions.peekComponentIssues(frameId),
    issue: (frameId, issue) => actions.addComponentIssue(frameId, issue),
    storeAgain: (frameIds) =>
      atCommit(() => {
        const frames = frameIds.map((id) => store.getFrame(id)).filter((frame) => frame && htmlLoaded(frame))
        return () => {
          for (const frame of frames) if (frame) persist.saveFrame(frame)
        }
      }),
    unit: (work) => transaction(work),
    checkpoint: () => checkpoint(),
    optional: (work) => optional(work),
    ids: source,
    now: () => Date.now(),
    queuePropagation: (changed: readonly ComponentDef[], origin?: string) =>
      actions.queuePropagation(canvasId, [...changed], actor, origin),
    propagationPending: (componentId) => actions.propagationPending(canvasId, componentId),
    get deferPropagation() {
      return env.DOOP_DEFER_COMPONENT_PROPAGATION
    },
    broadcast: (def) => actions.broadcastComponent(canvasId, def, actor),
    log: (line) => actions.logComponent(canvasId, actor, line),
    announceAdopted: (defs) => actions.announceAdopted(canvasId, [...defs], actor),
    carryLibraryTokens: (defs) => void actions.carryLibraryTokens(canvasId, [...defs], actor),
  }
}
