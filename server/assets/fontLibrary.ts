import { and, eq, isNull } from 'drizzle-orm'
import { db, type Db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { noteFontLibraryChanged, type FontLibrary } from '../canvas/actor/actorEditSettings.ts'
import type { FontScope } from '../../shared/fonts.ts'
import type { Canvas } from '../../shared/types.ts'

/**
 * Font libraries (shared/fonts.ts), read from and written to Postgres. A frame write reads the fonts of its canvas midway,
 * where it cannot wait, so the libraries open canvases design with are held in memory (server/canvas/heldFonts.ts):
 * read when a canvas is opened and again by the next opening once 10 s have passed, and kept up with every change made
 * here.
 */

export type FontRow = typeof t.fonts.$inferSelect

interface HeldLibrary {
  library: FontLibrary
  rows: FontRow[]
  readAt: number
  /** which read it came from: they count up */
  nth: number
}

const FRESH_MS = 10_000
let reads = 0
const held = new Map<string, HeldLibrary>()
const reading = new Map<string, Promise<void>>()

const keyOf = (library: FontLibrary) =>
  'workspaceId' in library ? `ws:${library.workspaceId}` : `user:${library.ownerId}`

/** The library a scope names: the workspace's, or this person's own. */
export const libraryOf = (scope: FontScope, userId: string): FontLibrary =>
  'workspaceId' in scope ? scope : { ownerId: userId }

/** The library a canvas designs with: its workspace's, or its owner's own. */
export function libraryOfCanvas({
  workspaceId,
  ownerId,
}: Pick<Canvas, 'workspaceId' | 'ownerId'>): FontLibrary | undefined {
  if (workspaceId) return { workspaceId }
  return ownerId ? { ownerId } : undefined
}

const inLibrary = (library: FontLibrary) =>
  'workspaceId' in library
    ? eq(t.fonts.workspaceId, library.workspaceId)
    : and(isNull(t.fonts.workspaceId), eq(t.fonts.ownerId, library.ownerId))

export function readFaces(library: FontLibrary, tx: Pick<Db, 'select'> = db): Promise<FontRow[]> {
  return tx.select().from(t.fonts).where(inLibrary(library))
}

/** Undefined while no open canvas designs with the library. */
export const heldFaces = (library: FontLibrary): FontRow[] | undefined => held.get(keyOf(library))?.rows

const fresh = (library: HeldLibrary | undefined) => !!library && Date.now() - library.readAt < FRESH_MS

/** Undefined when what is held may still be used, else its read, shared by everyone who asks meanwhile. */
export function holdLibrary(library: FontLibrary): Promise<void> | undefined {
  const key = keyOf(library)
  if (fresh(held.get(key))) return undefined
  let read = reading.get(key)
  if (!read) {
    read = readAgain(library).finally(() => reading.delete(key))
    reading.set(key, read)
  }
  return read
}

async function readAgain(library: FontLibrary): Promise<void> {
  const nth = ++reads
  const readAt = Date.now()
  hold({ library, rows: await readFaces(library), readAt, nth })
}

function hold(next: HeldLibrary): void {
  const key = keyOf(next.library)
  const before = held.get(key)
  /* a slow read never replaces one that began after it */
  if (before && before.nth > next.nth) return
  held.set(key, next)
  if (idsOf(before?.rows) !== idsOf(next.rows)) noteFontLibraryChanged(next.library)
}

const idsOf = (rows: readonly FontRow[] | undefined) =>
  rows
    ?.map((row) => row.id)
    .sort()
    .join()

/** A change was stored that left these faces: what is held, or being read for a canvas that opens, follows before it
 *  is answered. */
function changed(library: FontLibrary, rows: FontRow[]): void {
  if (held.has(keyOf(library)) || reading.has(keyOf(library))) hold({ library, rows, readAt: Date.now(), nth: ++reads })
}

/** Let go of the libraries `unused` passes, but for one just read: a canvas may be on its way into it. */
export function dropLibraries(unused: (library: FontLibrary) => boolean): void {
  for (const [key, entry] of held) if (!fresh(entry) && unused(entry.library)) held.delete(key)
}

/** Called inside the library queue after checking membership and plan limits. */
export async function replaceFace(row: FontRow, library: FontLibrary): Promise<void> {
  const left = await db.transaction(async (tx) => {
    await tx.insert(t.fonts).values(row)
    const faces = await readFaces(library, tx)
    const same = faces.filter(
      (other) =>
        other.id !== row.id &&
        other.family.toLowerCase() === row.family.toLowerCase() &&
        other.weight === row.weight &&
        other.style === row.style,
    )
    for (const old of same) await tx.delete(t.fonts).where(eq(t.fonts.id, old.id))
    return faces.filter((face) => !same.includes(face))
  })
  changed(library, left)
}

export async function removeFace(id: string, library: FontLibrary): Promise<void> {
  const left = await db.transaction(async (tx) => {
    await tx.delete(t.fonts).where(eq(t.fonts.id, id))
    return readFaces(library, tx)
  })
  changed(library, left)
}

const libraryChains = new Map<string, Promise<unknown>>()

/** Run library writes one after another, per library, in arrival order. */
export function inLibraryOrder<T>(library: FontLibrary, work: () => Promise<T>): Promise<T> {
  const key = keyOf(library)
  const next = (libraryChains.get(key) ?? Promise.resolve()).then(work, work)
  const settled = next.catch(() => {})
  libraryChains.set(key, settled)
  void settled.then(() => {
    if (libraryChains.get(key) === settled) libraryChains.delete(key)
  })
  return next
}
