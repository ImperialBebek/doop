import type { ConversionBackup, MaintenanceResult } from '../../../shared/componentMaintenanceTypes.ts'
import { and, eq } from 'drizzle-orm'
import { checkConversion, validBackup } from '../../../shared/componentMaintenance.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import type { Db } from '../index.ts'
import { outlineIn } from '../../canvas/frames/storedText.ts'
import { outlineColumns, writeOutlined } from './frameOutline.ts'
import { canvases, components, frames } from '../schema.ts'

type Reader = Pick<Db, 'select'>
export async function maintenanceDefinitions(db: Reader, canvasId: string, lock = false): Promise<ComponentDef[]> {
  const query = db.select().from(components).where(eq(components.canvasId, canvasId)).orderBy(components.name)
  const rows = await (lock ? query.for('share') : query)
  return rows.map(
    ({
      code,
      source,
      communityOrigin,
      renderRev,
      deletedAt,
      deletedBy,
      legacyHistory: _old,
      canvasId: _id,
      ...def
    }) => ({
      ...def,
      history: [],
      ...(code ? { code } : {}),
      ...(source ? { source } : {}),
      ...(communityOrigin ? { communityOrigin } : {}),
      ...(renderRev != null ? { renderRev } : {}),
      ...(deletedAt != null ? { deletedAt } : {}),
      ...(deletedBy != null ? { deletedBy } : {}),
    }),
  )
}

/** Only for a stopped writer. Do not run the ordinary save hooks or
 * rewrite a version, approval or comment. Lock ownership before the frame. */
export async function maintainServerFrame(
  db: Db,
  backup: ConversionBackup,
  action: 'apply' | 'restore',
): Promise<MaintenanceResult> {
  if (!validBackup(backup) || backup.owner !== 'server') return 'invalid'
  const { canvasId, frameId } = backup
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ store: canvases.frameStore })
      .from(canvases)
      .where(eq(canvases.id, canvasId))
      .for('share')
    if (!owner || owner.store !== null) return 'conflict'
    const where = and(eq(frames.canvasId, canvasId), eq(frames.id, frameId))
    const [row] = await tx.select().from(frames).where(where).for('update')
    if (!row) return 'conflict'
    const defs = await maintenanceDefinitions(tx, canvasId, true)
    const patch = checkConversion('server', row, defs, backup, action)
    if (typeof patch === 'string') return patch
    const outline = outlineIn(patch.html, defs)
    const write = tx
      .update(frames)
      .set({ ...patch, ...outlineColumns(outline, patch.updatedAt) })
      .where(where)
      .returning({ id: frames.id })
    await writeOutlined(tx, write, outline)
    return action === 'apply' ? 'applied' : 'restored'
  })
}
