import { and, eq } from 'drizzle-orm'
import type { FrameMap } from '../shared/frameMap.ts'
import type { Frame } from '../shared/types.ts'
import { isActorCanvas } from './actorCanvasRegistry.ts'
import type { CanvasBackend } from './canvasBackend.ts'
import { frameRow, tokenRow } from './db/contentRows.ts'
import { loadFrameHtml } from './db/frameHtmlRows.ts'
import { db } from './db/index.ts'
import * as t from './db/schema.ts'
import { insertCopyRows } from './db/writes/canvasRow.ts'
import { componentWritePending, pendingComponentWrites } from './db/writes/componentQueue.ts'
import {
  deleteComponent,
  insertCopiedComponents,
  isStored,
  noteCopiedComponents,
  saveComponent,
} from './db/writes/componentRows.ts'
import type { FrameSaves } from './db/writes/frameQueue.ts'
import { assetsNamed, saveRow, syncAssetRefs } from './db/writes/frameRow.ts'
import { atRest, restingComponents, restingVersion, storesAs, type Resting } from './db/writes/restingHtml.ts'
import { queueRowWrite } from './db/writes/rowQueue.ts'
import { htmlLoaded } from './frameHtml.ts'
import { frameMapOf, keepFrameMap, mapAtHand, standingMap } from './frameMaps.ts'
import { keepOutline, outlineToFile } from './storedText.ts'
import { writtenFrames, type WrittenFrames } from './writeOut.ts'

/** A canvas kept in Postgres whole: its frames' HTML in their rows, with each component instance a
 *  reference, its components and its tokens in tables of their own. */
export const postgresBackend: CanvasBackend = {
  /* its rows are all there is to it: nothing to open, follow or keep in line */
  begin() {},
  contentLeftOut: () => undefined,
  isOpen: () => true,
  open: () => Promise.resolve(),
  close() {},
  readUnopened: () => undefined,
  readStreams: () => undefined,
  rowsCurrent: () => true,

  async readHtml(canvasId, frameIds, memory) {
    const stored = await loadFrameHtml(frameIds)
    await memory.readRevisionsFor(canvasId, stored.values())
    for (const id of frameIds) {
      const frame = memory.frame(id)
      /* gone, or written while the read was in flight: that html is newer */
      if (!frame || htmlLoaded(frame)) continue
      const html = stored.get(id)
      if (html === undefined) console.error('[store] frame has no stored html', id)
      await memory.takeHtml(frame, html ?? '', true)
    }
  },

  readFrameHtml: async (_canvasId, frameId) => (await loadFrameHtml([frameId])).get(frameId),

  /* not while a save of one of its components has not landed: memory alone holds that revision */
  revisionsStored: (canvasId) => !componentWritePending(canvasId),
  isStored,

  writeFrameRow,

  async versionAtRest(version, map, standing) {
    if (restingComponents(version.canvasId)?.length) await pendingComponentWrites(version.canvasId)
    return restingVersion(version, isStored, map, standing)
  },

  saveComponent,
  deleteComponent,

  saveToken(canvasId, token) {
    const row = tokenRow(canvasId, token)
    queueTokenWrite(canvasId, token.name, () =>
      db
        .insert(t.designTokens)
        .values(row)
        .onConflictDoUpdate({
          target: [t.designTokens.canvasId, t.designTokens.name],
          set: {
            type: row.type,
            value: row.value,
            themes: row.themes,
            description: row.description,
            order: row.order,
            updatedAt: row.updatedAt,
            updatedBy: row.updatedBy,
          },
        }),
    )
  },

  deleteToken(canvasId, name) {
    queueTokenWrite(canvasId, name, () =>
      db.delete(t.designTokens).where(and(eq(t.designTokens.canvasId, canvasId), eq(t.designTokens.name, name))),
    )
  },

  noteSettings() {},

  async saveCopy(canvas, stored) {
    /* a frame copied as its references is stored as them, and any other as it is, written out: making
       every frame of a canvas compact in one turn is the whole-canvas work this server never does at
       once (2026-11-11). Such a one goes compact on its own first write; a read takes either form */
    await insertCopyRows(canvas, stored, 'whole', async (tx) => {
      await insertCopiedComponents(tx, canvas)
      if (canvas.tokens?.length)
        await tx.insert(t.designTokens).values(canvas.tokens.map((token) => tokenRow(canvas.id, token)))
    })
    noteCopiedComponents(canvas)
    return undefined
  },

  noteDeletion: () => Promise.resolve(),
  deleteDesign: () => [],
}

