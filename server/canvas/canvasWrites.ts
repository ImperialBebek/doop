import { pendingPropertyCommit } from './frames/propertyCommit.ts'
import { env } from '../env.ts'
import { writeServerProperty } from './frames/serverPropertyEdit.ts'
import { withTokenRestyles } from './components/tokenRestyle.ts'
import type { Actor, Frame } from '../../shared/types.ts'
import type { ElementChange } from '../../shared/elementEdit.ts'
import { newIdSeed } from '../../shared/elementId.ts'
import type { TokenCommand } from '../../shared/tokenCommands.ts'
import { carriedFor } from '../../shared/libraryCommands.ts'
import type { StackWrite } from '../../shared/frameStack.ts'
import type { FrameStatus } from '../../shared/frameStatuses.ts'
import * as actions from './actions.ts'
import type { PreparedEdit } from './actions/frames.ts'
import { isActorCanvas, onCommittedWrites, whenBehind } from './actor/actorFrames.ts'
import { noteActorCanvasOpened, pendingSeed, seedNewActorCanvas } from './actor/actorCanvases.ts'
import { actorFeeding, applyCommittedWrite, catchUpTo, runOnActor } from './actor/actorHost.ts'
import { onActorMade, onActorOpened } from './actor/actorLoad.ts'
import { wireEditSettings } from './actor/actorEditSettings.ts'
import { requireFeeder } from './actor/actorWriters.ts'
import { deliverBrowserCommit, editPropertyThroughActor, editThroughActor } from './actor/actorBrowserEdits.ts'
import { browserEditSettingsFor } from './actor/actorDryRun.ts'
import type { ComponentDef } from '../../shared/components.ts'
import {
  catalogEntry,
  ComponentError,
  importComponent,
  pullIntoConsumer,
  syncComponent,
  waitingLibraryUpdates,
  touchedFrames,
  createComponents,
  deleteComponent,
  editFrameHtml,
  unbalancedEdit,
  type CommandIds,
  type Unbalanced,
  type CreateFromElement,
  type CreateFromHtml,
  type InsertInput,
  type InstanceChange,
  type UpdateInput,
  /* the background queue's frames, and detaching */
  detachAllInstances,
} from './components/componentActions.ts'
import { canvasPages } from '../../shared/pages.ts'
import {
  createWithWorker,
  editWithWorker,
  elementWithWorker,
  saveWithWorker,
  type SavedFrame,
} from './frames/frameEdit.ts'
import {
  createFromElementWithWorker,
  createFromHtmlWithWorker,
  mainFrameOf,
  restoreRevisionWithWorker,
  undeleteComponentWithWorker,
  updateComponentWithWorker,
} from './frames/frameComponents.ts'
import { changeWithWorker, detachWithWorker, insertWithWorker } from './frames/frameInstances.ts'
import { restoreWithWorker } from './frames/frameRestore.ts'
import { appendWithWorker, settleWithWorker, type InlineChunk } from './frames/frameStream.ts'
import { inOrder, writesAhead } from './frames/frameChange/order.ts'
import { onlyInPlace } from './frames/frameChange/place.ts'
import { frameAssets, INLINE_REFUSAL } from './frames/frameAssets.ts'
import { refuseOverTyping } from './frames/frameInUse.ts'
import { WriteRefusedError } from '../lib/writeRefusal.ts'
import { componentReuseNotes } from './components/reuseNotes.ts'
import * as propagation from './frames/propagation.ts'
import type { ElementRefusal, FrameEdit } from '../../shared/frameCommands.ts'
import { newInlineData, type Existing, type Surface } from '../../shared/inlineData.ts'
import { chunkInlineData } from '../../shared/streamCommands.ts'
import {
  componentMarkup,
  componentUpdateFields,
  describeInlineData,
  heldForms,
  inlineDataRefusal,
  storedHtmlOf,
  submittedText,
} from './frames/inlineData.ts'
import { storable } from '../../shared/storableText.ts'
import { inTransaction, transaction } from '../db/writes/journal.ts'
import { updateFrameMeta, type FrameMetaPatch } from './pageTools.ts'
import { store } from './store.ts'
import { optional, runOperation, WorkBudgetError } from './workBudget.ts'

/**
 * The one way the server writes a canvas's frames: a command, carrying what the writer wants
 * (a find-and-replace, a whole document, a move), never a document worked out from the
 * server's copy, run by the host that owns the canvas's writes. Today that is always the
 * local host: the server's own actions (server/canvas/actions.ts). The canvas actor becomes a second
 * host for the canvases it writes at the cut-over (.context/plans/actor-owns-writes.md, step
 * 5), and that host answers asynchronously; a command is shaped to be sent there as it stands.
 *
 * The contract every host keeps: `runCanvasWrite` always returns a promise, and reports a
 * failure only by rejecting it. Every caller awaits it inside an operation that awaits too
 * (an async HTTP handler, an MCP or resident tool call, a job's
 * `runOperation`), so a rejection undoes the operation as a thrown error always did
 * (server/db/writes/journal.ts).
 *
 * The local host may still write synchronously, when it is called, inside the caller's
 * operation: the write, its undo record and its `afterCommit` effects are made at the same
 * moment and in the same journal as before this entry existed. Only the error channel is the
 * promise's.
 *
 * Before a command runs, the entry checks what the caller asserts: a frame-scoped command's
 * frame is on `canvasId` (a routing key, so a frame of another canvas is refused:
 * `CanvasMismatchError`), and is still at `ifUpdatedAt` where the command carries one
 * (`FrameVersionConflict`, checked in the same synchronous step as the write).
 *
 * Covered so far: a frame's HTML and its metadata, streams (a chunk appended, an idle stream
 * settled or closed), design tokens and their themes (renames included, with the frames they
 * rewrite), component definitions (made, changed, deleted, brought back), instances (placed,
 * changed), imports and ingest
 * (`runImportWrite`, `landImportFrame`, below), the element ids comments are anchored by
 * (a new comment's, a moved one's and the boot backfill's), what a canvas takes from its
 * workspace library or another canvas (a component imported, one or every waiting update
 * pulled, a library's publication pulled into each canvas using it, and the tokens an adopted
 * component brings), and the background queue: each frame's turn of propagation and detaching
 * (`propagate-frame`, `detach-frame`, routed as this module loads, at the end of the file), and
 * detaching every instance (`detach-instances`). Publishing a library writes the library's
 * publication, not a canvas, and stays outside.
 *
 * A command an agent sends carries the surface it came from (`inline`), and the host checks
 * the HTML it adds for inline data against the frame as the host holds it, by that surface's
 * rule (server/canvas/frames/inlineData.ts): the command never depends on the caller's copy of the frame.
 */

/** A frame created on the canvas (actions.createFrame). */
export type CreateFrameCommand = {
  type: 'create-frame'
  /** A frame POST: a person's editor made it, or brought it back. */
  browser?: true
  input: Parameters<typeof actions.createFrame>[1]
  actor: Actor
  uploaderId?: string
  /** an agent's frame: refused, nothing written, if its HTML holds inline data */
  inline?: Surface
}

/** A frame's HTML and metadata written as given (actions.updateFrame). `replace` marks a
 *  deliberate whole-document write (set_frame_html), which always opens a history burst. */
