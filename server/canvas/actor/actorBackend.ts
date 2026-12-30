import { eq } from 'drizzle-orm'
import type { Frame } from '../../../shared/types.ts'
import { noteCanvasSaved } from './actorEditSettings.ts'
import { fileMissedComponents } from './actorComponentRows.ts'
import { loadActorContent } from './actorContent.ts'
import {
  destroyActorCanvas,
  loadActorFrameOneHtml,
  readActorStreams,
  resumeActorCleanups as resumeActorDestroys,
  seedActorCanvas,
} from './actorFrames.ts'
import {
  actorRowsAligned,
  beginActorCanvas,
  beginActorCopy,
  closeActor,
  isActorOpen,
  openActor,
  readActorPage,
  readUnopenedActor,
} from './actorLoad.ts'
import type { CanvasBackend } from '../canvasBackend.ts'
import { unloadContent } from '../canvasContent.ts'
import { frameRow } from '../../db/contentRows.ts'
import { db } from '../../db/index.ts'
import * as t from '../../db/schema.ts'
import { readActorFrameHtml } from '../../db/writes/actorFrameRows.ts'
import { insertCopyRows } from '../../db/writes/canvasRow.ts'
import { deleteComponent, insertActorComponents, saveActorComponent } from '../../db/writes/componentRows.ts'
import type { FrameSaves } from '../../db/writes/frameQueue.ts'
import { fileOutline } from '../../db/writes/frameOutline.ts'
import { saveRow, syncAssetRefs } from '../../db/writes/frameRow.ts'
import { swallow } from '../../db/writes/lifecycle.ts'
import { atRest, restingComponents, restingVersion } from '../../db/writes/restingHtml.ts'
import { htmlLoaded, residentSource } from '../frames/frameHtml.ts'
import { standingMap } from '../frames/frameMaps.ts'
import { describedStill, filedOutline, keepOutline, outlineToFile } from '../frames/storedText.ts'

/* Memory holds of an actor canvas's components only what its actor committed or keeps
   (server/canvas/actor/actorContent.ts): every one is stored */
const allStored = () => true

/** A canvas kept in an actor (server/canvas/actor/actorFrames.ts), which writes it: by the time a save gets here
 *  the actor has committed the change. Tokens are nowhere else; of a frame Postgres keeps the row, without
 *  its HTML, and what lists ask of it, and of a component the row without its content. */
export const actorBackend: CanvasBackend = {
  begin: (canvasId, copied) => (copied ? beginActorCopy(canvasId, copied.revision) : beginActorCanvas(canvasId)),
  contentLeftOut(canvas) {
    const { id: canvasId, components: filed = [] } = canvas
    unloadContent(canvas)
    return async () => {
      const content = await loadActorContent(canvasId)
      fileMissedComponents(canvasId, content.components, filed)
      return content
    }
  },
  isOpen: isActorOpen,
  open: openActor,
  close: closeActor,
  readHtml: readActorPage,
  readStored: async (canvasId, frameIds) =>
    new Map((await readActorFrameHtml(canvasId, frameIds)).map((frame) => [frame.id, frame.html])),
  readFrameHtml: loadActorFrameOneHtml,
  readUnopened: (canvasId, frameIds) => (isActorOpen(canvasId) ? undefined : readUnopenedActor(canvasId, frameIds)),
  /* a stream outlives the server that began it: its actor keeps it */
  readStreams: readActorStreams,
  rowsCurrent: actorRowsAligned,
  /* they come with the components from the actor, whose copy is compared with memory's whole history */
  revisionsStored: () => false,
  isStored: allStored,

  writeFrameRow,
  versionAtRest: (version, map, standing) => restingVersion(version, allStored, map, standing),

  saveComponent: saveActorComponent,
  deleteComponent,
  saveToken() {},
  deleteToken() {},

  /** a browser's edit runs in the actor, with the canvas's pages and fonts (server/canvas/actor/actorEditSettings.ts) */
  noteSettings({ id, workspaceId, ownerId, pages }) {
    noteCanvasSaved(id, JSON.stringify([workspaceId ?? null, ownerId ?? null, (pages ?? []).map((page) => page.id)]))
  },

  /** The copy's actor is filled first, frames, components, tokens and themes, and written by the
   *  actor from then on. A failure of either step destroys it again, unless the actor refused the
   *  seed, which wrote nothing. */
  async saveCopy(canvas, stored) {
    const seeded = await seedActorCanvas(canvas, stored).catch((error: unknown) => {
      destroyActorCanvas(canvas.id)
      throw error
    })
    if (seeded.refused) throw new Error(`canvas ${canvas.id}'s actor already holds a canvas: the copy was not made`)
    try {
      await insertCopyRows(canvas, stored, 'without HTML', (tx) =>
        insertActorComponents(tx, canvas.id, canvas.components),
      )
    } catch (error) {
      destroyActorCanvas(canvas.id)
      throw error
    }
    return seeded
  },

  noteDeletion: (writer, canvasId) =>
    writer.insert(t.actorCleanups).values({ canvasId, createdAt: Date.now() }).onConflictDoNothing(),

  deleteDesign(canvasId) {
    closeActor(canvasId)
    /* noted first, so a restart before the actor confirms still finishes the job */
    const noted = actorBackend
      .noteDeletion(db, canvasId)
      .catch((error: unknown) => console.error('[db] could not note an actor cleanup', canvasId, error))
    return destroyActorCanvas(canvasId, () => swallow(noted.then(() => clearDeletion(canvasId))))
  },
}

const clearDeletion = (canvasId: string) => db.delete(t.actorCleanups).where(eq(t.actorCleanups.canvasId, canvasId))

/** Finish the deletions a restart interrupted (boot, with DURABLE_ACTORS_CONTROL_PLANE_URL set). */
export async function resumeActorCleanups(): Promise<void> {
  const rows = await db.select({ canvasId: t.actorCleanups.canvasId }).from(t.actorCleanups)
  resumeActorDestroys(
    rows.map((row) => row.canvasId),
    (canvasId) => swallow(clearDeletion(canvasId)),
  )
}

/* the row is written as soon as the actor has the frame: with what it says already, or what the
   frame uses is filed after it */
async function writeFrameRow(f: Frame, _mustLand: boolean, saves: FrameSaves): Promise<void> {
  const generation = saves.generation()
  /* one whose page is out of memory (the feeder files its fields alone) is never read */
  const html = htmlLoaded(f) ? f.html : undefined
  const row = frameRow(f, '')
  const outline = filedOutline(f)
  await saveRow(row, outline, html === undefined && describedStill(f))
  if (outline && f.updatedAt === row.updatedAt) keepOutline(f, outline)
  /* a save made while this one was in flight keeps the frame dirty */
  saves.stored(generation)
  if (html === undefined) return
  await syncAssetRefs(f, html)
  /* or what it says was written by a release that did not note where the frame was imported from */
  if (outline?.importedFrom === undefined) await fileActorOutline(f, html, row.updatedAt)
}

/** File what a frame uses, whose row is written. `html` is the frame as it renders; its actor
 *  stores it as references, and those are what is described. */
export async function fileActorOutline(frame: Frame, html: string, at: number): Promise<void> {
  const text =
    standingMap(frame)?.source ?? residentSource(frame) ?? (await atRest(frame.canvasId, html, allStored)).html
  const outline = outlineToFile(frame, text, restingComponents(frame.canvasId))
  if (!outline) return
  await fileOutline(frame.id, at, outline)
  if (frame.updatedAt === at) keepOutline(frame, outline)
}
