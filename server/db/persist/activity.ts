import { desc, eq, sql } from 'drizzle-orm'
import type { ActivityItem } from '../../../shared/types.ts'
import { db } from '../index.ts'
import * as t from '../schema.ts'
import type { RowBatch } from '../writes/rowBatch.ts'

/* Activity lines are never held in memory: each is written here and sent to the canvas's room
   as it happens, and read back from the table when something shows them (the Activity tab, the
   home feed). */

function activityItem(row: typeof t.activity.$inferSelect): ActivityItem {
  return {
    id: row.id,
    actorName: row.actorName,
    actorKind: row.actorKind as ActivityItem['actorKind'],
    actorColor: row.actorColor,
    message: row.message,
    ...(row.frameId != null ? { frameId: row.frameId } : {}),
    at: row.at,
  }
}

/** A canvas's newest activity lines, newest first. A line is stored before its room hears of it, so
 *  a reader who joined after that still gets it. */
export async function readActivity(canvasId: string, limit: number): Promise<ActivityItem[]> {
  const rows = await db
    .select()
    .from(t.activity)
    .where(eq(t.activity.canvasId, canvasId))
    .orderBy(desc(t.activity.at))
    .limit(limit)
  return rows.map(activityItem)
}

/** The newest activity lines across these canvases, newest first, each with its canvas. */
export async function readRecentActivity(
  canvasIds: readonly string[],
  limit: number,
): Promise<(ActivityItem & { canvasId: string })[]> {
  if (!canvasIds.length) return []
  /* each canvas's newest few through (canvas_id, at), then the newest of those: never every row */
  const result = await db.execute(sql`
    select a.id, a.canvas_id, a.actor_name, a.actor_kind, a.actor_color, a.message, a.frame_id, a.at
    from canvases c
    cross join lateral (
      select * from activity where activity.canvas_id = c.id order by activity.at desc limit ${limit}
    ) a
    where c.id in (${sql.join(
      canvasIds.map((id) => sql`${id}`),
      sql`, `,
    )})
    order by a.at desc
    limit ${limit}`)
  const rows = (result as unknown as { rows: Record<string, unknown>[] }).rows
  return rows.map((row) => ({
    ...activityItem({
      id: String(row.id),
      canvasId: String(row.canvas_id),
      actorName: String(row.actor_name),
      actorKind: String(row.actor_kind),
      actorColor: String(row.actor_color),
      message: String(row.message),
      frameId: row.frame_id == null ? null : String(row.frame_id),
      at: Number(row.at),
    }),
    canvasId: String(row.canvas_id),
  }))
}

export function saveActivity(rows: RowBatch, canvasId: string, item: ActivityItem) {
  rows.put(t.activity, {
    id: item.id,
    canvasId,
    actorName: item.actorName,
    actorKind: item.actorKind,
    actorColor: item.actorColor,
    message: item.message,
    frameId: item.frameId ?? null,
    at: item.at,
  })
}
