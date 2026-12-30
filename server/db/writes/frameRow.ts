import { eq } from 'drizzle-orm'
import type { ComponentDef } from '../../../shared/components.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import type { Frame } from '../../../shared/types.ts'
import { extractAssetIds } from '../../assets/assets.ts'
import type { FrameOutline } from '../../canvas/frames/storedText.ts'
import type { frameRow } from '../contentRows.ts'
import { db, type Db } from '../index.ts'
import * as t from '../schema.ts'
import { outlineColumns, outlineMovedTo, writeOutlined } from './frameOutline.ts'

/* The rows every canvas's frames have, whichever backend keeps their HTML (server/canvas/canvasBackend.ts):
   the frame's own, the components it uses and the assets it shows. */

/** A frame's row, and the components it uses with it where its outline is known. `sameText`: the
 *  row is of the HTML it already describes, whose fields alone changed. */
export async function saveRow(
  row: ReturnType<typeof frameRow>,
  outline: FrameOutline | undefined,
  sameText = false,
): Promise<void> {
  const values = { ...row, ...(outline ? outlineColumns(outline, row.updatedAt) : {}) }
  const { id: _id, createdAt: _createdAt, ...columns } = values
  const set = sameText && !outline ? { ...columns, outlineAt: outlineMovedTo(row.updatedAt) } : columns
  const write = db.insert(t.frames).values(values).onConflictDoUpdate({ target: t.frames.id, set })
  if (outline) await writeOutlined(db, write.returning({ id: t.frames.id }), outline)
  else await write
}

/* A frame's stored HTML is its source: an asset only a component's stylesheet names (a
   background image) is in what the canvas composes into the frame, not in the row. The
   server hands over that view (server/wiring.ts, `composedHtml`); without one, the HTML as
   stored is read. */
let assetView: (canvasId: string, html: string) => string = (_canvasId, html) => html

export function viewAssetsThrough(view: (canvasId: string, html: string) => string) {
  assetView = view
}

/** The assets this HTML shows on its canvas. */
const assetsShown = (canvasId: string, html: string) => extractAssetIds(assetView(canvasId, html))

/** The assets a frame held as its references can show, without writing it out. All it shows is in its
 *  source, its components' markup and the values of their props, and what the canvas composes in for
 *  those. One that every instance overrides is among them. */
export function assetsNamed(
  canvasId: string,
  { source, defs }: { source: string; defs: readonly ComponentDef[] },
): Set<string> {
  const markup = defs.map(
    ({ id, template, props }) => `<i ${DOOP_ATTR.instance}="${id}"></i>${template}${JSON.stringify(props)}`,
  )
  return assetsShown(canvasId, [source, ...markup].join('\n'))
}

/** Make a frame's `asset_refs` those of this HTML, the frame as it renders. They are recomputed whole
 *  on every durable write (never increment/decrement, so nothing drifts). A change to a component's
 *  stylesheet writes no frame, so an asset it starts to name joins a frame's refs with that frame's
 *  own next write. */
export async function syncAssetRefs(
  frame: Pick<Frame, 'id' | 'canvasId'>,
  html: string,
  writer: Pick<Db, 'insert' | 'delete'> = db,
): Promise<void> {
  const frameId = frame.id
  const ids = [...assetsShown(frame.canvasId, html)]
  await writer.delete(t.assetRefs).where(eq(t.assetRefs.frameId, frameId))
  if (ids.length) {
    await writer
      .insert(t.assetRefs)
      .values(ids.map((assetId) => ({ assetId, frameId })))
      .onConflictDoNothing()
  }
}
