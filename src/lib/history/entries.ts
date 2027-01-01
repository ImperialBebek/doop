import type { Viewport } from '../camera'
import type { Box } from '../../../shared/bounds'
import type { SectionChange } from '../../../shared/sectionWrites'
import type { SectionFrameMove } from '../../../shared/sectionMoves'
import type { StackWrite } from '../../../shared/frameStack'
import type { CanvasGuide, CanvasPageInfo, CanvasSection, Frame } from '../../../shared/types'

export type Direction = 'undo' | 'redo'
export type Patch = Partial<
  Pick<Frame, 'name' | 'pageId' | 'html' | 'x' | 'y' | 'width' | 'height' | 'hidden' | 'locked' | 'z' | 'rotation'>
>
export type Snapshot = Pick<
  Frame,
  'canvasId' | 'pageId' | 'name' | 'html' | 'x' | 'y' | 'width' | 'height' | 'hidden' | 'locked' | 'z' | 'rotation'
>

export type SectionPaste = { pageId: string; parent: CanvasSection; placement: Box }
export type Replacement = { cleanup: Pick<Frame, 'id' | 'updatedAt'>[]; paste?: SectionPaste }

export type Entry =
  | {
      type: 'sections'
      canvasId: string
      pageId: string
      changes: SectionChange[]
      frames: SectionFrameMove[]
      reveal?: { before: Viewport; after: Viewport }
    }
  | {
      type: 'property'
      canvasId: string
      frameId: string
      instanceId: string
      /** A key edits or resets one part, null covers a whole reset, swap or detach. Omitted for a property. */
      part?: string | null
      /** Other parts sharing this receipt must also be unlocked for undo and redo. */
      others?: { instanceId: string; part: string }[]
      targetRequestId: string
      requestId?: string
    }
  | {
      type: 'pages'
      canvasId: string
      before: CanvasPageInfo[]
      after: CanvasPageInfo[]
      activeBefore: string | null
      activeAfter: string | null
      /* guides of the pages this change removes in either direction: a page
         takes its guides with it, so undo/redo puts them back with it */
      guides?: CanvasGuide[]
    }
  /* `version`: the frame's `updatedAt` as this history last saved it, what a
     guarded transfer checks before writing over the frame again */
  | { type: 'update'; frameId: string; before: Patch; after: Patch; at: number; discrete?: boolean; version?: number }
  /* one element's markup, found by its `data-doop-id` alone. `named` is where a text got that id as it was opened: the
     selector, and the frame's HTML it was read in. Redo gives it again in that same HTML, which undoing an earlier
     step brings back without the id */
  | {
      type: 'element'
      frameId: string
      elementId: string
      before: string
      after: string
      named?: { selector: string; html: string }
      at: number
      discrete?: boolean
    }
  /* a layer's caption: `elementId` is the `data-doop-id` the rename stamped,
     what undo and redo find the element by once a sibling moves it */
  | {
      type: 'layer-name'
      frameId: string
      selector: string
      elementId?: string
      before: string | null
      after: string | null
    }
  /* `unread`: the snapshot has no HTML yet, which undo reads before it deletes the frame */
  | {
      type: 'create'
      frameId: string
      snapshot: Snapshot
      version?: number
      cameBack?: Recreation[]
      unread?: boolean
    }
  /* frames restacked together (the Layers panel renumbering a page): saved
     as one request, so undo and redo change the order whole or not at all */
  | { type: 'stack'; canvasId: string; before: StackWrite[]; after: StackWrite[] }
  /* a ruler guide added (before null), moved, or removed (after null) */
  | { type: 'guide'; canvasId: string; before: CanvasGuide | null; after: CanvasGuide | null }
  /* a page's canvas color set (after), changed or cleared (after null) */
  | { type: 'page-background'; canvasId: string; pageId: string; before: string | null; after: string | null }
  | { type: 'delete'; frameId: string; snapshot: Snapshot; version?: number; cameBack?: Recreation[] }
  /* Destination first, then source removal; reverse that order on undo so
     a failed request can never remove the only copy of a drawing. */
  /* `guarded`: undo and redo refuse once a frame they would overwrite or
     delete was saved by someone else since this history last wrote it */
  | { type: 'transfer'; canvasId: string; entries: Entry[]; guarded?: boolean; replacement?: Replacement }
  /* one multi-frame action (a group move, a group delete): undone and
     redone as a unit. An `ordered` group's members depend on each other (a
     page and the frames on it), so they run one after another: forward on
     redo, backwards on undo. */
  | { type: 'group'; entries: Entry[]; ordered?: boolean }

export type Command<T extends Entry['type']> = Extract<Entry, { type: T }>

/** A frame made again, and the id it had before, which links to it still name. An entry's `cameBack`
 *  are those of its group that were made again when it could not be: to be linked with it once it is. */
export interface Recreation {
  entry: Command<'create' | 'delete'>
  sourceId: string
}

export const isConflict = (err: unknown) => (err as { status?: unknown } | null)?.status === 409
