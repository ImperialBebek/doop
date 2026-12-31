import { pendingPropertyCommit } from './frames/propertyCommit.ts'
import { env } from '../env.ts'
import { writeServerProperty } from './frames/serverPropertyEdit.ts'
import { withTokenRestyles } from './components/tokenRestyle.ts'
import type { SectionFrameMove } from '../../shared/sectionMoves.ts'
import type { Actor, CanvasSection, Frame } from '../../shared/types.ts'
import type { ElementChange } from '../../shared/elementEdit.ts'
import { newIdSeed } from '../../shared/elementId.ts'
import type { TokenCommand } from '../../shared/tokenCommands.ts'
import { carriedFor } from '../../shared/libraryCommands.ts'
import type { StackWrite } from '../../shared/frameStack.ts'
import type { FrameStatus } from '../../shared/frameStatuses.ts'
import * as actions from './actions.ts'
import { isActorCanvas, onCommittedWrites, whenBehind } from './actor/actorFrames.ts'
import { noteActorCanvasOpened, pendingSeed, seedNewActorCanvas } from './actor/actorCanvases.ts'
import { actorFeeding, applyCommittedWrite, catchUpTo, recover, runOnActor } from './actor/actorHost.ts'
import { onActorMade, onActorOpened } from './actor/actorLoad.ts'
import { wireEditSettings } from './actor/actorEditSettings.ts'
import { heldFaces, libraryOfCanvas } from '../assets/fontLibrary.ts'
import { requireFeeder } from './actor/actorWriters.ts'
import { deliverBrowserCommit, editPropertyThroughActor, editThroughActor } from './actor/actorBrowserEdits.ts'
import { browserEditSettingsFor } from './actor/actorDryRun.ts'
import {
  ComponentError,
  importComponent,
  pullIntoConsumer,
  syncComponent,
  waitingLibraryUpdates,
  createComponents,
  deleteComponent,
  unbalancedEdit,
  type CommandIds,
  type CreateFromElement,
  type CreateFromHtml,
  type InsertInput,
  type InstanceChange,
  type UpdateInput,
  detachAllInstances,
} from './components/componentActions.ts'
import { writeDocument } from './frames/frameEdit.ts'
import {
  createComponentFromElement,
  createComponentFromHtml,
  mainFrameOf,
  restoreComponentVersion,
  restoreComponent,
  updateComponent,
} from './frames/frameComponents.ts'
import { changeInstances, detachInFrame, insertInstance } from './frames/frameInstances.ts'
import { restoreVersion } from './frames/frameRestore.ts'
import { appendChunk, settleStream } from './frames/frameStream.ts'
import { inOrder, writesAhead, type Turn } from './frames/frameChange/order.ts'
import { onlyInPlace } from './frames/frameChange/place.ts'
import { frameAssets, INLINE_REFUSAL } from './frames/frameAssets.ts'
import { refuseOverTyping } from './frames/frameInUse.ts'
import { FRAME_CHANGED, FrameVersionConflict, WriteRefusedError } from '../lib/writeRefusal.ts'
import * as propagation from './frames/propagation.ts'
import { newInlineData, type Existing, type Surface } from '../../shared/inlineData.ts'
import { componentMarkup, componentUpdateFields, storedHtmlOf, submittedText } from './frames/inlineData.ts'
import { storable } from '../../shared/storableText.ts'
import * as persist from '../db/persist.ts'
import { detached, inTransaction, storeRow, transaction } from '../db/writes/journal.ts'
import type { FrameMetaPatch } from './pageTools.ts'
import { store } from './store.ts'
import { runOperation, WorkBudgetError } from './workBudget.ts'
import {
  answerWrite,
  toResult,
  type DetailsResult,
  type DocumentResult,
  type InlineRefusal,
  type WriteAnswer,
  type WriteResult,
} from './writeAnswers.ts'
import {
  beforeOf,
  detailsCommandOf,
  detailsFilingOf,
  documentCommandOf,
  tokenCommandOf,
  type Before,
  type DetailsWrite,
  type DocumentWrite,
  type TokenWrite,
} from './writeCommands.ts'

export type CreateFrameCommand = {
  type: 'create-frame'
  browser?: true
  input: Parameters<typeof actions.createFrame>[1]
  actor: Actor
  uploaderId?: string
  /** The surface determines which inline data the host must reject. */
  inline?: Surface
}

export type WriteFrameCommand = {
  type: 'write-frame'
  /** A frame PATCH. Imports and design sync can also write as a user. */
  browser?: true
  frameId: string
  patch: Parameters<typeof actions.updateFrame>[1]
  actor: Actor
  uploaderId?: string
  /** Explicit whole-document replacements start a new history burst. */
  replace?: boolean
  ifUpdatedAt?: number
  /** The writer checks for new inline data against its own copy. */
  inline?: Surface
}

export type EditFrameHtmlCommand = {
  type: 'edit-frame-html'
  frameId: string
  find: string
  replace: string
  actor: Actor
  inline: Surface
}

export type EditElementCommand = ElementChange & {
  type: 'edit-element'
  frameId: string
  actor: Actor
}

