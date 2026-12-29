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
import { isActorCanvas, onCommittedWrites, whenBehind } from './actor/actorFrames.ts'
import { noteActorCanvasOpened, pendingSeed, seedNewActorCanvas } from './actor/actorCanvases.ts'
import { actorFeeding, applyCommittedWrite, catchUpTo, runOnActor } from './actor/actorHost.ts'
import { onActorMade, onActorOpened } from './actor/actorLoad.ts'
import { wireEditSettings } from './actor/actorEditSettings.ts'
import { heldFaces } from '../assets/fontLibrary.ts'
import { libraryOfCanvas } from '../assets/fonts.ts'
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
  /* the background queue's frames, and detaching */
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
import { detached, inTransaction, transaction } from '../db/writes/journal.ts'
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

/**
 * The one way the server writes a canvas's frames: a command, carrying what the writer wants
 * (a find-and-replace, a whole document, a move), never a document worked out from the
 * server's copy, run by the host that owns the canvas's writes: this server (server/canvas/actions.ts),
 * or, for a canvas kept in an actor, that actor (server/canvas/actor/actorHost.ts), which answers
 * asynchronously; a command is shaped to be sent there as it stands. Both hosts run the same
 * shared function for a command, and the caller's answer is made in one place for both
 * (server/canvas/writeAnswers.ts).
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
   *  not hold, by that surface's rule (shared/frameCommands.ts) */
  inline?: Surface
}

/** One exact find-and-replace in a frame's HTML, matched against the frame as the host holds
 *  it (shared/frameCommands.ts), and refused when the result adds inline data the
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

/** Rename, move, resize, turn or (un)lock a frame, or move it to another page. This command and the
 *  ones about a frame's details below run through shared/frameMetaCommands.ts on either host. */
export type FrameMetaCommand = {
  type: 'frame-meta'
  frameId: string
  patch: FrameMetaPatch
  actor: Actor
}

/** Several frames' places in their page's stack, all or none. */
export type RestackFramesCommand = {
  type: 'restack-frames'
  frames: StackWrite[]
  actor: Actor
}

/** A person sets a frame's status: a sign-off, its withdrawal, or any other
 *  status of the canvas's workspace. */
export type SetApprovalCommand = ({ status: FrameStatus } | { ready: boolean }) & {
  type: 'set-approval'
  frameId: string
  user: { id: string; name: string }
  /** the version the person reviewed: signed off only while the frame is still at it */
  ifUpdatedAt?: number
}

/** An agent sets a frame's status for the person it works for;
 *  `status` names it as findFrameStatus reads. */
export type AgentApprovalCommand = {
  type: 'agent-approval'
  frameId: string
  status: string
  user: { id: string; name: string }
  actor: Actor
}

/** A frame deleted. */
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

/** The next chunk of a stream into a frame (server/canvas/frames/frameStream.ts): `start` begins it,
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

/** An idle stream settled: its frame's whole-document pass and its close (server/canvas/frames/frameStream.ts).
 *  `lastActivity`: when the stream was found idle, it had last received a chunk then; one that
 *  has received one since, or been begun again, is left open (answered false). */
export type SettleStreamCommand = { type: 'settle-stream'; frameId: string; lastActivity: number }

/** A stream closed without settling, once its settling failed (actions.closeStream); only the
 *  stream found idle, as `settle-stream`. */
export type CloseStreamCommand = { type: 'close-stream'; frameId: string; lastActivity: number }

/** Design tokens added (shared/tokenCommands.ts): each entry as an agent or the panel sent it,
 *  checked by the host, one result per entry. Answers the results and the canvas's tokens as
 *  this write left them. */
export type CreateTokensCommand = ServerTokenCommand<'create-tokens'>

/** Design tokens changed, renamed or deleted, in order. A rename rewrites
 *  the frames that name the token, as an annotation. A value change writes no frame where
 *  frames are stored lean (they name the token, and are composed with its value where they are
 *  rendered); one is written only where its source changes (a font face that comes or goes).
 *  Answers the results and the tokens as this write left them. */
export type SetTokensCommand = ServerTokenCommand<'set-tokens'>

/** The canvas's token themes and their order, after renaming those in `renames`.
 *  A theme rename also rewrites the frames that name it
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
 *  already in a frame (it becomes the main). frameComponents.createComponentFromHtml / FromElement. */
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