export type WriteFrameCommand = {
  type: 'write-frame'
  /** A frame PATCH. Imports and design sync can also write as a user. */
  browser?: true
  frameId: string
  patch: Parameters<typeof actions.updateFrame>[1]
  actor: Actor
  uploaderId?: string
  replace?: boolean
  /** written only while the frame is still at this version */
  ifUpdatedAt?: number
  /** an agent's write: refused, nothing written, if its HTML adds inline data the frame did
   *  not hold, by that surface's rule (`heldOf`) */
  inline?: Surface
}

/** One exact find-and-replace in a frame's HTML, matched against the frame as the host holds
 *  it (componentActions.editFrameHtml), and refused when the result adds inline data the
 *  frame did not hold (server/canvas/frames/inlineData.ts, worded for the surface in `inline`). */
export type EditFrameHtmlCommand = {
  type: 'edit-frame-html'
  frameId: string
  find: string
  replace: string
  actor: Actor
  inline: Surface
}

/** One element of a frame, by its id, given the markup a person typed into it or an undo puts back. It goes into the
 *  frame as the host holds it, so nothing else in the frame is written over (shared/elementEdit.ts). */
export type EditElementCommand = ElementChange & {
  type: 'edit-element'
  frameId: string
  actor: Actor
}

/** Rename, move, resize, turn or (un)lock a frame, or move it to another page
 *  (pageTools.updateFrameMeta, which checks the patch first). */
export type FrameMetaCommand = {
  type: 'frame-meta'
  frameId: string
  patch: FrameMetaPatch
  actor: Actor
}

/** Several frames' places in their page's stack, all or none (actions.restackFrames). */
export type RestackFramesCommand = {
  type: 'restack-frames'
  frames: StackWrite[]
  actor: Actor
}

/** A person sets a frame's status (actions.setFrameStatus): a sign-off, its
 *  withdrawal, or any other status of the canvas's workspace. */
export type SetApprovalCommand = ({ status: FrameStatus } | { ready: boolean }) & {
  type: 'set-approval'
  frameId: string
  user: { id: string; name: string }
  /** the version the person reviewed: signed off only while the frame is still at it */
  ifUpdatedAt?: number
}

/** An agent sets a frame's status for the person it works for
 *  (actions.agentSetFrameApproval); `status` names it as findFrameStatus reads. */
export type AgentApprovalCommand = {
  type: 'agent-approval'
  frameId: string
  status: string
  user: { id: string; name: string }
  actor: Actor
}

/** A frame deleted (actions.deleteFrame). */
export type DeleteFrameCommand = {
  type: 'delete-frame'
  frameId: string
  actor: Actor
  /** deleted only while the frame is still at this version */
  ifUpdatedAt?: number
}

/** A frame put back to one of its recorded versions (server/canvas/frames/frameRestore.ts). */
export type RestoreVersionCommand = {
  type: 'restore-version'
  frameId: string
  versionId: string
  actor: Actor
}

/** The stable id of an element in a frame, stamped into it if it has none
 *  (actions.ensureElementId). `like`: the live element's excerpt, when known. `elementId`: the
 *  id to write if the element has none, minted by the caller (shared/elementId.ts
 *  `newElementId`), so every host given the command writes the same one. */
export type StampElementIdCommand = {
  type: 'stamp-element-id'
  frameId: string
  selector: string
  by: string
  like?: string
  elementId: string
  /** The person `by` is, opening this text in their editor to type in it: the room is told it is their own change, and
   *  no agent has to have seen it (server/canvas/frames/contentVersion.ts). */
  typist?: Actor
  /** written only while the frame is still at this version */
  ifUpdatedAt?: number
}

/** Several elements of one frame made addressable by id at once, in one annotation write
 *  (actions.stampElementIds): the boot backfill of comments anchored before element ids. Answers
 *  each selector's id, or that it is lost or failed; nothing for a frame being streamed into.
 *  Saved and shown when its operation commits, as every write. */
export type StampElementIdsCommand = {
  type: 'stamp-element-ids'
  frameId: string
  /** at most `MAX_STAMPS_PER_WRITE` (shared/elementIds.ts) */
  selectors: string[]
  /** the id to write for each selector, minted by the caller, as `stamp-element-id` */
  ids: string[]
}

/** A page copied with every frame on it, onto a new page right after it (actions.duplicatePage,
 *  which runs a canvas's copies one after another). Answers the copy, or undefined when the
 *  page is gone; rejects with `PageLimitError` or `GuideLimitError` on a canvas that is full.
 *  The local host stores the copy before memory changes and is not undone; on an actor canvas
 *  the actor copies the frames in one commit and the page joins the server's list
 *  as that commit is applied (server/canvas/actor/actorHostCommands.ts). */
export type CopyPageCommand = {
  type: 'copy-page'
  pageId: string
  actor: Actor
}

/** The next chunk of a stream into a frame (actions.appendFrameHtml): `start` begins it,
 *  replacing the design, `done` ends and settles it. Refused when the chunk
 *  adds inline data, read joined to the end of the stream so far (`appendLocally`). */
export type AppendFrameHtmlCommand = {
  type: 'append-frame-html'
  frameId: string
  chunk: string
  actor: Actor
  start?: boolean
  done?: boolean
  /** written only while the frame is still at this version */
  ifUpdatedAt?: number
  inline?: Surface
}

/** An idle stream settled: its frame's whole-document pass and its close (actions.settleStream).
 *  `lastActivity`: when the stream was found idle, it had last received a chunk then; one that
 *  has received one since, or been begun again, is left open (answered false). */
export type SettleStreamCommand = { type: 'settle-stream'; frameId: string; lastActivity: number }

/** A stream closed without settling, once its settling failed (actions.closeStream); only the
 *  stream found idle, as `settle-stream`. */
export type CloseStreamCommand = { type: 'close-stream'; frameId: string; lastActivity: number }

/** Design tokens added (actions.createTokens): each entry as an agent or the panel sent it,
 *  checked by the host, one result per entry. Answers the results and the canvas's tokens as
 *  this write left them. */
export type CreateTokensCommand = ServerTokenCommand<'create-tokens'>

/** Design tokens changed, renamed or deleted, in order (actions.setTokens). A rename rewrites
 *  the frames that name the token, as an annotation. A value change writes no frame where
 *  frames are stored lean (they name the token, and are composed with its value where they are
 *  rendered); one is written only where its source changes (a font face that comes or goes).
 *  Answers the results and the tokens as this write left them. */
export type SetTokensCommand = ServerTokenCommand<'set-tokens'>

/** The canvas's token themes and their order, after renaming those in `renames`
 *  (actions.setTokenThemes). A theme rename also rewrites the frames that name it
 *  (`data-doop-theme`), as an annotation. Both as sent: the host checks them, and refuses a bad
 *  list by rejecting with `TokenThemesError`, nothing written. Answers the themes and the
 *  tokens as this write left them. */
export type SetTokenThemesCommand = ServerTokenCommand<'set-token-themes'>

/** A token command of shared/tokenCommands.ts as the server's entry takes it: written by an
 *  `actor` (the room and activity need the whole of it), where a host that keeps a canvas
 *  takes the writer's name (`by`). */
