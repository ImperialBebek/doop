import { normalizeRotation } from './frameRotation.ts'
import { frontOf } from './frameStack.ts'
import { isApproved, reopenedRecord } from './frameStatuses.ts'
import type { Frame, FrameApproval } from './types.ts'

/**
 * The rules for a frame's fields that every host keeping frames applies the same way: the
 * server's store (server/canvas/store.ts) and the commands a canvas actor runs
 * (shared/frameCommands.ts). Pure.
 */

/** A frame without its HTML: what a store keeps beside it. */
export type FrameFields = Omit<Frame, 'html' | 'rendered'>

/** What placing and stacking reads of the frames on a page. */
export type PlacedFrame = Pick<Frame, 'x' | 'width' | 'z' | 'createdAt'>

/** Where a new frame goes on its page, and where it stacks: at the given place, else to the
 *  right of the right-most frame there; in front of every frame there unless given a `z`. */
function placeNewFrame(
  input: { x?: number; y?: number; z?: number },
  onPage: readonly PlacedFrame[],
  now: number,
): { x: number; y: number; z: number } {
  let { x, y } = input
  if (x === undefined || y === undefined) {
    const rightmost = onPage.reduce((most, frame) => Math.max(most, frame.x + frame.width), 0)
    x ??= onPage.length ? rightmost + 80 : 120
    y ??= 120
  }
  return { x, y, z: input.z ?? frontOf(onPage) ?? now }
}

/** A frame moved to another page lands in front there, as Figma does. */
function pageMoveZ(onNewPage: readonly PlacedFrame[], current: number | undefined): number | undefined {
  return frontOf(onNewPage) ?? current
}

/** Does this change move what a reviewer signed off on (its HTML or its size)? */
export function isDesignChange(
  patch: Partial<Pick<Frame, 'html' | 'width' | 'height'>>,
  before: Pick<Frame, 'html' | 'width' | 'height'>,
): boolean {
  return (['html', 'width', 'height'] as const).some((key) => patch[key] !== undefined && patch[key] !== before[key])
}

/** Sign-off after a design change: ready for dev goes back to review; anything else stands. */
export function approvalAfterDesignChange<A extends FrameApproval | null | undefined>(approval: A): A {
  return approval && isApproved(approval) ? (reopenedRecord(approval) as A) : approval
}

/** A write's version: now, and always past the one before, even within one millisecond. */
export function nextVersion(now: number, before: number): number {
  return Math.max(now, before + 1)
}

/** A frame's fields after an annotation (an element id stamped in, a token renamed in the
 *  source, a component's markup written out again): its version one step past the one before,
 *  not now. It still moves, so a save made against the frame as it was is a conflict and
 *  cannot drop the annotation, but it stays a millisecond from the last design edit, and
 *  `updatedBy` stays that edit's author: `updatedAt` and `updatedBy` keep saying who last
 *  changed the design and when, which is how agents tell a frame mid-edit (server/agents/guide.ts,
 *  Multiplayer etiquette). Nobody edited a frame by commenting on it: its sign-off stands. */
export function annotatedFields(before: FrameFields): FrameFields {
  return { ...before, updatedAt: nextVersion(before.updatedAt, before.updatedAt) }
}

/** What a write may change of a frame beside its HTML. */
export type FrameChanges = Partial<Omit<FrameFields, 'id' | 'canvasId' | 'createdAt' | 'updatedAt' | 'updatedBy'>>

/** A frame's fields after a write of `changes`: a frame moved to another page in front there
 *  unless it is given a place, sign-off sent back to review by a design change, a version past
 *  the one it had and the writer's name. Nothing is kept: the caller keeps what this answers. */
export function fieldsAfter(
  store: { pageFrames(pageId: string): readonly PlacedFrame[] },
  before: FrameFields,
  changes: FrameChanges,
  by: string,
  now: () => number,
  designChanged: boolean,
): FrameFields {
  const moved =
    changes.pageId !== undefined && changes.pageId !== before.pageId && changes.z === undefined
      ? { z: pageMoveZ(store.pageFrames(changes.pageId), before.z) }
      : {}
  const next = normalizeFrameFields({
    ...before,
    ...changes,
    ...moved,
    updatedAt: nextVersion(now(), before.updatedAt),
    updatedBy: by,
  })
  if (designChanged && next.approval) next.approval = approvalAfterDesignChange(next.approval)
  return next
}

/** A new frame's fields: placed and stacked among the frames `onPage`, and 640 by 480 unless it
 *  is given a size. */