export type FrameMetaCommand = {
  type: 'frame-meta'
  frameId: string
  patch: FrameMetaPatch
  actor: Actor
}

type MoveFramesCommand = {
  type: 'move-frames'
  pageId: string
  frames: SectionFrameMove[]
  sections: CanvasSection[]
  actor: Actor
}

/** Several frames' places in their page's stack, all or none. */
export type RestackFramesCommand = {
  type: 'restack-frames'
  frames: StackWrite[]
  actor: Actor
}

export type SetApprovalCommand = ({ status: FrameStatus } | { ready: boolean }) & {
  type: 'set-approval'
  frameId: string
  user: { id: string; name: string }
  /** the version the person reviewed: signed off only while the frame is still at it */
  ifUpdatedAt?: number
}

export type AgentApprovalCommand = {
  type: 'agent-approval'
  frameId: string
  status: string
  user: { id: string; name: string }
  actor: Actor
}

export type DeleteFrameCommand = {
  type: 'delete-frame'
  frameId: string
  actor: Actor
  ifUpdatedAt?: number
}

export type RestoreVersionCommand = {
  type: 'restore-version'
  frameId: string
  versionId: string
  actor: Actor
}

/** The caller supplies the ID so either host stamps the same value. `like` is the live element excerpt. */
export type StampElementIdCommand = {
  type: 'stamp-element-id'
  frameId: string
  selector: string
  by: string
  like?: string
  elementId: string
  /** Opening text in the editor attributes the change to the person typing. */
  typist?: Actor
  ifUpdatedAt?: number
}

export type StampElementIdsCommand = {
  type: 'stamp-element-ids'
  frameId: string
  selectors: string[]
  ids: string[]
}

/** The copy survives caller rollback. On actor canvases, add the page only after the frames commit. */
export type CopyPageCommand = {
  type: 'copy-page'
  pageId: string
  actor: Actor
}

/** Check the chunk together with the stream tail because inline data can span chunks. */
export type AppendFrameHtmlCommand = {
  type: 'append-frame-html'
  frameId: string
  chunk: string
  actor: Actor
  start?: boolean
  done?: boolean
  ifUpdatedAt?: number
  inline?: Surface
}

/** Match lastActivity so a new chunk cancels a pending settle. */
export type SettleStreamCommand = { type: 'settle-stream'; frameId: string; lastActivity: number }

/** Close without settling if the final pass failed. */
export type CloseStreamCommand = { type: 'close-stream'; frameId: string; lastActivity: number }

export type CreateTokensCommand = ServerTokenCommand<'create-tokens'>

/** Renaming can rewrite references even on canvases that compose token values at read time. */
export type SetTokensCommand = ServerTokenCommand<'set-tokens'>

/** Renames also update theme references in frames. */
export type SetTokenThemesCommand = ServerTokenCommand<'set-token-themes'>

type ServerTokenCommand<T extends TokenCommand['type']> = Omit<Extract<TokenCommand, { type: T }>, 'by'> & {
  actor: Actor
}

export type CreateComponentCommand = {
  type: 'create-component'
  from: ({ kind: 'html' } & CreateFromHtml) | ({ kind: 'element' } & CreateFromElement)
  actor: Actor
  /** Only compute a component view when requested. */
  view?: boolean
  ids?: CommandIds
}

/** A refused entry does not prevent later entries from being created. */
export type CreateComponentsCommand = {
  type: 'create-components'
  entries: CreateFromHtml[]
  actor: Actor
  view?: boolean
  ids?: CommandIds
}

export type UpdateComponentCommand = {
  type: 'update-component'
  component: string
  input: UpdateInput
  actor: Actor
  view?: boolean
  /** where the update writes a new main (it had lost its own) */
  ids?: CommandIds
}

export type DeleteComponentCommand = { type: 'delete-component'; component: string; actor: Actor; ids?: CommandIds }

export type RestoreComponentCommand = {
  type: 'restore-component'
  component: string
  actor: Actor
  view?: boolean
  ids?: CommandIds
}

/** A component put back to one of its earlier revisions, as a new revision. */
export type RestoreComponentVersionCommand = {
  type: 'restore-component-version'
  component: string
  rev: number
  actor: Actor
  view?: boolean
  ids?: CommandIds
}

export type InsertInstanceCommand = { type: 'insert-instance'; input: InsertInput; actor: Actor; ids?: CommandIds }

/** Read the optional instance view in the same step as the write. */
export type ChangeInstancesCommand = {
  type: 'change-instances'
  frameId: string
  changes: InstanceChange[]
  actor: Actor
  view?: boolean
  ids?: CommandIds
  /** Detach every matching instance before applying individual changes. */
  detachComponents?: string[]
}

/** Propagation skips frames that are streaming or unloaded. */
export type PropagateFrameCommand = {
  type: 'propagate-frame'
  turn?: propagation.FrameTurn
  frameId: string
  componentIds: string[]
  actor: Actor
}

/** Defer detaching until the stream closes. */
export type DetachFrameCommand = {
  type: 'detach-frame'
  turn?: propagation.FrameTurn
  frameId: string
  componentIds: string[]
  actor: Actor
}