type ServerTokenCommand<T extends TokenCommand['type']> = Omit<Extract<TokenCommand, { type: T }>, 'by'> & {
  actor: Actor
}

/** A component made: from new markup (its main goes on the Components page) or from an element
 *  already in a frame (it becomes the main). componentActions.createComponentFromHtml / FromElement. */
export type CreateComponentCommand = {
  type: 'create-component'
  from: ({ kind: 'html' } & CreateFromHtml) | ({ kind: 'element' } & CreateFromElement)
  actor: Actor
  /** answer a `ComponentView` too (the agent tools); REST does not ask, and pays nothing for it */
  view?: boolean
  /** the ids to write under (shared/componentCommands.ts `CommandIds`); minted here without */
  ids?: CommandIds
}

/** Several components made from new markup, in order, each its own unit: one refused (or one
 *  that nests a component the canvas does not have) is reported and the rest are still made. */
export type CreateComponentsCommand = {
  type: 'create-components'
  entries: CreateFromHtml[]
  actor: Actor
  /** answer each made entry's view, and its reuse notes, as create_components showed them */
  view?: boolean
  ids?: CommandIds
}

/** A component changed (componentActions.updateComponent): its template by find and replace
 *  or whole, its styles, name, description, props or code. */
export type UpdateComponentCommand = {
  type: 'update-component'
  component: string
  input: UpdateInput
  actor: Actor
  view?: boolean
  /** where the update writes a new main (it had lost its own) */
  ids?: CommandIds
}

/** A component deleted: no frame is written, its instances stop following it. */
export type DeleteComponentCommand = { type: 'delete-component'; component: string; actor: Actor; ids?: CommandIds }

/** A deleted component brought back, its instances linked again (a main written if it had none). */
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

/** An instance of a component placed in a frame (componentActions.insertInstance). */
export type InsertInstanceCommand = { type: 'insert-instance'; input: InsertInput; actor: Actor; ids?: CommandIds }

/** Instances in one frame changed in one step: props, overrides, resets, detaching
 *  (componentActions.changeInstances). With `view`, answers the frame's instances too, read
 *  in the write's own step (`undefined` when that is over the work budget). */
export type ChangeInstancesCommand = {
  type: 'change-instances'
  frameId: string
  changes: InstanceChange[]
  actor: Actor
  view?: boolean
  ids?: CommandIds
  /** every instance of these components in the frame cut loose first, ids or not (a
   *  detach-all's turn on a canvas actor); answered as `detached` */
  detachComponents?: string[]
}

/* ---- the background queue's frames, and detaching (server/canvas/frames/propagation.ts) ---- */

/** One frame's turn in the propagation queue (actions.propagateIntoFrame): the frame rendered
 *  again from the components that changed, or rewritten where what it stores changed too. A
 *  frame mid-stream, out of memory or not using them is left as it is. Answers the queue's
 *  `FrameOutcome`, read in the write's own step. */
export type PropagateFrameCommand = {
  type: 'propagate-frame'
  turn?: propagation.FrameTurn
  frameId: string
  componentIds: string[]
  actor: Actor
}

/** One frame's turn in the detach queue (componentActions.detachInFrame): every instance of
 *  these components in it becomes plain markup that keeps its look; a frame mid-stream is
 *  deferred until its stream closes. */
export type DetachFrameCommand = {
  type: 'detach-frame'
  turn?: propagation.FrameTurn
  frameId: string
  componentIds: string[]
  actor: Actor
}

/** Every instance of a component cut loose, in the background (componentActions.detachAllInstances):
 *  queued with the commit, a frame per turn. Answers what was queued and the ids of the frames
 *  it will rewrite; with `frames` (the agent tools, which show them), those frames too, read in
 *  the write's own step. REST does not ask. */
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
  | RestackFramesCommand
  | SetApprovalCommand
  | AgentApprovalCommand
  | DeleteFrameCommand
  | RestoreVersionCommand
  | StampElementIdCommand
  | StampElementIdsCommand
  | CopyPageCommand

/** What an edit did: the frame as written, or why nothing was. `missing`: the frame (or its
 *  canvas) is not there. */
export type EditFrameHtmlResult =
  | { ok: true; frame: Frame }
  | { ok: false; missing: true }
  | { ok: false; problem: Exclude<FrameEdit, { html: string }> }
  | UnbalancedRefusal
  | InlineRefusal

/** What an element edit did: the frame, which reads as asked now, or why nothing was written. */
export type EditElementResult =
  | { ok: true; frame: Frame }
  | { ok: false; missing: true }
  | { ok: false; element: ElementRefusal }

/** An edit that would leave `<doop-use>` or `<template>` tags unpaired: refused, nothing
 *  written, with what to do instead (componentActions.unbalancedEdit). */
export type UnbalancedRefusal = { ok: false; unbalanced: Unbalanced }

/** A write an agent sent that would add inline data: refused, nothing written. The one shape
 *  of that refusal for every command, and only ever the answer to a command that may carry
 *  `inline` (`CanvasWriteResult`). */
export type InlineRefusal = { ok: false; inline: string }

/** What a chunk did: the frame as it now stands, or why nothing was written. */
export type AppendFrameHtmlResult = { ok: true; frame: Frame } | { ok: false; missing: true } | InlineRefusal

/** What a write of a component shows of it, for a command that asks (`view: true`), read in
 *  the same step as the write so no later write is mixed in: its catalog entry and the frames
 *  it touched (its instances' and its main's, and any others the write named). Absent when it
 *  could not be read (the canvas gone): the write stands all the same. What it should have
 *  reused (server/canvas/components/reuseNotes.ts) is the caller's to read, after the write, as it always was. */
export type ComponentView = {
  entry: ReturnType<typeof catalogEntry>
  frames: Frame[]
}

/** One entry of `create-components`: made, or refused with why. A made entry carries its view
 *  and its reuse notes when the command asked: each read when create_components always read
 *  them (the entry and the notes right after that entry was made, before the next; the frames
 *  once every entry was made, so a later entry nesting it counts). */
export type CreatedEntry =
  | { ok: true; component: ComponentDef; inferred: string[]; view?: ComponentView; notes?: string[] }
  | { ok: false; name: string; error: string }

/** What a stale version check answers with, over REST as before (409). */
export const FRAME_CHANGED = 'The frame changed while you were editing. Please try again.'

/** A command carried `ifUpdatedAt` and the frame has moved past it: nothing was written. */
export class FrameVersionConflict extends Error {
  readonly frame: Frame

  constructor(frame: Frame) {
    super(FRAME_CHANGED)
    this.frame = frame

    this.name = 'FrameVersionConflict'
  }
}

/** A command named a frame on another canvas than the one it was sent for: nothing was written. */
export class CanvasMismatchError extends Error {
  constructor(canvasId: string, frameId: string) {
    super(`frame ${frameId} is not on canvas ${canvasId}`)
    this.name = 'CanvasMismatchError'
  }
}

/* ------------------------------------------------------------------ */
/* The workspace library, and components copied from another canvas:  */
/* what a canvas takes up from elsewhere, and pulls when it moves on.  */
/* ------------------------------------------------------------------ */

