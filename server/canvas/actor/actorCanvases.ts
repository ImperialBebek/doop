import { randomUUID } from 'node:crypto'
import { noteEditSettings } from './actorEditSettings.ts'
import { hostActorOf } from './actorHost.ts'
import { appliedRevision, noteAppliedBaseline } from './actorWriters.ts'

/**
 * canvas-actors: every canvas kept in an actor (`frame_store = 'actor'`) is written by its actor
 * alone, from its birth: a new canvas's actor is seeded empty as the canvas is made
 * (`seedNewActorCanvas`), and a copy's is seeded with the copy.
 *
 * A new canvas's writes, and a browser's ticket to its actor, wait for its seed (`pendingSeed`):
 * what waited on a seed that failed fails with it, and later writes run all the same, on an
 * actor that was never seeded (it runs commands on an empty canvas).
 */

/** How long a seed is waited for. */
const SEED_MS = 15_000

/** canvas → its seed, while one is on its way */
const seeding = new Map<string, Promise<void>>()

/** A new canvas's seed, while it is on its way. */
export function pendingSeed(canvasId: string): Promise<void> | undefined {
  return seeding.get(canvasId)
}

/** A canvas was opened (`onActorOpened`, server/canvas/actor/actorLoad.ts): its browser-edit settings are looked at again, as
 *  a change made while it was out of memory, a font uploaded to its library, was not sent then
 *  (server/canvas/actor/actorEditSettings.ts). A new canvas's are sent once its seed is in. */
export function noteActorCanvasOpened(canvasId: string): Promise<void> {
  const seed = pendingSeed(canvasId)
  if (seed) return seed
  noteEditSettings(canvasId)
  return Promise.resolve()
}

/** A canvas just made on an actor: its actor seeded empty, so memory knows the revision it holds
 *  the actor at. One whose seed fails is written all the same; the feeder reads memory again at
 *  its first commit. */
export function seedNewActorCanvas(canvasId: string): Promise<void> {
  let running = seeding.get(canvasId)
  if (!running) {
    running = seed(canvasId).finally(() => seeding.delete(canvasId))
    seeding.set(canvasId, running)
  }
  return running
}

async function seed(canvasId: string): Promise<void> {
  const empty = { frames: [], components: [], revisions: [], tokens: [], settings: {} }
  try {
    const seeded = await inTime(hostActorOf(canvasId).seed(empty, { seedId: randomUUID(), done: true }), SEED_MS)
    /* seeded now, so memory (a new canvas, empty) holds the actor as of this revision, or a later
       one a re-read meanwhile found (its follower may read the actor's index before the seed is
       answered). Seeded before (an earlier answer was lost): the feeder reads memory again at its
       first commit */
    if (!seeded.refused)
      noteAppliedBaseline(canvasId, Math.max(appliedRevision(canvasId) ?? seeded.revision, seeded.revision))
  } finally {
    /* a browser's edit there runs with this server's settings */
    noteEditSettings(canvasId)
  }
}

/** `work`, or a rejection after `ms`, whichever comes first. */
function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
    timer.unref?.()
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}
