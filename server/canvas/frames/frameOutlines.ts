import { readOutlines } from '../../db/writes/frameOutline.ts'
import { store } from '../store.ts'
import { frameStyle, importedFromKnown, keepOutline, outlineKnown, placedIn } from './storedText.ts'

/** How long reading frames' text may keep the thread before others get a turn. */
const SLICE_MS = 8

/** Have what a list says of the canvas's frames (server/canvas/frames/storedText.ts) at hand: from their rows,
 *  and from the HTML of those alone whose row does not say it yet, saved last by a release
 *  without it or copied and not written since. */
export async function loadOutlines(canvasId: string): Promise<void> {
  /* an actor canvas's frames are as its actor has them after this */
  const canvas = await store.loadPages(canvasId, [])
  if (!canvas) return
  const unknown = () => canvas.frames.filter((frame) => !outlineKnown(frame))
  if (unknown().length) {
    const rows = await readOutlines(canvasId)
    for (const frame of unknown()) {
      const row = rows.get(frame.id)
      if (row?.at === frame.updatedAt) keepOutline(frame, row)
    }
    const missing = unknown().map((frame) => frame.id)
    if (missing.length) await store.loadPages(canvasId, [], missing)
  }
  let started = performance.now()
  for (const frame of [...canvas.frames]) {
    if (performance.now() - started > SLICE_MS) {
      await new Promise((resolve) => setImmediate(resolve))
      started = performance.now()
    }
    /* dropped, or its page let go, meanwhile: the list says so when it reads it */
    if (!outlineKnown(frame)) continue
    placedIn(frame, canvas.components ?? [])
    if (!canvas.tokens?.length) frameStyle(frame)
  }
}

/** Have where the canvas's frames were imported from at hand (`frameImportedFrom`): from their rows, and from the
 *  HTML of those alone whose row does not say. */
export async function loadImportedFrom(canvasId: string): Promise<void> {
  await loadOutlines(canvasId)
  const missing = store.getCanvas(canvasId)?.frames.filter((frame) => !importedFromKnown(frame)) ?? []
  if (missing.length)
    await store.loadPages(
      canvasId,
      [],
      missing.map((frame) => frame.id),
    )
}