/** A component taken up from another canvas, with what it is built from
 *  (componentActions.importComponent): from a workspace library of this canvas, linked to what
 *  it published (and the library's tokens it names, carried along); from any other canvas, a
 *  copy with a main of its own. Who may read `from` is the caller's check. */
export type ImportComponentCommand = {
  type: 'import-component'
  /** the canvas it comes from */
  from: string
  /** its name or id there */
  component: string
  actor: Actor
  /** answer its `ComponentView` too (the agent tools) */
  view?: boolean
  /** what a copy writes under (its mains' frames, a Components page, the seed of its element ids) */
  ids?: CommandIds
}

/** One component brought up to its origin (componentActions.syncComponent): what its workspace
 *  library last published, or a copied one's source canvas as it is now. */
export type SyncComponentCommand = {
  type: 'sync-component'
  component: string
  /** the canvases the caller may read (`readableSources`): a copied component is pulled only
   *  from one of these */
  readable: readonly string[]
  actor: Actor
  view?: boolean
  /** what a copy's pull writes under, as `import-component` */
  ids?: CommandIds
}

/** Every workspace-library update waiting on the canvas pulled, all or none. */
export type SyncLibraryUpdatesCommand = {
  type: 'sync-library-updates'
  /** the canvases the caller may read, as `sync-component` */
  readable: readonly string[]
  actor: Actor
  /** answer the frames the pulls touched, read once every pull is made */
  view?: boolean
}

/** A library's latest publication pulled into one canvas using it (`updateLibraryConsumers`,
 *  server/canvas/components/libraryUpdates.ts, sends one per canvas, and commits each before the next). A
 *  refusal part of the way keeps what was pulled before it and is answered as `refusal`;
 *  anything else takes back the whole pull. */
export type PullLibraryCommand = { type: 'pull-library'; library: string; actor: Actor }

/** The library's tokens these linked components name, created where the canvas lacks them
 *  (actions.carryLibraryTokens): what a frame write that took components up sends once it
 *  has landed (`carryAdoptedTokensWith`). Answers the tokens it created. */
export type CarryLibraryTokensCommand = { type: 'carry-library-tokens'; components: readonly string[]; actor: Actor }

export type LibraryWrite =
  | ImportComponentCommand
  | SyncComponentCommand
  | SyncLibraryUpdatesCommand
  | PullLibraryCommand
  | CarryLibraryTokensCommand

/** The library's commands on the local host. Each view is read in the write's own step, and
 *  only when asked; one that cannot be read (the canvas gone, the work budget spent) is left
 *  out, and the write stands. */
const libraryHost = {
  'import-component': (canvasId, command) => {
    const component = importComponent(canvasId, command.from, command.component, command.actor, seeded(command.ids))
    return { component, ...optionalView(command.view, canvasId, component) }
  },
  'sync-component': (canvasId, command) => {
    const readable = new Set(command.readable)
    const { component, updated } = syncComponent(
      canvasId,
      command.component,
      command.actor,
      (id) => readable.has(id),
      seeded(command.ids),
    )
    return { component, updated, ...optionalView(command.view, canvasId, component) }
  },
  'sync-library-updates': (canvasId, command) => {
    const canvas = store.getCanvas(canvasId)
    if (!canvas) throw new ComponentError('canvas not found')
    const waiting = waitingLibraryUpdates(canvas)
    const readable = new Set(command.readable)
    /* all of them or none, as sync_component always pulled them. One pulled with an earlier
       one (that one is built from it) has nothing left to pull */
    const updated = transaction(() =>
      waiting.flatMap((def) => {
        const result = syncComponent(canvasId, def.id, command.actor, (id) => readable.has(id))
        return result.updated ? [result.component] : []
      }),
    )
    if (!command.view) return { waiting: waiting.length, updated }
    /* after every pull, so building it spends nothing ahead of a write */
    const frames = optional(() => {
      const touched = new Map<string, Frame>()
      for (const def of updated) for (const frame of touchedFrames(canvas, def)) touched.set(frame.id, frame)
      return [...touched.values()]
    })
    return { waiting: waiting.length, updated, ...(frames ? { frames } : {}) }
  },
  'pull-library': (canvasId, command) => {
    const canvas = store.getCanvas(canvasId)
    const library = store.getCanvas(command.library)
    if (!canvas || !library) return { update: undefined, refusal: undefined }
    /* one unit: anything that is not a refusal takes back this canvas's whole pull. Committing
       it is the caller's decision (updateLibraryConsumers commits between canvases) */
    return transaction(() => pullIntoConsumer(canvas, library, command.actor))
  },
  'carry-library-tokens': (canvasId, command) => {
    const adopted = carriedFor(store.getComponents(canvasId), command.components)
    return actions.carryLibraryTokens(canvasId, adopted, command.actor)
  },
} satisfies {
  [Type in LibraryWrite['type']]: (canvasId: string, command: Extract<LibraryWrite, { type: Type }>) => unknown
}

/** A component's view when asked, unless it cannot be read: never the write's failure. */
function optionalView(asked: boolean | undefined, canvasId: string, def: ComponentDef): { view?: ComponentView } {
  if (!asked) return {}
  return optional(() => viewIf(true, canvasId, def)) ?? {}
}

/** The canvases the components on `canvasId` came from that the caller may read: every
 *  canvas a pull there could ask about (`syncComponent` asks only of a component's source),
 *  so a sync command carries the caller's read check as data, answering as it would have. */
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

/** Carry the tokens of components a frame write took up, through the entry, once that write
 *  has landed. It runs as work of its own after a commit (actions.announceAdopted), where
 *  nothing awaits it: a rejection is logged. The carry creates its tokens in one unit
 *  (createTokens is atomic), so a failure leaves nothing of it behind. */
function carryAdoptedTokens(canvasId: string, components: string[], actor: Actor) {
  runCanvasWrite(canvasId, { type: 'carry-library-tokens', components, actor }).catch((error: unknown) =>
    console.error(`[library] could not carry the tokens of components taken up on ${canvasId}`, error),
  )
}

/* ------------------------------------------------------------------ */

/** The local host: each command's handler, the server's own actions. What a command answers
 *  is whatever its handler returns (`CanvasWriteResults`), so the two cannot drift apart. */
