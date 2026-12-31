import { nanoid } from 'nanoid'
import type { FrameHtmlCommand } from '../../shared/frameCommands.ts'
import type { FrameDetailsCommand } from '../../shared/frameMetaCommands.ts'
import { findFrameStatus, isSignOff, type FrameStatus } from '../../shared/frameStatuses.ts'
import type { TokenCommand } from '../../shared/tokenCommands.ts'
import type { Actor, Frame } from '../../shared/types.ts'
import * as actions from './actions.ts'
import type { CanvasWrite } from './canvasWrites.ts'
import { store } from './store.ts'

/**
 * A command of the canvas write entry (server/canvas/canvasWrites.ts) made ready for the shared function that runs it,
 * alike for the local host and the actor host: what only the server knows, read as the command starts (`beforeOf`),
 * the command as the shared function takes it, and how what it writes is filed (server/canvas/actions/frameFiling.ts).
 */

/** What the server knew before a command ran: what the shared command, its filing and its answer read. */
export interface Before {
  /** the frame the command names */
  frame?: Frame
  /** an agent is streaming into it, or a write of it is being played back */
  streaming?: boolean
  /** an approval: the canvas's statuses, and the one the command names */
  statuses?: FrameStatus[]
  target?: FrameStatus
}

export function beforeOf(canvasId: string, command: CanvasWrite): Before {
  if (!('frameId' in command)) return {}
  const { frameId } = command
  const before: Before = { frame: store.getFrame(frameId), streaming: actions.isFrameStreaming(frameId) }
  if (command.type !== 'set-approval' && command.type !== 'agent-approval') return before
  const statuses = actions.frameStatusesFor(canvasId)
  if (!('status' in command)) return { ...before, statuses }
  const { status } = command
  return { ...before, statuses, target: findFrameStatus(statuses, typeof status === 'string' ? status : status.id) }
}

export type TokenWrite = Extract<CanvasWrite, { type: TokenCommand['type'] }>

export function tokenCommandOf({ actor, ...command }: TokenWrite): TokenCommand {
  return { ...command, by: actor.name }
}

/** The commands that write a frame's document. */
export type DocumentWrite = Extract<CanvasWrite, { type: FrameHtmlCommand['type'] }>

export function documentCommandOf({ actor, ...command }: DocumentWrite): FrameHtmlCommand {
  const writer = { by: actor.name, agent: actor.kind === 'agent' }
  if (command.type === 'edit-frame-html' || command.type === 'edit-element') return { ...command, ...writer }
  const { browser: keepInline, uploaderId: _uploaderId, ...rest } = command
  if (rest.type === 'write-frame') return { ...rest, ...writer, keepInline }
  const { id = nanoid(10), ...input } = rest.input
  return { ...rest, ...writer, frameId: id, input, keepInline }
}

/** The commands about a frame's details. */
export type DetailsWrite = Extract<CanvasWrite, { type: FrameDetailsCommand['type'] }>

const DETAILS_TYPES: ReadonlySet<CanvasWrite['type']> = new Set<DetailsWrite['type']>([
  'frame-meta',
  'move-frames',
  'restack-frames',
  'set-approval',
  'agent-approval',
  'delete-frame',
  'stamp-element-id',
  'stamp-element-ids',
])

export function isDetailsWrite(command: CanvasWrite): command is DetailsWrite {
  return DETAILS_TYPES.has(command.type)
}

/** Undefined for a status the canvas does not have. */
export function detailsCommandOf(command: DetailsWrite, before: Before): FrameDetailsCommand | undefined {
  const { statuses, target, streaming = false } = before
  switch (command.type) {
    case 'move-frames': {
      const { actor, sections, ...rest } = command
      return { ...rest, sections: JSON.stringify(sections), by: actor.name }
    }
    case 'frame-meta':
    case 'restack-frames':
    case 'delete-frame': {
      const { actor, ...rest } = command
      return { ...rest, by: actor.name }
    }
    case 'set-approval': {
      const { type, frameId, user, ifUpdatedAt } = command
      const by = writerOf(command, before).name
      if ('ready' in command) return { type, frameId, ready: command.ready, statuses, user, by, ifUpdatedAt }
      const ready = isSignOff(command.status.category)
      return target && { type, frameId, ready, statuses, targetId: target.id, user, by, ifUpdatedAt }
    }
    case 'agent-approval': {
      const { type, frameId, user, actor } = command
      const status = target && isSignOff(target.category) ? 'ready_for_dev' : 'draft'
      return target && { type, frameId, status, statuses, targetId: target.id, user, by: actor.name, streaming }
    }
    case 'stamp-element-id': {
      const { typist: _typist, ...rest } = command
      return { ...rest, streaming }
    }
    case 'stamp-element-ids':
      return { ...command, streaming }
  }
}

/** Who the room and the activity feed hear made the change. */
function writerOf(command: DetailsWrite, { frame }: Before): Actor {
  if ('actor' in command) return command.actor
  if ('typist' in command && command.typist) return command.typist
  const name = 'user' in command ? command.user.name : 'by' in command ? command.by : frame?.updatedBy
  return actions.resolveActor({ name, kind: 'user' })
}

export function detailsFilingOf(command: DetailsWrite, before: Before): actions.FrameFiling {
  const actor = writerOf(command, before)
  switch (command.type) {
    case 'set-approval':
      return { actor, kind: 'approval', approval: { user: command.user } }
    case 'agent-approval':
      return { actor, kind: 'approval', approval: { user: command.user, agent: actor } }
    case 'stamp-element-id':
      return { actor, kind: 'annotation', opened: !!command.typist }
    case 'stamp-element-ids':
      return { actor, kind: 'annotation' }
    default:
      return { actor, kind: 'write' }
  }
}
