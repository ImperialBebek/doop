import { nanoid } from 'nanoid'
import { canvasSupplies } from '../frames/canvasFaces.ts'
import { warmHostedIcons } from '../../assets/iconProxy.ts'
import { atomic } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import {
  runFrameCommand,
  type FrameCommandOutcome,
  type FrameCommandStore,
  type FrameHtmlCommand,
  type FramePatchFields,
  type NewFrameFields,
} from '../../../shared/frameCommands.ts'
import type { PreparedHtml } from '../../../shared/framePipeline.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { prepareWrite, recordPrepared } from './components.ts'
import { detailsStoreOf } from './frameDetails.ts'
import { fileNewFrame, type FrameFiling } from './frameFiling.ts'
import { memoryStreams } from './playback.ts'
import { propagateFromFrameWrite } from './propagation.ts'

/** An edit prepared ahead, on a worker or from what it changes, to be committed as it stands. */
export interface PreparedEdit {
  prepared: PreparedHtml
  /** definitions the preparation wrote, in order */
  saved: ComponentDef[]
  /** the document, when it shows icons Doop serves its copies of */
  icons?: string
}

/** File what the preparation of an edit found and wrote, just before the edit itself. */
export function takePrepared(canvasId: string, frameId: string, by: string, { prepared, saved, icons }: PreparedEdit) {
  for (const def of saved) store.saveComponent(canvasId, def)
  if (icons) warmHostedIcons(icons)
  recordPrepared(canvasId, frameId, by, prepared)
  return prepared
}

/** The server's store for the commands that write a frame's document (shared/frameCommands.ts): the canvas in memory,
 *  each frame they write filed as `how` says (frameFiling.ts). */
function documentStoreOf(canvasId: string, how: FrameFiling, edit: PreparedEdit | undefined): FrameCommandStore {
  return {
    ...detailsStoreOf(canvasId, how),
    readHtml: (frameId) => store.getFrame(frameId)?.html,
    /* frame ids are global on the server */
    frameIdTaken: (frameId) => !!store.getFrame(frameId),
    supplies: () => canvasSupplies(store.getCanvas(canvasId)!),
    stream: memoryStreams.stream,
    prepareWhole: (frameId, html, prior, by, carried, options) =>
      edit
        ? takePrepared(canvasId, frameId, by, edit)
        : prepareWrite(canvasId, frameId, html, prior, by, carried, options),
    insertFrame(fields, { html }) {
      const frame = store.insertFrame(fields, html)
      if (frame) fileNewFrame(frame, how.actor)
    },
  }
}

/** Run a command that writes a frame's document on the canvas as the server keeps it. `edit`: the document worked out
 *  from the command already, and checked immediately before this call. */
export const runFrameHtml = atomic(function runFrameHtml(
  canvasId: string,
  command: FrameHtmlCommand,
  actor: Actor,
  edit?: PreparedEdit,
): FrameCommandOutcome {
  if (!store.getCanvas(canvasId)) return { ok: false, missing: true }
  /* a deliberate whole-document write (frameFiling.ts); any other is judged by how much it changed */
  const replace = command.type === 'write-frame' && command.replace
  const host = documentStoreOf(canvasId, { actor, kind: 'write', replace }, edit)
  const outcome = runFrameCommand(host, edit ? withDocument(command, edit.prepared.html) : command)
  if (outcome.ok && outcome.changed.length) propagateFromFrameWrite(canvasId, outcome.changed, actor, command.frameId)
  return outcome
})

/** The command with the document worked out from it in place of what it asks for. */
function withDocument(command: FrameHtmlCommand, html: string): FrameHtmlCommand {
  switch (command.type) {
    case 'create-frame':
      return { ...command, input: { ...command.input, html }, keepInline: true }
    case 'write-frame':
      return { ...command, patch: { ...command.patch, html }, keepInline: true }
    case 'edit-frame-html':
    case 'edit-element': {
      const { frameId, by, agent } = command
      return { type: 'write-frame', frameId, patch: { html }, by, agent, keepInline: true }
    }
  }
}

/** A new frame, its document taken as given. */
export function createFrame(
  canvasId: string,
  /** `id`: the one the frame is made under, where the caller minted it (a component command's) */
  { id = nanoid(10), ...input }: NewFrameFields & { id?: string },
  actor: Actor,
): Frame | undefined {
  const command = { type: 'create-frame', frameId: id, input, ...writerOf(actor), keepInline: true } as const
  return runFrameHtml(canvasId, command, actor).ok ? store.getFrame(id) : undefined
}

/** A frame's fields, its document or both written as given. */
export function updateFrame(
  frameId: string,
  patch: FramePatchFields,
  actor: Actor,
  { replace, preparedEdit }: { replace?: boolean; preparedEdit?: PreparedEdit } = {},
): Frame | undefined {
  const frame = store.getFrame(frameId)
  if (!frame) return undefined
  const command = { type: 'write-frame', frameId, patch, replace, ...writerOf(actor), keepInline: true } as const
  return runFrameHtml(frame.canvasId, command, actor, preparedEdit).ok ? frame : undefined
}

const writerOf = ({ name, kind }: Actor) => ({ by: name, agent: kind === 'agent' })