const local = {
  ...libraryHost,
  'create-component': (canvasId, command) => {
    const { from, actor } = command
    if (from.kind === 'html') {
      const { kind: _kind, ...input } = from
      return whenWritten(createFromHtmlWithWorker(canvasId, input, actor, seeded(command.ids)), (created) => ({
        ...created,
        changed: [] as Frame[],
        ...viewIf(command.view, canvasId, created.component),
      }))
    }
    const { kind: _kind, ...input } = from
    return whenWritten(createFromElementWithWorker(canvasId, input, actor, seeded(command.ids)), (created) => ({
      ...created,
      /* the frame the element was in, as this write left it: what an editor needs to undo it */
      changed: store.getFrame(input.frameId) ? [store.getFrame(input.frameId)!] : [],
      ...viewIf(command.view, canvasId, created.component, [input.frameId]),
    }))
  },
  'insert-instance': (canvasId, command) => insertWithWorker(canvasId, { ...command, ids: seeded(command.ids) }),
  'change-instances': (canvasId, command) => changeWithWorker(canvasId, { ...command, ids: seeded(command.ids) }),
  'propagate-frame': (canvasId, command) =>
    actions.propagateIntoFrame(canvasId, command.frameId, command.componentIds, command.actor, command.turn),
  'detach-frame': detachWithWorker,
  'detach-instances': (canvasId, command) => {
    const queued = detachAllInstances(canvasId, command.component, command.actor)
    if (!command.frames) return { ...queued, touched: undefined }
    const ids = new Set(queued.frameIds)
    return { ...queued, touched: (store.getCanvas(canvasId)?.frames ?? []).filter((frame) => ids.has(frame.id)) }
  },
  'create-components': (canvasId, command) => createComponentsLocally(canvasId, command),
  'update-component': (canvasId, command) => {
    const { component, input, actor, ids, view } = command
    return whenWritten(updateComponentWithWorker(canvasId, component, input, actor, seeded(ids)), (result) => ({
      ...result,
      ...viewIf(view, canvasId, result.component),
    }))
  },
  'delete-component': (canvasId, command) =>
    deleteComponent(canvasId, command.component, command.actor, seeded(command.ids)),
  'restore-component': (canvasId, command) => {
    const { component, actor, ids, view } = command
    return whenWritten(undeleteComponentWithWorker(canvasId, component, actor, seeded(ids)), (restored) => ({
      ...restored,
      ...viewIf(view, canvasId, restored.component),
    }))
  },
  'restore-component-version': (canvasId, command) => {
    const { component, rev, actor, ids, view } = command
    return whenWritten(restoreRevisionWithWorker(canvasId, component, rev, actor, seeded(ids)), (result) => ({
      ...result,
      ...viewIf(view, canvasId, result.component),
    }))
  },
  'create-frame': (canvasId, command): SavedFrame | Promise<SavedFrame> => {
    const inline = command.inline && inlineDataRefusal(command.input.html, '', command.inline)
    if (inline) return { ok: false, inline }
    return createWithWorker(canvasId, command, (preparedEdit) =>
      actions.createFrame(canvasId, command.input, command.actor, { preparedEdit }),
    )
  },
  'write-frame': (canvasId, command) => saveLocally(canvasId, command),
  'append-frame-html': (_canvasId, command) => appendLocally(command),
  'settle-stream': (_canvasId, command) =>
    settleWithWorker(command, () => actions.settleStream(command.frameId, command.lastActivity)),
  'close-stream': (_canvasId, command) => actions.closeStream(command.frameId, command.lastActivity),
  /* the tokens are read in the same step as the write, so no other write can come between */
  'create-tokens': (canvasId, command) =>
    withTokenRestyles(canvasId, { ...command, by: command.actor.name }, (prepared) => {
      const results = actions.createTokens(canvasId, command.tokens, command.actor, prepared)
      return results && { results, tokens: store.getTokens(canvasId) }
    }),
  'set-tokens': (canvasId, command) =>
    withTokenRestyles(canvasId, { ...command, by: command.actor.name }, (prepared) => {
      const results = actions.setTokens(canvasId, command.edits, command.actor, prepared)
      return results && { results, tokens: store.getTokens(canvasId) }
    }),
  'set-token-themes': (canvasId, command) =>
    withTokenRestyles(canvasId, { ...command, by: command.actor.name }, (prepared) => {
      const themes = actions.setTokenThemes(canvasId, command.themes, command.actor, command.renames ?? [], prepared)
      return themes && { themes, tokens: store.getTokens(canvasId) }
    }),
  'edit-frame-html': (_canvasId, command) => editLocally(command),
  'edit-element': (_canvasId, command): EditElementResult | Promise<EditElementResult> => {
    const frame = store.getFrame(command.frameId)
    return frame ? elementWithWorker(frame, command) : { ok: false, missing: true }
  },
  'frame-meta': (canvasId, command) => {
    const canvas = store.getCanvas(canvasId)
    if (!canvas) return { ok: false as const, error: 'canvas not found' }
    return updateFrameMeta(canvas, command.frameId, command.patch, command.actor)
  },
  'restack-frames': (canvasId, command) => actions.restackFrames(canvasId, command.frames, command.actor),
  'set-approval': (_canvasId, command) =>
    'status' in command
      ? actions.setFrameStatus(command.frameId, command.status, command.user)
      : actions.setFrameApproval(command.frameId, command.ready, command.user),
  'agent-approval': (_canvasId, command) =>
    actions.agentSetFrameApproval(command.frameId, command.status, command.user, command.actor),
  'delete-frame': (_canvasId, command) => actions.deleteFrame(command.frameId, command.actor),
  'restore-version': (_canvasId, command) => restoreWithWorker(command),
  'stamp-element-id': (canvasId, command) =>
    actions.ensureElementId(command.frameId, command.selector, command.by, command.like, command.elementId, {
      typist: command.typist,
      overtaken: () => checkCommand(canvasId, command),
    }),
  'stamp-element-ids': (_canvasId, command) => actions.stampElementIds(command.frameId, command.selectors, command.ids),
  'copy-page': (canvasId, command) => actions.copyPageLocally(canvasId, command.pageId, command.actor),
} satisfies {
  [Type in CanvasWrite['type']]: (canvasId: string, command: Extract<CanvasWrite, { type: Type }>) => unknown
}

/** Every write command. Each is implemented twice, here and for the actor (server/canvas/actor/actorHostCommands.ts):
 *  tests/actorHost.test.ts fails for one it has not run on both kinds of canvas. */
export const WRITE_COMMANDS = Object.keys(local)

/** What each command answers, as its handler answers it. `undefined` is "no such frame (or
 *  canvas)", as the actions say it; `restore-version`'s `null` is "no such version". */
export type CanvasWriteResults = { [Type in keyof typeof local]: Awaited<ReturnType<(typeof local)[Type]>> }

/** Can this command carry `inline`, a surface that may be defined? Not when it has no such
 *  field, or one that is only ever undefined. */
type MayCheckInline<C> = 'inline' extends keyof C
  ? [Exclude<C['inline' & keyof C], undefined>] extends [never]
    ? false
    : true
  : false

/** What this command answers: an inline-data refusal exactly when it may carry `inline`. */
export type CanvasWriteResult<C extends CanvasWrite> =
  MayCheckInline<C> extends true ? CanvasWriteResults[C['type']] : Exclude<CanvasWriteResults[C['type']], InlineRefusal>

/** Who writes this canvas now: its actor, or this server. Undefined for one made on an actor by the
 *  operation still running: its actor is followed and seeded once that commits, and writes it from
 *  then on, this server never. */
function writerOf(canvasId: string): 'actor' | 'server' | undefined {
  if (isActorCanvas(canvasId)) return 'actor'
  return store.getCanvas(canvasId)?.frameStore === 'actor' ? undefined : 'server'
}

