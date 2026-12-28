import { isActorCanvas } from './actorCanvasRegistry.ts'

/**
 * canvas-actors: the guard that keeps the server's copy of an actor canvas a cache with one
 * feeder (.context/plans/actor-owns-writes.md, section 3). Every actor canvas
 * (server/canvas/actor/actorFrames.ts) is written by its actor: its writes are commands the canvas write entry
 * sends there (server/canvas/actor/actorHost.ts), and what the actor committed is applied to memory by one
 * function (`applyCommitted`). Any other write to such a canvas's frames, components or tokens in
 * the store throws (`ActorCacheWriteError`), so nothing writes the cache behind the actor's back.
 */

/** how deep the one feeder is running: while it is, the store takes writes to actor canvases */
let feeding = 0

/** A write to an actor canvas's cache that did not come from the feeder. */
export class ActorCacheWriteError extends Error {
  constructor(canvasId: string, what: string) {
    super(`${what} on canvas ${canvasId}, which its actor writes: only an actor's committed write may change it`)
    this.name = 'ActorCacheWriteError'
  }
}

/** Run `work` as the feeder: the one writer of an actor canvas's cache. */
export function asFeeder<T>(work: () => T): T {
  feeding++
  try {
    return work()
  } finally {
    feeding--
  }
}

/* canvas → the revision through which its memory holds every commit of its actor */
const applied = new Map<string, number>()

/** An actor canvas's memory holds its actor as of `revision` (an open, a seed, a re-read). */
export function noteAppliedBaseline(canvasId: string, revision: number) {
  applied.set(canvasId, revision)
}

/** The revision through which an actor canvas's memory holds every commit, when known. */
export function appliedRevision(canvasId: string): number | undefined {
  return applied.get(canvasId)
}

/** The guard every store write to frames, components and tokens calls: an actor canvas takes
 *  them from the feeder alone. A write that waited, for its turn or for a worker, asks it before
 *  it goes on. */
export function requireFeeder(canvasId: string, what: string) {
  if (feeding || !isActorCanvas(canvasId)) return
  throw new ActorCacheWriteError(canvasId, what)
}
