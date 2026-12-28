import { and, eq, inArray, notInArray } from 'drizzle-orm'
import { actors } from './actor/actorClient.ts'
import { loadActorContent } from './actor/actorContent.ts'
import { readInBatches } from './actor/actorFrames.ts'
import { chunksOf } from '../lib/chunks.ts'
import { db } from '../db/index.ts'
import { componentRow, frameRow, revisionRows, tokenRow } from '../db/contentRows.ts'
import * as t from '../db/schema.ts'

/** most rows in one insert, well under the protocol's limit on bound parameters */
const INSERT_BATCH = 200

/**
 * The way back from canvas actors (`bun run flags move-back`): copy a
 * canvas's frames, components, their revisions and design tokens, as its actor
 * holds them now (server/canvas/actor/actorContent.ts), into their Postgres tables in place
 * of whatever rows were there, with the canvas's token themes, and clear its
 * `frame_store` mark in the same transaction, so the canvas is an ordinary one
 * again. Its frames hold references to those components, so a canvas moved
 * back without them would render none. Pages, history and activity never left
 * Postgres.
 *
 * Stop the server first: one still running keeps writing the canvas's frames
 * to the actor, and anything it writes after the read is not copied. Its
 * canvas saves cannot put the mark back (`frame_store` is written only when a
 * canvas row is made). Browsers' actor sockets are closed and their tickets
 * voided before the read, so no direct edit lands after it either, and a
 * server started afterwards serves the canvas from Postgres and issues none.
 */
export async function moveCanvasToPostgres(canvasId: string): Promise<{ frames: number; components: number }> {
  const actor = actors.CanvasActor.get(canvasId)
  await actor.revokeAccess()
  /* read before anything is written: an actor that does not answer leaves the canvas as it is */
  const content = await loadActorContent(canvasId)
  /* its index, then the frames in bounded reads, as an open reads them */
  const index = await actor.index()
  const read = await readInBatches(index.frames, (ids) => actor.frames(ids))
  if (read.failed.length) throw read.error ?? new Error(`canvas ${canvasId}'s frames could not be read`)
  const frames = read.frames
  const ids = frames.map((frame) => frame.id)
  await db.transaction(async (tx) => {
    for (const frame of frames) {
      const row = frameRow(frame, frame.html)
      const { id: _id, createdAt: _createdAt, ...set } = row
      await tx.insert(t.frames).values(row).onConflictDoUpdate({ target: t.frames.id, set })
    }
    await tx
      .delete(t.frames)
      .where(
        ids.length
          ? and(eq(t.frames.canvasId, canvasId), notInArray(t.frames.id, ids))
          : eq(t.frames.canvasId, canvasId),
      )
    await tx.delete(t.components).where(eq(t.components.canvasId, canvasId))
    await tx.delete(t.componentRevisions).where(eq(t.componentRevisions.canvasId, canvasId))
    await tx.delete(t.designTokens).where(eq(t.designTokens.canvasId, canvasId))
    const components = content.components.map((def) => componentRow(canvasId, def))
    const revisions = content.components.flatMap((def) => revisionRows(canvasId, def.id, def.history))
    const tokens = content.tokens.map((token) => tokenRow(canvasId, token))
    for (const rows of chunksOf(components, INSERT_BATCH)) await tx.insert(t.components).values(rows)
    for (const rows of chunksOf(revisions, INSERT_BATCH)) await tx.insert(t.componentRevisions).values(rows)
    for (const rows of chunksOf(tokens, INSERT_BATCH)) await tx.insert(t.designTokens).values(rows)
    await tx
      .update(t.canvases)
      .set({ frameStore: null, tokenThemes: content.themes?.length ? content.themes : null })
      .where(eq(t.canvases.id, canvasId))
  })
  console.log(
    '[canvas actors] canvas moved back',
    JSON.stringify({
      canvasId,
      frames: ids.length,
      components: content.components.length,
      revisions: content.components.reduce((count, def) => count + def.history.length, 0),
      tokens: content.tokens.length,
      themes: !!content.themes?.length,
    }),
  )
  return { frames: ids.length, components: content.components.length }
}

/** The canvases these owners have on actors. */
export async function actorCanvasesOf(ownerIds: readonly string[]): Promise<{ id: string; name: string }[]> {
  if (!ownerIds.length) return []
  return db
    .select({ id: t.canvases.id, name: t.canvases.name })
    .from(t.canvases)
    .where(and(inArray(t.canvases.ownerId, [...ownerIds]), eq(t.canvases.frameStore, 'actor')))
}