/** The result describes queued work. Frames may still contain instances when the call returns. */
export type DetachInstancesCommand = {
  type: 'detach-instances'
  component: string
  actor: Actor
  frames?: boolean
}

export type CanvasWrite =
  | PropagateFrameCommand
  | DetachFrameCommand
  | DetachInstancesCommand
  | InsertInstanceCommand
  | ChangeInstancesCommand
  | LibraryWrite
  | CreateComponentCommand
  | CreateComponentsCommand
  | UpdateComponentCommand
  | DeleteComponentCommand
  | RestoreComponentCommand
  | RestoreComponentVersionCommand
  | CreateTokensCommand
  | SetTokensCommand
  | SetTokenThemesCommand
  | CreateFrameCommand
  | AppendFrameHtmlCommand
  | SettleStreamCommand
  | CloseStreamCommand
  | WriteFrameCommand
  | EditFrameHtmlCommand
  | EditElementCommand
  | FrameMetaCommand
  | MoveFramesCommand
  | RestackFramesCommand
  | SetApprovalCommand
  | AgentApprovalCommand
  | DeleteFrameCommand
  | RestoreVersionCommand
  | StampElementIdCommand
  | StampElementIdsCommand
  | CopyPageCommand

export { FRAME_CHANGED, FrameVersionConflict }

export class CanvasMismatchError extends Error {
  constructor(canvasId: string, frameId: string) {
    super(`frame ${frameId} is not on canvas ${canvasId}`)
    this.name = 'CanvasMismatchError'
  }
}

/**
 * Callers must authorize the source. Library imports stay linked to a publication. Other imports get an
 * independent main.
 */
export type ImportComponentCommand = {
  type: 'import-component'
  from: string
  component: string
  actor: Actor
  view?: boolean
  ids?: CommandIds
}

/** Linked components follow publications. Copies sync from the live source. */
export type SyncComponentCommand = {
  type: 'sync-component'
  component: string
  /** the canvases the caller may read (`readableSources`): a copied component is pulled only
   *  from one of these */
  readable: readonly string[]
  actor: Actor
  view?: boolean
  ids?: CommandIds
}

/** Every workspace-library update waiting on the canvas pulled, all or none. */
export type SyncLibraryUpdatesCommand = {
  type: 'sync-library-updates'
  readable: readonly string[]
  actor: Actor
  view?: boolean
}

/** A refusal keeps earlier updates on this canvas. Other errors roll back the entire pull. */
export type PullLibraryCommand = { type: 'pull-library'; library: string; actor: Actor }

/** Keep existing canvas tokens when names collide. */
export type CarryLibraryTokensCommand = { type: 'carry-library-tokens'; components: readonly string[]; actor: Actor }

export type LibraryWrite =
  | ImportComponentCommand
  | SyncComponentCommand
  | SyncLibraryUpdatesCommand
  | PullLibraryCommand
  | CarryLibraryTokensCommand

const libraryHost = {
  'import-component': (canvasId, { from, component, actor, ids }) => ({
    component: importComponent(canvasId, from, component, actor, seeded(ids)),
  }),
  'sync-component'(canvasId, { component, actor, readable, ids }) {
    const sources = new Set(readable)
    return syncComponent(canvasId, component, actor, (id) => sources.has(id), seeded(ids))
  },
  'sync-library-updates'(canvasId, { actor, readable }) {
    const canvas = store.getCanvas(canvasId)
    if (!canvas) throw new ComponentError('canvas not found')
    const waiting = waitingLibraryUpdates(canvas)
    const sources = new Set(readable)
    /* Pulling one component may also update a dependency later in the list. */
    const updated = transaction(() =>
      waiting.flatMap((def) => {
        const result = syncComponent(canvasId, def.id, actor, (id) => sources.has(id))
        return result.updated ? [result.component] : []
      }),
    )
    return { waiting: waiting.length, updated }
  },
  'pull-library'(canvasId, command) {
    const canvas = store.getCanvas(canvasId)
    const library = store.getCanvas(command.library)
    return canvas && library && transaction(() => pullIntoConsumer(canvas, library, command.actor))
  },
  'carry-library-tokens': (canvasId, command) => {
    const adopted = carriedFor(store.getComponents(canvasId), command.components)
    return actions.carryLibraryTokens(canvasId, adopted, command.actor)
  },
} satisfies Pick<LocalHost, LibraryWrite['type']>

/** Pass the caller's read permissions as data so either host can enforce them. */
export async function readableSources(
  canvasId: string,
  canRead: (canvasId: string) => boolean | Promise<boolean>,
): Promise<string[]> {
  const sources = [
    ...new Set(store.getComponents(canvasId).flatMap((def) => (def.source ? [def.source.canvasId] : []))),
  ]
  const readable = await Promise.all(sources.map(async (id) => canRead(id)))
  return sources.filter((_, index) => readable[index])
}

/** Runs after commit. A failed token import cannot roll back the frame. */
function carryAdoptedTokens(canvasId: string, components: string[], actor: Actor) {
  runCanvasWrite(canvasId, { type: 'carry-library-tokens', components, actor }).catch((error: unknown) =>
    console.error(`[library] could not carry the tokens of components taken up on ${canvasId}`, error),
  )
}

