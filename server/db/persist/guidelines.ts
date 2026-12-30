import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { storable } from '../../../shared/storableText.ts'
import type { GuidelineDoc } from '../../../shared/types.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import type { RowBatch } from '../writes/rowBatch.ts'

/** Style guides, and the versions kept of each. */

export function saveGuideline(rows: RowBatch, canvasId: string, doc: GuidelineDoc) {
  rows.put(
    t.guidelines,
    {
      canvasId,
      name: doc.name,
      markdown: doc.markdown,
      title: doc.title ?? null,
      updatedAt: doc.updatedAt,
      updatedBy: doc.updatedBy,
      x: doc.x ?? null,
      y: doc.y ?? null,
    },
    ['markdown', 'title', 'updatedAt', 'updatedBy', 'x', 'y'],
  )
}

export function deleteGuideline(rows: RowBatch, canvasId: string, name: string) {
  rows.drop(t.guidelines, { canvasId, name })
}

/* Append-only doc history: a snapshot per save, '' marks a deletion. */
const MAX_GUIDELINE_VERSIONS = 50

export function saveGuidelineVersion(
  rows: RowBatch,
  canvasId: string,
  name: string,
  markdown: string,
  by: string,
  at: number,
) {
  const id = nanoid(10)
  rows.put(t.guidelineVersions, { id, canvasId, name, markdown, savedAt: at, savedBy: by })
  /* the oldest of the others make room for it: a batch reads the table without its own rows, but with them when it is
     sent again */
  const excess = db
    .select({ id: t.guidelineVersions.id })
    .from(t.guidelineVersions)
    .where(
      and(
        eq(t.guidelineVersions.canvasId, canvasId),
        eq(t.guidelineVersions.name, storable(name)),
        ne(t.guidelineVersions.id, id),
      ),
    )
    .orderBy(desc(t.guidelineVersions.savedAt))
    .offset(MAX_GUIDELINE_VERSIONS - 1)
  rows.also(
    `trim guideline ${canvasId}\0${name}`,
    db.delete(t.guidelineVersions).where(inArray(t.guidelineVersions.id, excess)),
  )
}

/** Newest first. Cold path — read straight from the database on demand. */
export async function listGuidelineVersions(canvasId: string, name: string) {
  return db
    .select()
    .from(t.guidelineVersions)
    .where(and(eq(t.guidelineVersions.canvasId, canvasId), eq(t.guidelineVersions.name, name)))
    .orderBy(desc(t.guidelineVersions.savedAt))
}

/** How many style guides each of these canvases has, from the table: for a list whose canvases
 *  are not all in memory (a canvas leaves memory only once its writes have landed). */
export async function guidelineCounts(canvasIds: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (!canvasIds.length) return counts
  const rows = await db
    .select({ canvasId: t.guidelines.canvasId, n: sql<number>`count(*)::int` })
    .from(t.guidelines)
    .where(inArray(t.guidelines.canvasId, [...canvasIds]))
    .groupBy(t.guidelines.canvasId)
  for (const row of rows) counts.set(row.canvasId, Number(row.n))
  return counts
}
