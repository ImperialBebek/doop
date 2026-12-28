import { noteEditSettings } from '../../server/canvas/actor/actorEditSettings.ts'
import { noteActorCanvases, seedActorCanvas } from '../../server/canvas/actor/actorFrames.ts'
import { noteAppliedBaseline } from '../../server/canvas/actor/actorWriters.ts'
import { store } from '../../server/canvas/store.ts'

/** Put a canvas a test built in memory into its actor, as a copied canvas is (`seedActorCanvas`:
 *  its frames, components, tokens and themes), memory as of the seed's revision, its browser-edit
 *  settings sent. Against the local actor runtime; import it after the test's mocks. */
export async function seedFromMemory(canvasId: string): Promise<void> {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) throw new Error(`no canvas ${canvasId}`)
  canvas.frameStore = 'actor'
  noteActorCanvases([canvas])
  const seeded = await seedActorCanvas(canvas)
  if (seeded.refused) throw new Error(`canvas ${canvasId}'s actor already holds something`)
  noteAppliedBaseline(canvasId, seeded.revision)
  noteEditSettings(canvasId)
}