type LocalHost = {
  [Type in CanvasWrite['type']]: (
    canvasId: string,
    command: Extract<CanvasWrite, { type: Type }>,
    before: Before,
  ) => WriteResult<Type> | Promise<WriteResult<Type>>
}

const local = {
  ...libraryHost,
  'create-component': (canvasId, { from, actor, ids }) =>
    from.kind === 'html'
      ? createComponentFromHtml(canvasId, from, actor, seeded(ids))
      : createComponentFromElement(canvasId, from, actor, seeded(ids)),
  'insert-instance': (canvasId, { input, actor, ids }) => insertInstance(canvasId, input, actor, seeded(ids)),
  'change-instances': (canvasId, command) => changeInstances(canvasId, { ...command, ids: seeded(command.ids) }),
  'propagate-frame': (canvasId, command) =>
    actions.propagateIntoFrame(canvasId, command.frameId, command.componentIds, command.actor, command.turn),
  'detach-frame': detachInFrame,
  'detach-instances': (canvasId, { component, actor }) => detachAllInstances(canvasId, component, actor),
  'create-components': (canvasId, { entries, actor, ids }) => createComponents(canvasId, entries, actor, seeded(ids)),
  'update-component': (canvasId, { component, input, actor, ids }) =>
    updateComponent(canvasId, component, input, actor, seeded(ids)),
  'delete-component': (canvasId, { component, actor, ids }) => deleteComponent(canvasId, component, actor, seeded(ids)),
  'restore-component': (canvasId, { component, actor, ids }) =>
    restoreComponent(canvasId, component, actor, seeded(ids)),
  'restore-component-version': (canvasId, { component, rev, actor, ids }) =>
    restoreComponentVersion(canvasId, component, rev, actor, seeded(ids)),
  'create-frame': documentLocally,
  'write-frame': documentLocally,
  'edit-frame-html': documentLocally,
  'edit-element': documentLocally,
  'append-frame-html': (_canvasId, command) => appendLocally(command),
  'settle-stream': (_canvasId, command) => settleStream(command),
  'close-stream': (_canvasId, command) => actions.closeStream(command.frameId, command.lastActivity),
  'create-tokens': tokensLocally,
  'set-tokens': tokensLocally,
  'set-token-themes': tokensLocally,
  'frame-meta': detailsLocally,
  'move-frames': (canvasId, command, before) =>
    transaction(() => {
      const result = detailsLocally(canvasId, command, before)
      if (result?.ok) {
        const moved = command.frames.map(({ id }) => store.getFrame(id)!)
        storeRow(canvasId, (rows) => persist.saveFramePositions(rows, canvasId, moved))
        actions.setSections(canvasId, command.pageId, command.sections, command.actor)
      }
      return result
    }),
  'restack-frames': detailsLocally,
  'set-approval': detailsLocally,
  'agent-approval': detailsLocally,
  'delete-frame': detailsLocally,
  'restore-version': (_canvasId, command) => restoreVersion(command),
  'stamp-element-id': (canvasId, command) =>
    actions.ensureElementId(command.frameId, command.selector, command.by, command.like, command.elementId, {
      typist: command.typist,
      overtaken: () => checkCommand(canvasId, command),
    }),
  'stamp-element-ids': async (_canvasId, command) =>
    toResult(await actions.stampElementIds(command.frameId, command.selectors, command.ids)),
  'copy-page': (canvasId, command) => actions.copyPageLocally(canvasId, command.pageId, command.actor),
} satisfies LocalHost

/** Undefined means the frame or canvas is missing. For restore-version, null means the version is missing. */
export type CanvasWriteResults = {
  [Type in keyof typeof local]: WriteAnswer<Type, Awaited<ReturnType<(typeof local)[Type]>>>
}

export const WRITE_COMMANDS = Object.keys(local)

function runLocally(canvasId: string, command: CanvasWrite): unknown {
  const before = beforeOf(canvasId, command)
  /*
   * TypeScript loses the correlation between the command and its handler at lookup. The table checks each pair
   * with satisfies.
   */
  const handler = local[command.type] as (canvasId: string, command: CanvasWrite, before: Before) => unknown
  return answered(canvasId, command, handler(canvasId, command, before), before)
}

function answered(canvasId: string, command: CanvasWrite, result: unknown, before: Before): unknown {
  const answer = (done: unknown) => answerWrite(canvasId, command, done, before)
  return result instanceof Promise ? result.then(answer) : answer(result)
}

type MayCheckInline<C> = 'inline' extends keyof C
  ? [Exclude<C['inline' & keyof C], undefined>] extends [never]
    ? false
    : true
  : false

/** What this command answers: an inline-data refusal exactly when it may carry `inline`. */
export type CanvasWriteResult<C extends CanvasWrite> =
  MayCheckInline<C> extends true ? CanvasWriteResults[C['type']] : Exclude<CanvasWriteResults[C['type']], InlineRefusal>