/** A browser's edit sent to its canvas's actor whose answer was lost, sent again through the app API
 *  under the request id it had: how to hand it to the actor, which answers one it committed already
 *  as committed. Its version is the actor's to check, never the caller's, or a retry of one's own
 *  edit would be refused for the version that edit moved on. Undefined where no actor writes the
 *  frame's canvas: the edit is a save like any other. */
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
  await writesAhead(frame)
  const revisions = store.revisionsGate(canvasId)
  if (revisions) await revisions
  const seed = pendingSeed(canvasId)
  if (seed) await seed
  const writer = store.getCanvas(canvasId) && store.getFrame(frame.id) === frame ? writerOf(canvasId) : undefined
  if (!writer) return { kind: 'conflict', reason: 'The canvas or writer changed.' } as const
  return writer === 'actor'
    ? editPropertyThroughActor(frame, input, actor, principal)
    : writeServerProperty(frame, input, actor, principal)
}

/** Run a write on a canvas's frames, on the host that owns that canvas's writes (today always
 *  the local one). `canvasId` is the canvas the command writes to. Always a promise; a failure
 *  is its rejection. */
export function runCanvasWrite<const C extends CanvasWrite>(
  canvasId: string,
  submitted: C,
): Promise<CanvasWriteResult<C>> {
  /* before any host sees it: a frame that held what Postgres cannot never saved */
  const command = storable(submitted)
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
        return runCanvasWrite(canvasId, command)
      })
    }
    /* refused on every host alike: it depends on the command alone */
    const unbalanced = command.type === 'edit-frame-html' && unbalancedEdit(command.find, command.replace)
    if (unbalanced) return Promise.resolve({ ok: false, unbalanced } as CanvasWriteResult<C>)
    /* a write may merge a stale save against the revision an instance was made from, or add
       a revision: the canvas's components' earlier revisions are read first, once */
    const revisions = store.revisionsGate(canvasId)
    if (revisions) return revisions.then(() => runCanvasWrite(canvasId, command))
    const writer = writerOf(canvasId)
    if (!writer) throw new Error(`canvas ${canvasId} is on an actor: write it once the operation that made it commits`)
    if ((command.type === 'create-frame' || command.type === 'write-frame') && !command.inline) {
      const pending = prepareFrameWrite(canvasId, command, writer === 'actor')
      if (pending) return pending as Promise<CanvasWriteResult<C>>
    }
    /* canvas-actors: a canvas kept in an actor is written there, once a new one's seed is in,
       and memory is fed from what it committed (server/canvas/actor/actorHost.ts); the
       answer is the local host's, read after */
    if (writer === 'actor') {
      const seed = pendingSeed(canvasId)
      if (seed) return seed.then(() => runCanvasWrite(canvasId, command))
      return runOnActor(canvasId, command) as Promise<CanvasWriteResult<C>>
    }
    /* the dispatch is the one place types are asserted: TypeScript cannot follow a command's
       type into the handler of that type (a correlated union). `satisfies` above checks each
       handler against its command, and `CanvasWriteResults` is read off the handlers, so what
       is asserted here is only that `local[command.type]` is the handler of `command.type` */
    const handler = local[command.type] as (canvasId: string, command: CanvasWrite) => unknown
    const frame = frameWritten(canvasId, command)
    const result = frame
      ? takeTurn(canvasId, frame, command, () => handler(canvasId, command))
      : handler(canvasId, command)
    return Promise.resolve(result) as Promise<CanvasWriteResult<C>>
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

/** The commands about what a frame's document says: each lands after the ones that came before it, also while one
 *  of those is on a worker. Deleting the frame, or its place on the canvas, waits for nobody. */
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

/** The same for the frame a component's main is in. */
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

/** The element a command names in the frame it changes. */
function elementNamed(command: CanvasWrite): string | undefined {
  if (command.type === 'insert-instance') return command.input.target
  if (command.type === 'create-component' && command.from.kind === 'element') return command.from.element
  return undefined
}

function takeTurn(canvasId: string, frame: Frame, command: CanvasWrite, write: () => unknown) {
  if (!writesAhead(frame)) return inOrder(frame, write)
  const checkPlace = onlyInPlace(frame, elementNamed(command))
  return inOrder(frame, () => {
    /* what was so when it was submitted may not be so any more */
    checkCommand(canvasId, command)
    checkPlace?.()
    requireFeeder(canvasId, 'a write that waited its turn')
    return write()
  })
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
    return Promise.resolve(saveBrowserFrame(canvasId, frame, command))
  const html = command.type === 'create-frame' ? command.input.html : command.patch.html
  if (!html || (command.type === 'write-frame' && !frame)) return
  const assets = frameAssets(canvasId, html, () => (frame ? storedHtmlOf(frame) : ''), { keep: command.browser })
  if (!assets) return
  const save = () => assets.save(command.actor.name, command.uploaderId)
  if (command.type === 'create-frame') {
    const input = { ...command.input, html: assets.html }
    return save().then(() => runCanvasWrite(canvasId, { ...command, input, inline: undefined }))
  }
  const patch = { ...command.patch, html: assets.html }
  // Do not let an upload overwrite an intervening edit.
  const ifUpdatedAt = command.ifUpdatedAt ?? frame?.updatedAt
  return save().then(() => runCanvasWrite(canvasId, { ...command, patch, ifUpdatedAt, inline: undefined }))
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
  }
}

/** What the caller asserts, checked as the write starts: the frame is on `canvasId`, and still
 *  at `ifUpdatedAt`. A frame that is not there is the handler's to answer, as before.
 *
 *  Nor is a design replaced while somebody types in it. Opening a text changes nothing in the
 *  frame, so a document worked out meanwhile still fits it: this is checked again as it lands. */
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
  return inOrder(frame, () => {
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
    const save = () =>
      saveWithWorker(
        frame,
        { ...command, patch },
        (preparedEdit) => {
          if (store.getFrame(frameId) !== frame) return undefined
          check()
          const canvas = store.getCanvas(canvasId)
          if (!canvas || (patch.pageId !== undefined && !canvasPages(canvas).some((page) => page.id === patch.pageId)))
            return undefined
          const saved = actions.updateFrame(frameId, patch, actor, { preparedEdit })
          if (saved) lastBrowserSave.set(frame, saved.updatedAt)
          return saved
        },
        { check },
      )
    return assets ? assets.save(actor.name, command.uploaderId).then(save) : save()
  })
}

/** Everyone else's save of a frame: an agent's whole document, an import's, a sync's. */
function saveLocally(canvasId: string, command: WriteFrameCommand): SavedFrame | Promise<SavedFrame> {
  const { frameId, patch, actor, inline, replace } = command
  const frame = store.getFrame(frameId)
  /* a frame that is not there holds nothing, but its document is checked all the same */
  const refusal = () => inline && inlineDataRefusal(patch.html, frame ? heldOf(frame, inline) : '', inline)
  const save = (preparedEdit?: PreparedEdit) => actions.updateFrame(frameId, patch, actor, { replace, preparedEdit })
  const here = () => {
    const refused = refusal()
    return refused ? { ok: false as const, inline: refused } : save()
  }
  if (!frame) return here()
  return saveWithWorker(frame, command, save, { here, check: () => checkCommand(canvasId, command) })
}

/** The find-and-replace, the inline-data check on its result and the write, in the order the
 *  MCP tool and the resident ran them. */
