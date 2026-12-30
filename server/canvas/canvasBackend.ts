import type { ComponentDef } from '../../shared/components.ts'
import type { DesignToken } from '../../shared/designTokens.ts'
import type { FrameMap } from '../../shared/frameMap.ts'
import type { Canvas, Frame, FrameVersion } from '../../shared/types.ts'
import { actorBackend } from './actor/actorBackend.ts'
import { isActorCanvas } from './actor/actorCanvasRegistry.ts'
import { placeCanvas as placeOnActor } from './actor/actorFrames.ts'
import type { LoadedContent } from './canvasContent.ts'
import type { Db } from '../db/index.ts'
import type { FrameWriter } from '../db/writes/frameQueue.ts'
import type { RowBatch } from '../db/writes/rowBatch.ts'
import type { StoredCopies } from './frames/frameCopies.ts'
import { postgresBackend } from './postgresBackend.ts'

/**
 * Where a canvas's design (its frames' HTML, its components and its tokens) is kept: in Postgres
 * (server/canvas/postgresBackend.ts), or in an actor of its own (server/canvas/actor/actorBackend.ts). Neither is
 * legacy: Postgres is what self-hosting runs on, actors are for the hosted app.
 *
 * Server code asks the canvas's backend to do something and never which one it has. What is the
 * same for both stays with the caller: the canvas's row, a frame's other fields, its versions,
 * pages, comments and history are in Postgres for every canvas (server/db/persist.ts).
 *
 * It covers making, loading, saving, copying, closing and deleting a canvas. Who runs a write command
 * is the write entry's to say (`writerOf`, server/canvas/canvasWrites.ts). The store and persist.ts call the
 * backends, so a backend imports neither: it reads a canvas into the memory it is handed
 * (`CanvasMemory`).
 */
export interface CanvasBackend {
  /** The operation now running made a canvas for this backend (`placeCanvas`), which is open from the
   *  start. `copied`: it is a copy, stored already and in memory (`saveCopy`'s answer). */
  begin(canvasId: string, copied?: { revision: number }): void
  /** The canvas was read from its rows. Undefined when its components and tokens came with them; else
   *  they are marked as left out (server/canvas/canvasContent.ts), and this is how they are read. */
  contentLeftOut(canvas: Canvas): (() => Promise<LoadedContent>) | undefined

  /** Can the canvas's frames be read by page (`readHtml`), and does memory hear of every change? */
  isOpen(canvasId: string): boolean
  /** Open a canvas that is not: which frames there are is settled, and the HTML of the ones `asked` for
   *  is read. `asked` is undefined for a load that names no page or frame. Rejects when the frames
   *  cannot be read: never an empty canvas. */
  open(canvas: Canvas, asked: readonly Frame[] | undefined, memory: CanvasMemory): Promise<void>
  /** The canvas has no page in memory any more, or leaves it. Harmless on one that is not open. */
  close(canvasId: string): void
  /** Read these frames of an open canvas into memory. One written or deleted meanwhile is left as it is. */
  readHtml(canvasId: string, frameIds: readonly string[], memory: CanvasMemory): Promise<void>
  /** One frame's stored HTML, its canvas open or not, for a render that takes nothing into memory. */
  readFrameHtml(canvasId: string, frameId: string): Promise<string | undefined>
  /** These frames as stored, and the revision they are at, when that is cheaper than opening the
   *  canvas for them. Undefined for an open one, whose frames are read into memory. */
  readUnopened(
    canvasId: string,
    frameIds: readonly string[],
  ): Promise<{ rows: readonly Frame[]; revision: number }> | undefined
  /** Which of these frames an agent is still streaming into, as stored, and the revision that was read
   *  at. Undefined when streams are not stored: the ones this process knows are all there are. */
  readStreams(
    canvasId: string,
    frameIds: readonly string[],
  ): Promise<{ streaming: readonly string[]; revision: number }> | undefined

  /** Do the canvas's frame rows say what this backend holds? What is stored about its frames in
   *  Postgres (the canvas's preview) waits until they do. */
  rowsCurrent(canvasId: string): boolean
  /** Is every earlier revision of the canvas's components stored where `store.revisions.load` reads them,
   *  so that memory can let them go? */
  revisionsStored(canvasId: string): boolean
  /** Is this definition stored as it stands, so that a frame may be stored as references to it? */
  isStored(def: ComponentDef): boolean