/** A component changed (frameComponents.updateComponent): its template by find and replace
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

/** An instance of a component placed in a frame (frameInstances.insertInstance). */
export type InsertInstanceCommand = { type: 'insert-instance'; input: InsertInput; actor: Actor; ids?: CommandIds }

/** Instances in one frame changed in one step: props, overrides, resets, detaching
 *  (frameInstances.changeInstances). With `view`, answers the frame's instances too, read
 *  in the write's own step. */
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

/** One frame's turn in the detach queue (frameInstances.detachInFrame): every instance of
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

export { FRAME_CHANGED, FrameVersionConflict }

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

/** The library's commands on the local host. */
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
    /* all of them or none, as sync_component always pulled them. One pulled with an earlier
       one (that one is built from it) has nothing left to pull */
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
    /* one unit: anything that is not a refusal takes back this canvas's whole pull. Committing
       it is the caller's decision (updateLibraryConsumers commits between canvases) */
    return canvas && library && transaction(() => pullIntoConsumer(canvas, library, command.actor))
  },
  'carry-library-tokens': (canvasId, command) => {
    const adopted = carriedFor(store.getComponents(canvasId), command.components)
    return actions.carryLibraryTokens(canvasId, adopted, command.actor)
  },
} satisfies Pick<LocalHost, LibraryWrite['type']>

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

/** How the local host runs each command: what it hands over is what the caller's answer is made
 *  from (server/canvas/writeAnswers.ts), or that answer itself. */
type LocalHost = {
  [Type in CanvasWrite['type']]: (
    canvasId: string,
    command: Extract<CanvasWrite, { type: Type }>,
    before: Before,
  ) => WriteResult<Type> | Promise<WriteResult<Type>>
}

/** The local host: each command's handler, the server's own actions. */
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

/** What each command answers, on either host. `undefined` is "no such frame (or canvas)", as the
 *  actions say it; `restore-version`'s `null` is "no such version". */
export type CanvasWriteResults = {
  [Type in keyof typeof local]: WriteAnswer<Type, Awaited<ReturnType<(typeof local)[Type]>>>
}

/** Every write command. Either host may be the one to run it: tests/actorHost.test.ts fails for one it has
 *  not run on both kinds of canvas. */
export const WRITE_COMMANDS = Object.keys(local)

/** Run a command on this host. */
function runLocally(canvasId: string, command: CanvasWrite): unknown {
  const before = beforeOf(canvasId, command)
  /* the dispatch is the one place types are asserted: TypeScript cannot follow a command's
     type into the handler of that type (a correlated union). `satisfies` above checks each
     handler against its command, and `CanvasWriteResults` is read off the handlers, so what
     is asserted here is only that `local[command.type]` is the handler of `command.type` */
  const handler = local[command.type] as (canvasId: string, command: CanvasWrite, before: Before) => unknown
  return answered(canvasId, command, handler(canvasId, command, before), before)
}

/** The caller's answer, made in the step that wrote: at once, unless a worker has the write. */
function answered(canvasId: string, command: CanvasWrite, result: unknown, before: Before): unknown {
  const answer = (done: unknown) => answerWrite(canvasId, command, done, before)
  return result instanceof Promise ? result.then(answer) : answer(result)
}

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
  await writesAhead({ changes: [frame] })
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

/** Run a write on a canvas's frames, on the host that owns that canvas's writes. `canvasId` is
 *  the canvas the command writes to. Always a promise; a failure is its rejection. */
export function runCanvasWrite<const C extends CanvasWrite>(
  canvasId: string,
  submitted: C,
): Promise<CanvasWriteResult<C>> {
  /* before any host sees it: a frame that held what Postgres cannot never saved */
  const command = storable(submitted)
  return dispatch(canvasId, command).catch(async (error: unknown) => {
    if (!(error instanceof WriteRefusedError) || !error.abandoned) throw error
    await settleAbandoned({ ...error.abandoned, canvasId })
    return dispatch(canvasId, command)
  })
}