function editLocally(command: EditFrameHtmlCommand): EditFrameHtmlResult | Promise<EditFrameHtmlResult> {
  const frame = store.getFrame(command.frameId)
  if (!frame) return { ok: false, missing: true }
  const { canvasId } = frame
  return editWithWorker(frame, command, () => {
    checkCommand(canvasId, command)
    return editInline(command)
  })
}

function editInline(command: EditFrameHtmlCommand): EditFrameHtmlResult {
  const frame = store.getFrame(command.frameId)
  if (!frame) return { ok: false, missing: true }
  /* in whichever form the text was copied from: compact, stored, or the full form */
  const edit = editFrameHtml(frame, command.find, command.replace)
  if ('problem' in edit) return { ok: false, problem: edit }
  /* the edited document, so a URI completed across the replacement's edges is caught too.
     Every form it may have been made in counts as what the frame already held */
  const inline = inlineDataRefusal(edit.html, () => heldForms(frame), command.inline)
  if (inline) return { ok: false, inline }
  const written = actions.updateFrame(command.frameId, { html: edit.html }, command.actor)
  return written ? { ok: true, frame: written } : { ok: false, missing: true }
}

/** A component's view (`ComponentView`), when the command asked and the canvas is there to read
 *  it from; nothing otherwise, which never fails the write it follows. */
function viewIf(
  asked: boolean | undefined,
  canvasId: string,
  def: ComponentDef,
  extra: readonly string[] = [],
): { view?: ComponentView } {
  if (!asked) return {}
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return {}
  return { view: { entry: catalogEntry(canvas, def), frames: touchedFrames(canvas, def, extra) } }
}

/** Go on from what a write answered: at once, unless a worker has it. */
function whenWritten<Written, Answer>(written: Written | Promise<Written>, answer: (written: Written) => Answer) {
  return written instanceof Promise ? written.then(answer) : answer(written)
}

/** A component command's ids, with the seed of its element ids and part keys minted here when
 *  the sender gave none (shared/elementId.ts `withIdStream`): what a host given the same
 *  command would draw them from too. */
function seeded(ids: CommandIds | undefined): CommandIds {
  return { ...ids, seed: ids?.seed ?? newIdSeed() }
}

/** `create-components` (shared/componentCommands.ts `createComponentsIn`): each entry its own
 *  unit, so a refused one leaves nothing behind and the rest go on. A spent work budget is not an
 *  entry's refusal: it rejects the whole command. With `view`, each made entry's catalog entry
 *  and reuse notes are read right after it is made, before the next, as create_components read
 *  them; the frames each touched once every entry is made. */
function createComponentsLocally(canvasId: string, command: CreateComponentsCommand): CreatedEntry[] {
  const results: CreatedEntry[] = createComponents(
    canvasId,
    command.entries,
    command.actor,
    (made, entry): CreatedEntry => {
      const canvas = command.view ? store.getCanvas(canvasId) : undefined
      if (!canvas) return made
      const notes = optional(() => componentReuseNotes(canvas, made.component, entry.autoProps)) ?? []
      return { ...made, notes, view: { entry: catalogEntry(canvas, made.component), frames: [] } }
    },
    seeded(command.ids),
  )
  const canvas = command.view ? store.getCanvas(canvasId) : undefined
  if (canvas)
    for (const result of results)
      if (result.ok && result.view) result.view.frames = touchedFrames(canvas, result.component)
  return results
}

/** What a surface counts as already in a frame when it rewrites it whole: over MCP every form
 *  the agent may have read it in (`heldForms`), for the resident its stored HTML alone. Read
 *  lazily: only once the incoming HTML holds a candidate. */
function heldOf(frame: Frame, surface: Surface): Existing {
  if (surface === 'mcp') return () => heldForms(frame)
  return () => storedHtmlOf(frame)
}

/** A stream's chunk: the inline-data check the MCP tool made, then the append. */
function appendLocally(command: AppendFrameHtmlCommand): AppendFrameHtmlResult | Promise<AppendFrameHtmlResult> {
  const frame = store.getFrame(command.frameId)
  if (!frame) return { ok: false, missing: true }
  const { canvasId } = frame
  return appendWithWorker(frame, command, {
    here: () => appendInline(command),
    refused: (found) => chunkRefusal(found, command.inline),
    check: () => checkCommand(canvasId, command),
  })
}

function appendInline(command: AppendFrameHtmlCommand): AppendFrameHtmlResult {
  const current = store.getFrame(command.frameId)
  if (!current) return { ok: false, missing: true }
  /* the submitted text, joined to the end of its stream so far (shared/streamCommands.ts) */
  const found = chunkInlineData(command.chunk, {
    start: command.start,
    stream: actions.streamState(command.frameId),
    html: current.html,
  })
  if (found) return chunkRefusal(found, command.inline)
  const frame = actions.appendFrameHtml(command.frameId, command.chunk, command.actor, {
    ...(command.start !== undefined ? { start: command.start } : {}),
    ...(command.done !== undefined ? { done: command.done } : {}),
  })
  return frame ? { ok: true, frame } : { ok: false, missing: true }
}

function chunkRefusal({ found, completes }: InlineChunk, surface: Surface | undefined): InlineRefusal {
  const refusal = surface && describeInlineData(found, surface)
  if (!refusal) throw new WriteRefusedError(INLINE_REFUSAL)
  if (!completes) return { ok: false, inline: refusal }
  /* refused only for what it completes: the earlier pieces are in the frame already */
  return {
    ok: false,
    inline: `${refusal.replace('Refused, nothing was written:', 'Refused, this chunk was not written:')}\nThe size above counts what your earlier chunks sent too: the start of that block is already in the frame. Begin the frame again (start=true) and stream it without the block.`,
  }
}

/* ------------------------------------------------------------------ */
/* Imports and ingest: frames brought in from elsewhere (a webpage, a  */
/* the design-sync snippet, a GitHub repo).   */
/* They use the commands above; this is how they call the entry.       */
/* ------------------------------------------------------------------ */

/** How an import that takes its frame maker as a dependency (webpage) makes a frame: as
 *  the entry makes it, always a promise, a failure only its rejection. */
export type CreateImportedFrame = (
  canvasId: string,
  input: CreateFrameCommand['input'],
  actor: Actor,
) => Promise<Frame | undefined>

/** The rejections of imports' own writes, told apart from the imports' own failures */
const importWriteFailures = new WeakSet<Error>()

/**
 * A frame write an import makes, through the entry. Inside a transaction (a request, an MCP or
 * resident tool call) it is a savepoint of it: a rejection leaves nothing of this write and goes
 * on to undo the rest. Outside one (an import that answered its request first and goes on, an
 * automation, a timer) it is an operation of its own, committed by itself, as such an import's
 * writes always were. A rejection is marked (`isImportWriteFailure`) so that an import's catch,
 * which answers a capture or a download that failed, passes it on to the operation instead.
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

/** Did this error come from an import's write (`runImportWrite`), not from the import itself? */
export function isImportWriteFailure(error: unknown): error is Error {
  return error instanceof Error && importWriteFailures.has(error)
}

/** One frame of an import that lands frame after frame (a website's pages): each
 *  frame its own unit (`runImportWrite`), and one refused is answered as `{ ok: false }`, not
 *  rejected, with nothing of it left behind. The frames before it stand, the import reports this
 *  one as failed and goes on, and it never rejects after landing some. A spent work budget
 *  inside a request or tool call is not a frame's refusal: it rejects, and the call is undone
 *  (outside one, each frame has a budget of its own, so it is that frame's). */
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

