import { store } from '../store.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { broadcast } from './effects.ts'

/** canvas-actors: a loaded frame of an actor canvas rendered again from the definitions its
 *  actor committed (memory only, no version, as `propagateIntoFrame` renders one), for the
 *  feeder (server/canvas/actor/actorHost.ts). */
export function rerenderFromActor(
  canvasId: string,
  frameId: string,
  html: Parameters<typeof store.rerenderFrame>[1],
  actor: Actor,
): Frame | undefined {
  const rendered = store.rerenderFrame(frameId, html)
  if (!rendered) return undefined
  broadcast(canvasId, { type: 'frame:updated', frame: rendered, actor, rerender: true })
  return rendered
}
