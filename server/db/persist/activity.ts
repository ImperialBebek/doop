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
  type ActivityRow = Omit<typeof t.activity.$inferSelect, 'at'> & { at: number | string }
  const result = await db.execute<ActivityRow>(sql`
    select a.id, a.canvas_id as "canvasId", a.actor_name as "actorName", a.actor_kind as "actorKind",
      a.actor_color as "actorColor", a.message, a.frame_id as "frameId", a.at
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
  return result.rows.map((row) => ({
    ...activityItem({ ...row, at: Number(row.at) }),
    canvasId: row.canvasId,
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