/* ------------------------------------------------------------------ */
/* What the server runs through this entry by itself: idle streams on  */
/* a clock, and a browser's edit its canvas actor committed.           */
/* ------------------------------------------------------------------ */

let settling = false

/** How often a stream's settling may fail for something other than its work budget before
 *  the stream is closed unsettled, as one refused for its budget is. */
export const SETTLE_ATTEMPTS = 3
/** How long after a failed settling the next try waits: 1 s after the first, 5 s after the
 *  second; the third failure closes the stream. */
export const SETTLE_RETRY_MS = [1_000, 5_000] as const
/** frame id → the failed settlings of the stream found idle (its `lastActivity`), and when
 *  it may be tried again */
const failedSettles = new Map<string, { lastActivity: number; attempts: number; retryAt: number }>()

/** How many streams are waiting to retry a failed settling (for tests). */
export function settleRetriesPending(): number {
  return failedSettles.size
}

/** Settle every stream nobody has sent to for a while (actions.idleStreams), each in an
 *  operation of its own through the entry, and only while it is still the stream found idle
 *  (a chunk that arrives while an earlier one settles keeps it open). One refused for its work
 *  budget is closed instead, so it does not stay open; the frame's next write settles it. One
 *  that fails otherwise is tried again after `SETTLE_RETRY_MS`, its error logged once, and
 *  closed the same way after `SETTLE_ATTEMPTS`. One pass at a time. Never rejects: it runs on a
 *  timer, where a rejection would be unhandled. */
export async function settleIdleStreams(now = Date.now()): Promise<void> {
  if (settling) return
  settling = true
  try {
    /* a stream that failed once and has closed another way since needs no retry */
    for (const frameId of failedSettles.keys()) if (!actions.isFrameMidStream(frameId)) failedSettles.delete(frameId)
    for (const idle of actions.idleStreams(now)) await settleOne(idle, now)
  } catch (error) {
    console.error('[streams] settling idle streams failed', error)
  } finally {
    settling = false
  }
}

async function settleOne({ frameId, canvasId, lastActivity }: actions.IdleStream, now: number) {
  const failed = failedSettles.get(frameId)
  if (failed?.lastActivity === lastActivity && now < failed.retryAt) return
  /* a frame that is gone has no canvas to route by; its stream only closes */
  const route = canvasId ?? ''
  try {
    await runOperation(`settle stream of frame ${frameId}`, canvasId, () =>
      runCanvasWrite(route, { type: 'settle-stream', frameId, lastActivity }),
    )
    failedSettles.delete(frameId)
  } catch (error) {
    if (error instanceof WorkBudgetError) {
      failedSettles.delete(frameId)
      console.error(`[streams] ${error.message}`)
      return closeUnsettled(frameId, canvasId, lastActivity, 'its settling ran out of work budget')
    }
    const attempts = failed?.lastActivity === lastActivity ? failed.attempts + 1 : 1
    if (attempts === 1) console.error(`[streams] settling the stream of frame ${frameId} failed`, error)
    if (attempts < SETTLE_ATTEMPTS) {
      const wait = SETTLE_RETRY_MS[attempts - 1] ?? SETTLE_RETRY_MS[1]
      failedSettles.set(frameId, { lastActivity, attempts, retryAt: now + wait })
      return
    }
    failedSettles.delete(frameId)
    return closeUnsettled(frameId, canvasId, lastActivity, `its settling failed ${attempts} times`)
  }
}

/** Close a stream without settling it; never throws, whatever goes wrong. */
async function closeUnsettled(frameId: string, canvasId: string | undefined, lastActivity: number, why: string) {
  try {
    const closed = await runOperation(`close stream of frame ${frameId}`, canvasId, () =>
      runCanvasWrite(canvasId ?? '', { type: 'close-stream', frameId, lastActivity }),
    )
    if (closed) console.error(`[streams] closed the stream of frame ${frameId} unsettled: ${why}`)
  } catch (error) {
    console.error('[streams] could not close', frameId, error)
  }
}

let wired = false

/**
 * Hand the server's own write work to this entry: idle streams settled on the playback tick
 * (actions/playback.ts), and the opening, the seed and the feeder of canvases kept in actors. Called once at boot by
 * the server (server/wiring.ts), and by a test that runs either. Until it is called, idle streams
 * do not settle, and say so.
 */
export function wireCanvasWrites() {
  if (wired) return
  wired = true
  actions.settleIdleStreamsWith((now) => void settleIdleStreams(now))
  actions.carryAdoptedTokensWith(carryAdoptedTokens)
  /* an actor canvas's opening sends its browser-edit settings, and a new one's actor is seeded
     (server/canvas/actor/actorCanvases.ts) */
  onActorOpened(noteActorCanvasOpened)
  onActorMade(seedNewActorCanvas)
  /* an actor canvas leaves memory only once its feeder has nothing left to apply */
  store.keepActorCanvasWhile(actorFeeding)
  /* commits made while an actor canvas's follower was reconnecting are read from its actor,
     once a reply on its way has had the feeder's grace */
  whenBehind(catchUpTo)
  /* a browser's edit on an actor canvas runs in its actor with this server's settings (step 5b);
     an actor canvas that left memory is skipped, and its settings are looked at again when it
     opens (`noteActorCanvasOpened` sends them if they changed meanwhile) */
  wireEditSettings({
    settings: (canvasId) => {
      const canvas = store.canvasIfLoaded(canvasId)
      return canvas ? browserEditSettingsFor(canvas) : undefined
    },
    onActor: isActorCanvas,
    library: (canvasId) => {
      const canvas = store.canvasIfLoaded(canvasId)
      if (canvas?.workspaceId) return { workspaceId: canvas.workspaceId }
      return canvas?.ownerId ? { ownerId: canvas.ownerId } : undefined
    },
  })
  /* an actor canvas's committed writes from its socket, through the same feeder: a browser's
     edit with the HTML it replaced where memory lacks it (step 5b), a command as its backstop */
  onCommittedWrites(
    (canvasId, event) =>
      void (
        event.source.kind === 'browser' ? deliverBrowserCommit(canvasId, event) : applyCommittedWrite(canvasId, event)
      ).catch((error: unknown) => console.error('[canvas actors] could not apply a committed write', canvasId, error)),
  )
}

/* The queue's frames go through the entry as this module loads, so every caller of the queue
   (a changed main, a detach) has its frame writes routed wherever the server runs, not only
   once `wireCanvasWrites` is called. Each turn is its own operation (propagation.visit), so a
   rejected command undoes that frame alone; the queue says so and goes on. */
propagation.routeFrameTask('propagate', (canvasId, frameId, componentIds, actor, turn) =>
  runCanvasWrite(canvasId, { type: 'propagate-frame', frameId, componentIds, actor, turn }),
)
propagation.routeFrameTask('detach', (canvasId, frameId, componentIds, actor, turn) =>
  runCanvasWrite(canvasId, { type: 'detach-frame', frameId, componentIds, actor, turn }),
)
