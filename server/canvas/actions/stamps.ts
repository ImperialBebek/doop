import type { Actor } from '../../../shared/types.ts'
import * as persist from '../../db/persist.ts'
import { NotSaved } from '../../db/writes/notSaved.ts'
import { store } from '../store.ts'
import { dropKey } from './effects.ts'

/* Stamps that are in a frame's HTML in memory but not yet known to be on
   disk, per frame: the write that carries them, while one is out. An id is
   handed out only once its frame write has landed, whichever request made
   it and whether or not that first write failed. */
const unsavedStamps = new Map<string, { ids: Set<string>; write?: Promise<void> }>()

/** Resolves true once `id` is in a stored copy of the frame: at once for an
 *  id that was never pending, else after the write that carries it (a write
 *  already out is waited for; one that failed is retried once by this
 *  caller). False when the frame is gone or the write fails. Whoever types in the text sends it again instead: what
 *  they type goes nowhere without the id. */
export async function stampSaved(frameId: string, id: string, typist?: Actor): Promise<boolean> {
  let tried = false
  for (;;) {
    const pending = unsavedStamps.get(frameId)
    if (!pending?.ids.has(id)) return true
    if (pending.write) {
      await pending.write
      continue
    }
    const frame = store.getFrame(frameId)
    if (tried && frame && typist) throw new NotSaved(undefined, { resend: true })
    if (tried || !frame) return false
    tried = true
    /* the row is taken from the frame as it is now: every stamp so far goes in */
    const carried = new Set(pending.ids)
    const write: Promise<void> = persist
      .saveFrameNow(frame)
      .then(
        () => {
          /* deleted while the write was out: the write must not bring it back */
          if (!store.getFrame(frameId)) persist.deleteFrame(frameId, frame.canvasId)
          for (const stamp of carried) pending.ids.delete(stamp)
          if (!pending.ids.size && unsavedStamps.get(frameId) === pending) unsavedStamps.delete(frameId)
        },
        (err: unknown) => {
          console.error(`[comments] element id stamp on frame ${frameId} not written:`, err)
        },
      )
      .finally(() => {
        if (pending.write === write) pending.write = undefined
      })
    pending.write = write
  }
}

/** `id` is in the frame in memory, and not known to be in its row. */
export function noteStamp(frameId: string, id: string) {
  const pending = unsavedStamps.get(frameId) ?? { ids: new Set<string>() }
  pending.ids.add(id)
  unsavedStamps.set(frameId, pending)
}

export function forgetStamps(frameId: string) {
  dropKey(unsavedStamps, frameId)
}