export function newFrameFields(
  input: Pick<Frame, 'name'> &
    Partial<Pick<Frame, 'x' | 'y' | 'width' | 'height' | 'demo' | 'hidden' | 'locked' | 'z' | 'rotation'>>,
  made: Pick<Frame, 'id' | 'canvasId' | 'pageId'>,
  onPage: readonly PlacedFrame[],
  by: string,
  now: number,
): FrameFields {
  return normalizeFrameFields({
    ...made,
    name: input.name,
    ...placeNewFrame(input, onPage, now),
    width: input.width ?? 640,
    height: input.height ?? 480,
    createdAt: now,
    updatedAt: now,
    updatedBy: by,
    demo: input.demo,
    hidden: input.hidden,
    locked: input.locked,
    rotation: input.rotation,
  })
}

type Flagged = 'pageId' | 'demo' | 'hidden' | 'locked' | 'z' | 'rotation' | 'approval'

/** A frame's fields as a store may hand them back: unset ones as null, flags as numbers. */
export type LooseFrameFields = {
  pageId?: string | null
  demo?: boolean | number | null
  hidden?: boolean | number | null
  locked?: boolean | number | null
  z?: number | null
  rotation?: number | null
  approval?: FrameApproval | null
}

/** A frame's fields as they are kept everywhere: an unset one left out, a flag only when it is
 *  set, no turn of 0. Everything else on the object (its HTML, say) passes through. */
export function normalizeFrameFields<T extends LooseFrameFields>(
  frame: T,
): Omit<T, Flagged> & Pick<FrameFields, Flagged> {
  const { pageId, demo, hidden, locked, z, rotation, approval, ...rest } = frame
  return {
    ...rest,
    ...(pageId == null ? {} : { pageId }),
    ...(demo ? { demo: true } : {}),
    ...(hidden ? { hidden: true } : {}),
    ...(locked ? { locked: true } : {}),
    ...(z == null ? {} : { z }),
    ...(rotation ? { rotation } : {}),
    ...(approval ? { approval } : {}),
  }
}

/** The fields a frame's row stores beside its HTML. */
export type FrameRowSource = Pick<
  FrameFields,
  'id' | 'canvasId' | 'name' | 'x' | 'y' | 'width' | 'height' | 'createdAt' | 'updatedAt' | 'updatedBy' | Flagged
>

/** A frame's fields as a row stores them: the inverse of `normalizeFrameFields`, and the one
 *  mapping every frames table is written with (Postgres, server/db/persist.ts and
 *  server/canvas/canvasMoves.ts; a canvas actor's SQLite, actors/actor.ts and actors/actor-db/rows.ts),
 *  so a frame is stored the same whichever path wrote it. An unset field is null: a flag
 *  is `true` or null (`hidden: false` stores null, as shown), a turn of 0 is null, and the
 *  sign-off is whatever the frame carries (a copied canvas or page has already dropped its
 *  own in server/canvas/store.ts). Rows written before this rule may hold `false` or a turn of 0;
 *  `normalizeFrameFields` reads both as unset. The HTML is left to the caller: a store may
 *  write it at rest, leave it to the actor, or leave it out. */
export function frameRowFields(frame: FrameRowSource) {
  return {
    id: frame.id,
    canvasId: frame.canvasId,
    pageId: frame.pageId ?? null,
    name: frame.name,
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
    createdAt: frame.createdAt,
    updatedAt: frame.updatedAt,
    updatedBy: frame.updatedBy,
    demo: frame.demo ? true : null,
    hidden: frame.hidden ? true : null,
    locked: frame.locked ? true : null,
    z: frame.z ?? null,
    rotation: frame.rotation || null,
    approval: frame.approval ?? null,
  }
}

/** What a move, rename, resize, turn or lock of a frame may change (update_frame, the frame
 *  REST route's metadata, a page move). */
export type FrameMetaPatch = Partial<
  Pick<Frame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'locked' | 'rotation'>
>

/** Why a frame's metadata patch is refused before any frame is read: it changes nothing, it
 *  names a page the canvas does not have, or its turn is not a finite number of degrees. */
export type FrameMetaRefusal = { kind: 'nothing' } | { kind: 'unknown_page'; pageId: string } | { kind: 'bad_rotation' }

/** A metadata patch as a host writes it, or why it is refused, checked in this order: the
 *  fields left undefined dropped, the page among `pageIds` (the canvas's), the turn finite
 *  and normalised (shared/frameRotation.ts; a turn of 0 is unset). */
export function checkFrameMetaPatch(
  patch: FrameMetaPatch,
  pageIds: readonly string[],
): { patch: FrameMetaPatch } | { refusal: FrameMetaRefusal } {
  const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as FrameMetaPatch
  if (!Object.keys(clean).length) return { refusal: { kind: 'nothing' } }
  if (clean.pageId !== undefined && !pageIds.includes(clean.pageId))
    return { refusal: { kind: 'unknown_page', pageId: clean.pageId } }
  if (clean.rotation !== undefined) {
    if (!Number.isFinite(clean.rotation)) return { refusal: { kind: 'bad_rotation' } }
    clean.rotation = normalizeRotation(clean.rotation)
  }
  return { patch: clean }
}
