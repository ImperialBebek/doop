import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { noteFontLibraryChanged } from '../canvas/actor/actorEditSettings.ts'
import type { FontScope } from '../../shared/fonts.ts'

/**
 * Font libraries (shared/fonts.ts). Small and read on every frame write, so
 * the whole table is mirrored in memory at boot and kept current by the
 * writes below; the database is written through before the mirror changes.
 */

export type FontRow = typeof t.fonts.$inferSelect

const rows = new Map<string, FontRow>()

export async function hydrateFonts(): Promise<void> {
  const all = await db.select().from(t.fonts)
  rows.clear()
  for (const row of all) rows.set(row.id, row)
}

export function inScope(row: FontRow, scope: FontScope, userId: string): boolean {
  return 'workspaceId' in scope ? row.workspaceId === scope.workspaceId : !row.workspaceId && row.ownerId === userId
}

export function fontRow(id: string): FontRow | undefined {
  return rows.get(id)
}

export function rowsInScope(scope: FontScope, userId: string): FontRow[] {
  return [...rows.values()].filter((row) => inScope(row, scope, userId))
}

/** Called inside the library queue after checking membership and plan limits. */
export async function replaceFace(row: FontRow, scope: FontScope, userId: string): Promise<void> {
  const replaced = [...rows.values()].filter(
    (r) =>
      inScope(r, scope, userId) &&
      r.family.toLowerCase() === row.family.toLowerCase() &&
      r.weight === row.weight &&
      r.style === row.style,
  )
  await db.transaction(async (tx) => {
    await tx.insert(t.fonts).values(row)
    if (replaced.length)
      await tx.delete(t.fonts).where(
        inArray(
          t.fonts.id,
          replaced.map((r) => r.id),
        ),
      )
  })
  rows.set(row.id, row)
  for (const old of replaced) rows.delete(old.id)
  const library = libraryOf(row)
  if (library) noteFontLibraryChanged(library)
}

const libraryChains = new Map<string, Promise<unknown>>()

/** Run library writes one after another, per library, in arrival order. */
export function inLibraryOrder<T>(scope: FontScope, userId: string, work: () => Promise<T>): Promise<T> {
  const key = 'workspaceId' in scope ? `ws:${scope.workspaceId}` : `user:${userId}`
  const next = (libraryChains.get(key) ?? Promise.resolve()).then(work, work)
  const settled = next.catch(() => {})
  libraryChains.set(key, settled)
  void settled.then(() => {
    if (libraryChains.get(key) === settled) libraryChains.delete(key)
  })
  return next
}

export async function removeRow(id: string): Promise<void> {
  const row = rows.get(id)
  await db.delete(t.fonts).where(eq(t.fonts.id, id))
  rows.delete(id)
  const library = row && libraryOf(row)
  if (library) noteFontLibraryChanged(library)
}

/** The library a face is in: its workspace's, else its owner's own (as `fontsForCanvas` reads). */
function libraryOf(row: FontRow): { workspaceId: string } | { ownerId: string } | undefined {
  if (row.workspaceId) return { workspaceId: row.workspaceId }
  return row.ownerId ? { ownerId: row.ownerId } : undefined
}

/** Drop a deleted workspace's library rows (its assets stay, like any asset). */
export async function dropWorkspaceFonts(workspaceId: string): Promise<void> {
  /* in the library's queue, after any upload already past its check; the
     workspace's members are gone by now, so later uploads are refused */
  await inLibraryOrder({ workspaceId }, '', async () => {
    await db.delete(t.fonts).where(eq(t.fonts.workspaceId, workspaceId))
    for (const [id, row] of rows) if (row.workspaceId === workspaceId) rows.delete(id)
    noteFontLibraryChanged({ workspaceId })
  })
}
