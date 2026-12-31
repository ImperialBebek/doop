import { and, eq, inArray } from 'drizzle-orm'
import type { SectionCursor } from '../../../actors/actor.ts'
import type { Frame } from '../../../shared/types.ts'
import { openActorCanvas, readActorFrames, type ActorOpen } from '../../canvas/actor/actorFrames.ts'
import { htmlLoaded } from '../../canvas/frames/frameHtml.ts'
import { frameRow } from '../contentRows.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import { syncAssetRefs } from './frameRow.ts'

/**
 * What an actor canvas's load reads from its actor, and the frame rows here kept in line with it
 * (server/canvas/actor/actorLoad.ts). The actor is the authority over which frames there are and what they hold: a
 * browser can write to it directly, so the rows can be behind.
 */

/** The first load of a canvas on an actor: its frames as the actor holds them, the actor followed
 *  from now on, and the rows here brought in line with them (`aligned` false when that write
 *  failed). `known` is what memory held. */
export async function openActorFrames(
  canvasId: string,
  known: readonly Frame[],
  wanted: ReadonlySet<string>,
  metadataOnly = false,
  pages?: SectionCursor[],
): Promise<ActorOpen & { aligned: boolean }> {
  // A crash can separate a metadata-only row repair from its background
  // asset read. Force those versions through reconciliation again on open.
  const pending = await db
    .select({ id: t.frames.id })
    .from(t.frames)
    .where(and(eq(t.frames.canvasId, canvasId), eq(t.frames.assetRefsPending, true)))
  const versions = new Map(known.map((frame) => [frame.id, frame.updatedAt]))
  for (const { id } of pending) versions.delete(id)
  /* besides the frames asked for: any the rows lack or hold at another version,
     so memory's metadata (page, box, name) is the actor's for every frame */
  const { frames, held, moves } = await openActorCanvas(
    canvasId,
    (entry) => wanted.has(entry.id) || versions.get(entry.id) !== entry.updatedAt,
    metadataOnly,
    pages,
  )
  const aligned = await alignActorFrameRows(
    canvasId,
    frames,
    known.map((frame) => ({ id: frame.id, updatedAt: versions.get(frame.id) ?? -1 })),
    held,
  )
  return { frames, held, aligned, moves }
}

/** A later page load of a canvas whose actor is open. */
export function readActorFrameHtml(canvasId: string, frameIds: readonly string[]): Promise<Frame[]> {
  return readActorFrames(canvasId, frameIds)
}

/** Make a canvas's frame rows match what its actor holds. A missing or older row is written, a row
 *  for a frame the actor does not hold is dropped. `frames` are the ones read whole, `heldIds`
 *  every frame the actor holds (by default the ones read). `rows` is what the rows said, as memory
 *  held them. Best effort: a failure is logged and returns false, and the next load tries again. */
export async function alignActorFrameRows(
  canvasId: string,
  frames: readonly Frame[],
  rows: readonly { id: string; updatedAt: number }[],
  heldIds: readonly string[] = frames.map((frame) => frame.id),
): Promise<boolean> {
  const versions = new Map(rows.map((row) => [row.id, row.updatedAt]))
  const stale = frames.filter((frame) => versions.get(frame.id) !== frame.updatedAt)
  const held = new Set(heldIds)
  const orphans = rows.filter((row) => !held.has(row.id)).map((row) => row.id)
  if (!stale.length && !orphans.length) return true
  try {
    await db.transaction(async (tx) => {
      for (const frame of stale) {
        const loaded = htmlLoaded(frame)
        const row = { ...frameRow(frame, ''), assetRefsPending: loaded ? null : true }
        const { id: _id, createdAt: _createdAt, ...set } = row
        await tx.insert(t.frames).values(row).onConflictDoUpdate({ target: t.frames.id, set })
        if (loaded) await syncAssetRefs(frame, frame.html, tx)
      }
      if (orphans.length)
        await tx.delete(t.frames).where(and(eq(t.frames.canvasId, canvasId), inArray(t.frames.id, orphans)))
    })
    // A metadata-only open queues the ordinary unloaded-frame refs repair once
    // the store holds the reconciled membership (`CanvasMemory.setFrames`).
    if (orphans.length) await db.delete(t.assetRefs).where(inArray(t.assetRefs.frameId, orphans))
    return true
  } catch (error) {
    console.error('[canvas actors] could not align frame rows', canvasId, error)
    return false
  }
}