/** The write handed to its host, once what it has to wait for is in. */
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
    /* refused on every host alike: it depends on the command alone */
    const unbalanced = command.type === 'edit-frame-html' && unbalancedEdit(command.find, command.replace)
    if (unbalanced) return Promise.resolve({ ok: false, unbalanced } as CanvasWriteResult<C>)
    /* a write may merge a stale save against the revision an instance was made from, or add
       a revision: the canvas's components' earlier revisions are read first, once */
    const revisions = store.revisionsGate(canvasId)
    if (revisions) return revisions.then(() => dispatch(canvasId, command))
    const writer = writerOf(canvasId)
    if (!writer) throw new Error(`canvas ${canvasId} is on an actor: write it once the operation that made it commits`)
    if ((command.type === 'create-frame' || command.type === 'write-frame') && !command.inline) {
      const pending = prepareFrameWrite(canvasId, command, writer === 'actor')
      if (pending) return pending as Promise<CanvasWriteResult<C>>
    }
    const canvas = store.getCanvas(canvasId)
    /* canvas-actors: a canvas kept in an actor is written there, once a new one's seed is in,
       and memory is fed from what it committed (server/canvas/actor/actorHost.ts) */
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

/** The commands about a canvas's components: each lands after the ones that came before it, whose components it may
 *  use, and after the frames then being written from them (`turnOf`). None makes another write start over. */
const WRITES_COMPONENTS: ReadonlySet<CanvasWrite['type']> = new Set([
  'create-component',
  'create-components',
  'update-component',
  'delete-component',
  'restore-component',
  'restore-component-version',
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

/** A command that writes a frame's document: an agent's, an import's, a sync's, or an element a person typed in. */
function documentLocally(canvasId: string, submitted: DocumentWrite): DocumentResult | Promise<DocumentResult> {
  const check = () => checkCommand(canvasId, submitted)
  return writeDocument(canvasId, documentCommandOf(submitted), submitted.actor, { check })
}

/** A command about a frame's details. */
function detailsLocally(canvasId: string, submitted: DetailsWrite, before: Before): DetailsResult {
  const command = store.getCanvas(canvasId) && detailsCommandOf(submitted, before)
  return toResult(command && actions.runFrameDetails(canvasId, command, detailsFilingOf(submitted, before)))
}

/** A token command, its restyle of large frames worked out ahead on a worker. */
function tokensLocally(canvasId: string, submitted: TokenWrite) {
  const command = tokenCommandOf(submitted)
  return withTokenRestyles(canvasId, command, (prepared) =>
    actions.runTokens(canvasId, command, submitted.actor, prepared),
  )
}

/** A component command's ids, with the seed of its element ids and part keys minted here when
 *  the sender gave none (shared/elementId.ts `withIdStream`): what a host given the same
 *  command would draw them from too. */
function seeded(ids: CommandIds | undefined): CommandIds {
  return { ...ids, seed: ids?.seed ?? newIdSeed() }
}

/** A stream's chunk. */
function appendLocally(command: AppendFrameHtmlCommand): DocumentResult | Promise<DocumentResult> {
  const frame = store.getFrame(command.frameId)
  if (!frame) return undefined
  const { canvasId } = frame
  return appendChunk(frame, command, () => checkCommand(canvasId, command))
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

/** Settle a stream found idle, or close it as it is, in an operation of its own. */
function endStream(type: 'settle-stream' | 'close-stream', { frameId, canvasId, lastActivity }: actions.IdleStream) {
  const name = `${type === 'settle-stream' ? 'settle' : 'close'} stream of frame ${frameId}`
  /* a frame that is gone has no canvas to route by; its stream only closes */
  return runOperation(name, canvasId, () => runCanvasWrite(canvasId ?? '', { type, frameId, lastActivity }))
}

/** Settle the stream an agent's write found abandoned, as the clock would. The clock has not come to it, or does not
 *  know of it: an actor canvas's streams are its actor's, and outlive a restart of the server. One that cannot be
 *  settled is closed, so the write is not refused for it again. */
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
  /* a browser's edit on an actor canvas runs in its actor with this server's settings;
     an actor canvas that left memory is skipped, and its settings are looked at again when it
     opens (`noteActorCanvasOpened` sends them if they changed meanwhile) */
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
  /* an actor canvas's committed writes from its socket, through the same feeder: a browser's
     edit with the HTML it replaced where memory lacks it, a command as its backstop */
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