  /** Write a frame's row and what is filed with it (the components it uses, the assets it shows),
   *  once what the row refers to is stored. */
  writeFrameRow: FrameWriter
  /** The HTML to file a frame's earlier version as, once what it refers to is stored. `map` is the
   *  frame's when the version was replaced, `standing` when it was of that HTML and not of an
   *  earlier one. */
  versionAtRest(version: FrameVersion, map?: FrameMap, standing?: boolean): Promise<string>

  /** Memory's change of a component is committed: store it, if that did not. `historyWhole`: the
   *  definition's history holds every revision stored (server/db/writes/componentRows.ts). */
  saveComponent(canvasId: string, def: ComponentDef, historyWhole: boolean): void
  deleteComponent(canvasId: string, id: string): void
  /** Add the token's row to what the operation that changed it stores, where it has one. */
  saveToken(rows: RowBatch, canvasId: string, token: DesignToken): void
  deleteToken(rows: RowBatch, canvasId: string, name: string): void

  /** The canvas's pages, owner or workspace may have changed: whatever works from them is told. */
  noteSettings(canvas: Canvas): void
  /** Store a copied canvas whole, rows included, or leave nothing of it and reject. `stored` is the
   *  text of the frames memory does not hold. Answers the revision the copy is at, from a backend
   *  that counts them. */
  saveCopy(canvas: Canvas, stored: StoredCopies): Promise<{ revision: number } | undefined>

  /** Leave a durable note, with the canvas's row being deleted by `writer`, of what `deleteDesign`
   *  has still to do: finished at boot if this process ends first. */
  noteDeletion(writer: Pick<Db, 'insert'>, canvasId: string): Promise<unknown>
  /** The canvas is deleted: drop what this backend keeps of it outside the rows, which go with the
   *  rest of the canvas's. Answers the ids of the frames it kept there. */
  deleteDesign(canvasId: string): readonly string[]
}

/** The canvases in memory, as a backend reads one in: the store's side of `open` and `readHtml`. */
export interface CanvasMemory {
  canvas(canvasId: string): Canvas | undefined
  frame(frameId: string): Frame | undefined
  /** These are the canvas's frames now. `unread`: the ones that changed and whose HTML was not read with
   *  them, so what is filed of it is worked out again. */
  setFrames(canvas: Canvas, frames: readonly Frame[], unread: readonly Frame[]): void
  /** Take a frame's stored HTML into memory, as it renders. `keepUpgrade`: store the frame again when
   *  that brought an instance stored written out up to its component. */
  takeHtml(frame: Frame, stored: string, keepUpgrade?: boolean): Promise<void>
  /** Read the canvas's components' earlier revisions first, if any of this stored HTML looks at them. */
  readRevisionsFor(canvasId: string, stored: Iterable<string>): Promise<void>
}

/** Choose where a new canvas's design is kept, and mark the canvas with it. */
export function placeCanvas(canvas: Canvas): CanvasBackend {
  placeOnActor(canvas)
  return backendNamed(canvas.frameStore)
}

/**
 * The backend that takes this canvas's writes now.
 *
 * A canvas made on an actor is that actor's once the operation that makes it commits, and Postgres's
 * until then: undone, it was never anything else, and its actor heard nothing. `Canvas.frameStore`
 * says 'actor' from the start, so the two differ for that long, and a design write to the canvas is
 * refused meanwhile (`runCanvasWrite`, server/canvas/canvasWrites.ts).
 */
export function backendOf(canvasId: string): CanvasBackend {
  return isActorCanvas(canvasId) ? actorBackend : postgresBackend
}

/** The backend a canvas is made for, by the `frame_store` of the canvas or its row: what a canvas is
 *  loaded from and closed by (a new one is open there before the operation that makes it commits), and
 *  for one `backendOf` cannot know, a copy not stored yet or a canvas this process never read. */
export function backendNamed(frameStore: string | null | undefined): CanvasBackend {
  return frameStore === 'actor' ? actorBackend : postgresBackend
}

/** Use frameStore because a new canvas can open before its writer is registered at commit. */
export const backendFor = (canvas: Canvas): CanvasBackend => backendNamed(canvas.frameStore)