/** Undefined until the operation creating the actor canvas commits. Never fall back to a local write. */
function writerOf(canvasId: string): 'actor' | 'server' | undefined {
  if (isActorCanvas(canvasId)) return 'actor'
  return store.getCanvas(canvasId)?.frameStore === 'actor' ? undefined : 'server'
}

export async function settleSectionMove(canvasId: string) {
  if (writerOf(canvasId) === 'actor') await recover(canvasId)
}

/** Only the actor can check a retry's version. The original edit may already have advanced it. */
export function retriedBrowserEdit(frameId: string, requestId: string) {
  const frame = store.getFrame(frameId)
  if (!frame || writerOf(frame.canvasId) !== 'actor') return undefined
  return (target: Frame, body: Record<string, unknown>, actor: Actor) =>
    editThroughActor(target.canvasId, target.id, body, requestId, actor)
}

/** Direct edits carry strict intent and a stable principal, not a document
 * or a set of client-supplied definitions. Never sanitize or reroute an ID
 * into a different operation on retry. */
export async function runPropertyWrite(frame: Frame, input: unknown, actor: Actor, principal: string) {
  const { canvasId } = frame
  /* a whole save that came first may still be on a worker */
  await writesAhead({ changes: [frame] })
  const revisions = store.revisions.gate(canvasId)
  if (revisions) await revisions
  const seed = pendingSeed(canvasId)
  if (seed) await seed
  const writer = store.getCanvas(canvasId) && store.getFrame(frame.id) === frame ? writerOf(canvasId) : undefined
  if (!writer) return { kind: 'conflict', reason: 'The canvas or writer changed.' } as const
  return writer === 'actor'
    ? editPropertyThroughActor(frame, input, actor, principal)
    : writeServerProperty(frame, input, actor, principal)
}

/**
 * Send the intended edit to the canvas's writer. Computing a replacement from the server's copy can overwrite
 * a newer actor revision. Await inside the caller's operation so a rejection can roll back local changes.
 */
export function runCanvasWrite<const C extends CanvasWrite>(
  canvasId: string,
  submitted: C,
): Promise<CanvasWriteResult<C>> {
  /* Enforce Postgres storage constraints on both hosts. */
  const command = storable(submitted)
  return dispatch(canvasId, command).catch(async (error: unknown) => {
    if (!(error instanceof WriteRefusedError) || !error.abandoned) throw error
    await settleAbandoned({ ...error.abandoned, canvasId })
    return dispatch(canvasId, command)
  })
}