/* Writes to one token run in order (queueRowWrite): a rename followed by an edit of the
   same row must not let the earlier write land last on a pooled connection. */
function queueTokenWrite(canvasId: string, name: string, write: () => Promise<unknown>) {
  queueRowWrite(t.designTokens, `${canvasId}\0${name}`, canvasId, write)
}

async function writeFrameRow(f: Frame, mustLand: boolean, saves: FrameSaves): Promise<void> {
  let written: WrittenFrames | undefined
  /* a reference needs its definition's row: the canvas's queued component writes go first,
     and the frame is read once they have landed, as it stands then */
  if (restingComponents(f.canvasId)?.length) {
    const before = saves.generation()
    await pendingComponentWrites(f.canvasId)
    /* a large frame held as references its row cannot store as they are. A component change can
       leave a whole canvas of them, all saved at once: a worker writes them out */
    if (standingMap(f) && !restingAlready(f)) written = await writtenFrames(f.canvasId, () => [f])
    /* A delete and a later save under the same id must not revive this frame. */
    if (!restingComponents(f.canvasId) || (before && !saves.generation())) return
    if (!mustLand && saves.generation() !== before) return
  }
  const generation = saves.generation()
  const standing = restingAlready(f)
  const html = standing ? undefined : (written?.whole(f) ?? f).html
  // Capture the fields and the document together, before any worker wait.
  const row = frameRow(f, '')
  const prior = frameMapOf(f)
  let resting: Resting | Promise<Resting> = standing
    ? { html: standing.source, map: standing }
    : /* of a design replaced whole, the map alone may be left: it is not written out to be compared */
      atRest(f.canvasId, html ?? '', isStored, mapAtHand(f) ? prior : undefined)
  if (resting instanceof Promise) {
    resting = await resting
    /* its canvas is gone, or an actor's by now */
    if (!restingComponents(f.canvasId) || isActorCanvas(f.canvasId)) return
    if (saves.generation() !== generation) {
      /* what was converted is the frame a moment ago: the next conversion starts from it */
      if (resting.map && htmlLoaded(f) && frameMapOf(f) === prior) keepFrameMap(f, resting.map)
      // A later save owns its own debounce. A deleted or already flushed row must stay gone.
      return mustLand && saves.generation() ? writeFrameRow(f, mustLand, saves) : undefined
    }
  }
  /* a component change that rendered the frame again meanwhile saved nothing, and left the map of
     what the frame shows now: that one stands */
  if (htmlLoaded(f) && frameMapOf(f) === prior) keepFrameMap(f, resting.map)
  const outline = outlineToFile(f, resting.html, restingComponents(f.canvasId))
  row.html = resting.html
  await saveRow(row, outline)
  if (outline && f.updatedAt === row.updatedAt) keepOutline(f, outline)
  /* a save made while this one was in flight keeps the frame dirty */
  saves.stored(generation)
  if (standing) await syncAssetRefs(f, assetsNamed(f.canvasId, standing).size ? standing.view : '')
  else if (html !== undefined) await syncAssetRefs(f, html)
}

/** The map of a frame held as its references, when those are what its row stores: every
 *  definition they need is current and in the database. */
function restingAlready(frame: Frame): FrameMap | undefined {
  const map = standingMap(frame)
  return map && storesAs(frame.canvasId, map, isStored) ? map : undefined
}
