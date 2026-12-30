import type { ComponentDef } from '../../../shared/components.ts'
import type { FrameDocument } from '../frames/frameSnapshot.ts'
import { frameThread } from '../frames/frameThread.ts'

export interface ActorRender {
  canvasId: string
  frameId: string
  document: FrameDocument
  defs: readonly ComponentDef[]
}

/** Actor commits and propagation share one worker, independent of cold page loads.
 * An unchanged document stays on the server without a second copy across the thread. */
export const renderActorFrame = frameThread<ActorRender, string | undefined>(
  new URL('./actorRenderWorker.ts', import.meta.url),
)

/** The store replaces definitions by identity, including on a rules-only edit. */
export function sameDefinitions(current: readonly ComponentDef[], snapshot: readonly ComponentDef[]) {
  return current.length === snapshot.length && current.every((def, i) => def === snapshot[i])
}