function dispatch<const C extends CanvasWrite>(canvasId: string, command: C): Promise<CanvasWriteResult<C>> {
  try {
    checkCommand(canvasId, command)
    const committing = pendingPropertyCommit(canvasId)
    if (committing) {
      // An unversioned document submitted before the property change was visible
      // must not overwrite it just because we delayed its dispatch.
      const frame =
        command.type === 'write-frame' && command.patch.html !== undefined ? store.getFrame(command.frameId) : undefined
      const version = frame?.updatedAt
      return committing.then(() => {
        if (frame && frame.updatedAt !== version) throw new FrameVersionConflict(frame)
        return dispatch(canvasId, command)
      })
    }
    const unbalanced = command.type === 'edit-frame-html' && unbalancedEdit(command.find, command.replace)
    if (unbalanced) return Promise.resolve({ ok: false, unbalanced } as CanvasWriteResult<C>)
    /* Stale saves may need the component revision the instance was based on. */
    const revisions = store.revisions.gate(canvasId)
    if (revisions) return revisions.then(() => dispatch(canvasId, command))
    const writer = writerOf(canvasId)
    if (!writer) throw new Error(`canvas ${canvasId} is on an actor: write it once the operation that made it commits`)
    if ((command.type === 'create-frame' || command.type === 'write-frame') && !command.inline) {
      const pending = prepareFrameWrite(canvasId, command, writer === 'actor')
      if (pending) return pending as Promise<CanvasWriteResult<C>>
    }
    const canvas = store.getCanvas(canvasId)
    if (canvas && writer === 'actor') {
      const seed = pendingSeed(canvasId)
      if (seed) return seed.then(() => dispatch(canvasId, command))
      return runOnActor(canvas, command) as Promise<CanvasWriteResult<C>>
    }
    return Promise.resolve(takeTurn(canvasId, command, () => runLocally(canvasId, command))) as Promise<
      CanvasWriteResult<C>
    >
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

/** Preserve submission order even when a worker prepares the document. */
const WRITES_HTML: ReadonlySet<CanvasWrite['type']> = new Set([
  'write-frame',
  'edit-frame-html',
  'edit-element',
  'append-frame-html',
  'settle-stream',
  'close-stream',
  'change-instances',
  'restore-version',
  'stamp-element-id',
  'stamp-element-ids',
])

/** Component changes wait for writes that are still using the previous definitions. */
const WRITES_COMPONENTS: ReadonlySet<CanvasWrite['type']> = new Set([
  'create-component',
  'create-components',
  'update-component',
  'delete-component',
  'restore-component',
  'restore-component-version',
])

const WRITES_MAIN: ReadonlySet<CanvasWrite['type']> = new Set([
  'update-component',
  'restore-component',
  'restore-component-version',
])

function frameWritten(canvasId: string, command: CanvasWrite): Frame | undefined {
  if (command.type === 'insert-instance') return store.getFrame(command.input.frameId)
  if (command.type === 'create-component')
    return command.from.kind === 'element' ? store.getFrame(command.from.frameId) : undefined
  if (WRITES_MAIN.has(command.type) && 'component' in command) return mainFrameOf(canvasId, String(command.component))
  return 'frameId' in command && WRITES_HTML.has(command.type) ? store.getFrame(command.frameId) : undefined
}

function elementNamed(command: CanvasWrite): string | undefined {
  if (command.type === 'insert-instance') return command.input.target
  if (command.type === 'create-component' && command.from.kind === 'element') return command.from.element
  return undefined
}

function takeTurn(canvasId: string, command: CanvasWrite, write: () => unknown) {
  const turn = turnOf(canvasId, command)
  if (!writesAhead(turn)) return inOrder(turn, write)
  const frame = frameWritten(canvasId, command)
  const checkPlace = frame && onlyInPlace(frame, elementNamed(command))
  return inOrder(turn, () => {
    /* what was so when it was submitted may not be so any more */
    checkCommand(canvasId, command)
    checkPlace?.()
    requireFeeder(canvasId, 'a write that waited its turn')
    return write()
  })
}

/** A frame is written from the canvas's components, so it waits for a change of theirs, and that for the frame. Writes
 *  of two frames do not wait for each other. */
function turnOf(canvasId: string, command: CanvasWrite): Turn {
  const canvas = store.getCanvas(canvasId)
  const frame = frameWritten(canvasId, command)
  const frames = frame ? [frame] : []
  if (!canvas) return { changes: frames }
  if (WRITES_COMPONENTS.has(command.type)) return { changes: [...frames, canvas] }
  return { changes: frames, reads: frame || command.type === 'create-frame' ? [canvas] : [] }
}

/** Store inline files before dispatch. Local browser saves do this inside
 * their per-frame queue so each save compares against the previous one. */
function prepareFrameWrite(canvasId: string, command: CreateFrameCommand | WriteFrameCommand, onActor: boolean) {
  const frame = command.type === 'write-frame' ? store.getFrame(command.frameId) : undefined
  if (
    command.type === 'write-frame' &&
    frame &&
    command.browser &&
    command.actor.kind === 'user' &&
    !command.replace &&
    !onActor
  )
    return Promise.resolve(answered(canvasId, command, saveBrowserFrame(canvasId, frame, command), {}))
  const html = command.type === 'create-frame' ? command.input.html : command.patch.html
  if (!html || (command.type === 'write-frame' && !frame)) return
  const assets = frameAssets(canvasId, html, () => (frame ? storedHtmlOf(frame) : ''), { keep: command.browser })
  if (!assets) return
  const save = () => assets.save(command.actor.name, command.uploaderId)
  if (command.type === 'create-frame') {
    const input = { ...command.input, html: assets.html }
    return save().then(() => dispatch(canvasId, { ...command, input, inline: undefined }))
  }
  const patch = { ...command.patch, html: assets.html }
  // Do not let an upload overwrite an intervening edit.
  const ifUpdatedAt = command.ifUpdatedAt ?? frame?.updatedAt
  return save().then(() => dispatch(canvasId, { ...command, patch, ifUpdatedAt, inline: undefined }))
}

/** Component and instance commands can put markup, CSS and prop values
 * straight into frames without submitting a whole document. */
function checkComponentFiles(canvasId: string, command: CanvasWrite) {
  const check = (value: unknown, existing: Existing = '') => {
    if (newInlineData(submittedText(value), existing).length) throw new ComponentError(INLINE_REFUSAL)
  }
  switch (command.type) {
    case 'create-component':
      return check(command.from)
    case 'create-components':
      return check(command.entries)
    case 'update-component':
      return check(componentUpdateFields(command.input), () => componentMarkup(canvasId, command.component))
    case 'insert-instance':
      return check(command.input.props, () => componentMarkup(canvasId, undefined, command.input.frameId))
    case 'change-instances':
      return check(command.changes, () => componentMarkup(canvasId, undefined, command.frameId))
    default:
      return
  }
}

/**
 * Check routing and version when the write starts. Recheck typing at commit because opening text leaves the
 * version unchanged.
 */
function checkCommand(canvasId: string, command: CanvasWrite) {
  checkComponentFiles(canvasId, command)
  if (command.type === 'change-instances') {
    if (!env.isProduction && env.DOOP_TEST_HOOKS && env.DOOP_TEST_COMPONENT_CUTOVER)
      throw new ComponentError('Use a guarded component command. Read the frame and inspect its instances again.')
    if (command.changes.some((change) => change?.overrides !== undefined))
      throw new ComponentError(
        'Use a guarded part edit, a property or a named slot. Edit the main or detach for structural changes.',
      )
  }
  if (!('frameId' in command)) return
  const frame = store.getFrame(command.frameId)
  if (!frame) return
  if (frame.canvasId !== canvasId) throw new CanvasMismatchError(canvasId, command.frameId)
  refuseOverTyping(command)
  /* the editor sends a text that has a file in it with its whole document */
  if (command.type === 'edit-element' && newInlineData(command.html, () => storedHtmlOf(frame)).length)
    throw new WriteRefusedError(INLINE_REFUSAL)
  const version = 'ifUpdatedAt' in command ? command.ifUpdatedAt : undefined
  if (version === undefined || version === frame.updatedAt) return
  /* a browser reads from the canvas's actor, which can be ahead of the frame here: it checks the version itself */
  if (version < frame.updatedAt || !isActorCanvas(canvasId)) throw new FrameVersionConflict(frame)
}

/** The version a person's last save gave each frame. */
const lastBrowserSave = new WeakMap<Frame, number>()

/** Ordinary browser saves can arrive without a version, including a small follow-up to a large edit. One that waited
 *  its turn may follow the editor's own saves, and must not overwrite what anyone else wrote after it was submitted. */
function saveBrowserFrame(canvasId: string, frame: Frame, command: WriteFrameCommand) {
  const { frameId, actor } = command
  const submitted = frame.updatedAt
  return inOrder(turnOf(canvasId, command), () => {
    checkCommand(canvasId, command)
    if (store.getFrame(frameId) !== frame) return undefined
    requireFeeder(canvasId, 'a write that waited its turn')
    const version = frame.updatedAt
    if (version !== submitted && version !== lastBrowserSave.get(frame)) throw new FrameVersionConflict(frame)
    const check = () => {
      if (frame.updatedAt !== version) throw new FrameVersionConflict(frame)
    }
    const assets = command.patch.html
      ? frameAssets(canvasId, command.patch.html, () => storedHtmlOf(frame), { keep: true })
      : undefined
    const patch = assets ? { ...command.patch, html: assets.html } : command.patch
    const commit = (write: () => DocumentResult) => {
      if (store.getFrame(frameId) !== frame) return undefined
      const saved = write()
      if (saved?.ok) lastBrowserSave.set(frame, frame.updatedAt)
      return saved
    }
    const save = () => writeDocument(canvasId, documentCommandOf({ ...command, patch }), actor, { commit, check })
    return assets ? assets.save(actor.name, command.uploaderId).then(save) : save()
  })
}

function documentLocally(canvasId: string, submitted: DocumentWrite): DocumentResult | Promise<DocumentResult> {
  const check = () => checkCommand(canvasId, submitted)
  return writeDocument(canvasId, documentCommandOf(submitted), submitted.actor, { check })
}

function detailsLocally(canvasId: string, submitted: DetailsWrite, before: Before): DetailsResult {
  const command = store.getCanvas(canvasId) && detailsCommandOf(submitted, before)
  return toResult(command && actions.runFrameDetails(canvasId, command, detailsFilingOf(submitted, before)))
}

function tokensLocally(canvasId: string, submitted: TokenWrite) {
  const command = tokenCommandOf(submitted)
  return withTokenRestyles(canvasId, command, (prepared) =>
    actions.runTokens(canvasId, command, submitted.actor, prepared),
  )
}

/** Supply the same seed to either host for reproducible element IDs and part keys. */
function seeded(ids: CommandIds | undefined): CommandIds {
  return { ...ids, seed: ids?.seed ?? newIdSeed() }
}

function appendLocally(command: AppendFrameHtmlCommand): DocumentResult | Promise<DocumentResult> {
  const frame = store.getFrame(command.frameId)
  if (!frame) return undefined
  const { canvasId } = frame
  return appendChunk(frame, command, () => checkCommand(canvasId, command))
}

export type CreateImportedFrame = (
  canvasId: string,
  input: CreateFrameCommand['input'],
  actor: Actor,
) => Promise<Frame | undefined>

/** The rejections of imports' own writes, told apart from the imports' own failures */
const importWriteFailures = new WeakSet<Error>()

/**
 * Use a savepoint inside an operation and a standalone commit otherwise. Mark failures so importers propagate
 * them past capture and download error handlers.
 */
export async function runImportWrite<const C extends CanvasWrite>(
  name: string,
  canvasId: string,
  command: C,
): Promise<CanvasWriteResult<C>> {
  try {
    if (inTransaction()) return await transaction(() => runCanvasWrite(canvasId, command))
    return await runOperation(name, canvasId, () => runCanvasWrite(canvasId, command))
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    importWriteFailures.add(failure)
    throw failure
  }
}

export function isImportWriteFailure(error: unknown): error is Error {
  return error instanceof Error && importWriteFailures.has(error)
}

/** A refused frame leaves earlier frames intact. Exhausting a shared request budget aborts the whole operation. */
export async function landImportFrame<const C extends CanvasWrite>(
  name: string,
  canvasId: string,
  command: C,
): Promise<{ ok: true; result: CanvasWriteResult<C> } | { ok: false; error: Error }> {
  const inside = inTransaction()
  try {
    return { ok: true, result: await runImportWrite(name, canvasId, command) }
  } catch (error) {
    if (!(error instanceof Error) || (inside && error instanceof WorkBudgetError)) throw error
    return { ok: false, error }
  }
}

let settling = false

/** Budget failures skip retries and close the stream unsettled. */
export const SETTLE_ATTEMPTS = 3
export const SETTLE_RETRY_MS = [1_000, 5_000] as const
const failedSettles = new Map<string, { lastActivity: number; attempts: number; retryAt: number }>()

export function settleRetriesPending(): number {
  return failedSettles.size
}

/**
 * Recheck lastActivity before settling. Leave final cleanup to the next write if settling fails. The timer has
 * no rejection handler.
 */
export async function settleIdleStreams(now = Date.now()): Promise<void> {
  if (settling) return
  settling = true
  try {
    for (const frameId of failedSettles.keys()) if (!actions.isFrameMidStream(frameId)) failedSettles.delete(frameId)
    for (const idle of actions.idleStreams(now)) await settleOne(idle, now)
  } catch (error) {
    console.error('[streams] settling idle streams failed', error)
  } finally {
    settling = false
  }
}

function endStream(type: 'settle-stream' | 'close-stream', { frameId, canvasId, lastActivity }: actions.IdleStream) {
  const name = `${type === 'settle-stream' ? 'settle' : 'close'} stream of frame ${frameId}`
  /* a frame that is gone has no canvas to route by; its stream only closes */
  return runOperation(name, canvasId, () => runCanvasWrite(canvasId ?? '', { type, frameId, lastActivity }))
}

/**
 * Actor streams can outlive a server restart. Close an abandoned stream even if settling fails so the blocked
 * write can retry.
 */
async function settleAbandoned(idle: actions.IdleStream) {
  try {
    await detached(() => endStream('settle-stream', idle))
  } catch (error) {
    console.error(`[streams] settling the stream of frame ${idle.frameId} failed`, error)
    await detached(() => endStream('close-stream', idle))
  }
}

async function settleOne(idle: actions.IdleStream, now: number) {
  const { frameId, lastActivity } = idle
  const failed = failedSettles.get(frameId)
  if (failed?.lastActivity === lastActivity && now < failed.retryAt) return
  try {
    await endStream('settle-stream', idle)
    failedSettles.delete(frameId)
  } catch (error) {
    if (error instanceof WorkBudgetError) {
      failedSettles.delete(frameId)
      console.error(`[streams] ${error.message}`)
      return closeUnsettled(idle, 'its settling ran out of work budget')
    }
    const attempts = failed?.lastActivity === lastActivity ? failed.attempts + 1 : 1
    if (attempts === 1) console.error(`[streams] settling the stream of frame ${frameId} failed`, error)
    if (attempts < SETTLE_ATTEMPTS) {
      const wait = SETTLE_RETRY_MS[attempts - 1] ?? SETTLE_RETRY_MS[1]
      failedSettles.set(frameId, { lastActivity, attempts, retryAt: now + wait })
      return
    }
    failedSettles.delete(frameId)
    return closeUnsettled(idle, `its settling failed ${attempts} times`)
  }
}

/** Close a stream without settling it; never throws, whatever goes wrong. */
async function closeUnsettled(idle: actions.IdleStream, why: string) {
  try {
    const closed = await endStream('close-stream', idle)
    if (closed) console.error(`[streams] closed the stream of frame ${idle.frameId} unsettled: ${why}`)
  } catch (error) {
    console.error('[streams] could not close', idle.frameId, error)
  }
}

let wired = false

/** Wire once at boot. Idle streams cannot settle before this runs. */
export function wireCanvasWrites() {
  if (wired) return
  wired = true
  actions.settleIdleStreamsWith((now) => void settleIdleStreams(now))
  actions.carryAdoptedTokensWith(carryAdoptedTokens)
  onActorOpened(noteActorCanvasOpened)
  onActorMade(seedNewActorCanvas)
  store.keepActorCanvasWhile(actorFeeding)
  whenBehind(catchUpTo)
  /* Refresh settings on the next open for unloaded canvases. */
  wireEditSettings({
    settings: (canvasId) => {
      const canvas = store.canvasIfLoaded(canvasId)
      const library = canvas && libraryOfCanvas(canvas)
      /* sent once its fonts are read (`noteFontLibraryChanged`), never without them */
      return canvas && (!library || heldFaces(library)) ? browserEditSettingsFor(canvas) : undefined
    },
    onActor: isActorCanvas,
    library: (canvasId) => {
      const canvas = store.canvasIfLoaded(canvasId)
      return canvas && libraryOfCanvas(canvas)
    },
  })
  onCommittedWrites(
    (canvasId, event) =>
      void (
        event.source.kind === 'browser' ? deliverBrowserCommit(canvasId, event) : applyCommittedWrite(canvasId, event)
      ).catch((error: unknown) => console.error('[canvas actors] could not apply a committed write', canvasId, error)),
  )
}

/* Queue work must use the same writer as foreground edits. */
propagation.routeFrameTask('propagate', (canvasId, frameId, componentIds, actor, turn) =>
  runCanvasWrite(canvasId, { type: 'propagate-frame', frameId, componentIds, actor, turn }),
)
propagation.routeFrameTask('detach', (canvasId, frameId, componentIds, actor, turn) =>
  runCanvasWrite(canvasId, { type: 'detach-frame', frameId, componentIds, actor, turn }),
)
