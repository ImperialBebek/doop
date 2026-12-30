import { and, eq, isNotNull, sql, type SQLWrapper } from 'drizzle-orm'
import type { FrameOutline } from '../../canvas/frames/storedText.ts'
import { db } from '../index.ts'
import { componentRefs, frames } from '../schema.ts'

/** The columns of a frame's row that say what its HTML does, for the row at version `at`. */
export function outlineColumns(
  { length, colors, fonts, syncMarker, importedFrom, verified }: FrameOutline,
  at: number,
) {
  return {
    outlineAt: at,
    placementsAt: verified ? at : null,
    htmlLength: length,
    colors: [...colors],
    /* half a surrogate pair and a NUL: jsonb and text would refuse the whole row */
    fonts: fonts.map((font) => font.replace(/\p{Surrogate}|\0/gu, '')),
    syncMarker: syncMarker?.includes('\0') ? null : (syncMarker ?? null),
    importedFrom: importedFrom?.includes('\0') ? null : (importedFrom ?? null),
  }
}

/** For a write of a row whose HTML stays as it is: what the row says of it is true of its new version too. */
export const outlineMovedTo = (at: number) =>
  sql`CASE WHEN ${frames.outlineAt} = ${frames.updatedAt} THEN ${at}::bigint END`

/** Write a frame's row (`write`, returning its `id`) and the components its HTML places. They go in
 *  one statement, so neither is ever there without the other, and a frame that uses what it did
 *  has no row of these touched. Where `write` finds no row to change, nothing is. */
export async function writeOutlined(
  writer: Pick<typeof db, 'execute'>,
  write: SQLWrapper,
  { placed }: FrameOutline,
): Promise<void> {
  const counts = sql`${JSON.stringify(Object.fromEntries(placed))}::jsonb`
  await writer.execute(sql`
    WITH saved AS ${write},
    dropped AS (
      DELETE FROM ${componentRefs} USING saved
      WHERE ${componentRefs.frameId} = saved.id AND NOT jsonb_exists(${counts}, ${componentRefs.componentId})
    )
    INSERT INTO ${componentRefs} (frame_id, component_id, placed)
    SELECT saved.id, used.key, used.value::integer FROM saved, jsonb_each_text(${counts}) AS used
    ON CONFLICT (frame_id, component_id) DO UPDATE SET placed = excluded.placed
    WHERE ${componentRefs.placed} <> excluded.placed`)
}

/** The outline of a frame whose row is written already, unless the row has moved on. */
export function fileOutline(frameId: string, at: number, outline: FrameOutline): Promise<void> {
  const write = db
    .update(frames)
    .set(outlineColumns(outline, at))
    .where(and(eq(frames.id, frameId), eq(frames.updatedAt, at)))
    .returning({ id: frames.id })
  return writeOutlined(db, write, outline)
}

/** What the rows of a canvas's frames say of them, each with the version it is true of. One
 *  statement, so a save that lands meanwhile is read whole or not at all. */
export async function readOutlines(canvasId: string): Promise<Map<string, FrameOutline & { at: number }>> {
  const rows = await db
    .select({
      id: frames.id,
      at: frames.outlineAt,
      placementsAt: frames.placementsAt,
      length: frames.htmlLength,
      colors: frames.colors,
      fonts: frames.fonts,
      syncMarker: frames.syncMarker,
      importedFrom: frames.importedFrom,
      placed: sql<Record<string, number> | null>`(
        SELECT jsonb_object_agg(${componentRefs.componentId}, ${componentRefs.placed})
        FROM ${componentRefs} WHERE ${componentRefs.frameId} = ${frames.id})`,
    })
    .from(frames)
    .where(and(eq(frames.canvasId, canvasId), isNotNull(frames.outlineAt)))
  return new Map(
    rows.map(({ id, at, placementsAt, length, colors, fonts, syncMarker, importedFrom, placed }) => [
      id,
      {
        at: at ?? 0,
        verified: placementsAt === at,
        length: length ?? 0,
        placed: new Map(Object.entries(placed ?? {})),
        colors: colors ?? [],
        fonts: fonts ?? [],
        ...(syncMarker === null ? {} : { syncMarker }),
        ...(importedFrom === null ? {} : { importedFrom }),
      },
    ]),
  )
}

/** Mark existing rows only after checking the stored text on a read at that exact version. */
export async function verifyOutlines(versions: ReadonlyMap<string, number>) {
  if (!versions.size) return
  await db.execute(sql`
    UPDATE ${frames} SET placements_at = updated_at
    FROM jsonb_each_text(${JSON.stringify(Object.fromEntries(versions))}::jsonb) AS verified
    WHERE ${frames.id} = verified.key AND ${frames.updatedAt} = verified.value::bigint
      AND ${frames.outlineAt} = ${frames.updatedAt} AND ${frames.placementsAt} IS DISTINCT FROM ${frames.updatedAt}`)
}
