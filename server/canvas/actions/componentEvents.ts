import { wireComponent, type ComponentDef } from '../../../shared/components.ts'
import { store } from '../store.ts'
import { holdWorkspace } from '../heldWorkspaces.ts'
import { teamOfCanvas } from '../../workspaces/customAgents.ts'
import type { Actor, Canvas } from '../../../shared/types.ts'
import { openRooms, broadcast, logActivity, touch } from './effects.ts'
import { frameStatusesFor } from './frameStatuses.ts'

/** A component's own line in the activity feed. */
export function logComponent(canvasId: string, actor: Actor, line: string) {
  logActivity(canvasId, actor, line)
  touch(canvasId, actor)
}

export function broadcastComponent(canvasId: string, component: ComponentDef, actor: Actor) {
  broadcast(canvasId, { type: 'component', id: component.id, component: wireComponent(component), actor })
}

/** A library published or withdrew something: every open canvas of its workspace hears,
 *  the library canvas included (its own panel shows what is still unpublished). A canvas
 *  nobody has open reads its libraries when it is opened. */
export function broadcastLibrary(library: Pick<Canvas, 'id' | 'workspaceId'>, actor: Actor) {
  for (const canvasId of openRooms()) {
    const hears =
      canvasId === library.id ||
      (!!library.workspaceId && store.getCanvas(canvasId)?.workspaceId === library.workspaceId)
    if (hears) broadcast(canvasId, { type: 'library', actor })
  }
}

/** A canvas moved between a workspace and its owner's personal space (or got
 *  an owner): its team is now another scope's, so its room hears the new one. */
export async function announceTeam(canvasId: string): Promise<void> {
  const canvas = await store.open(canvasId)
  if (!canvas) return
  broadcast(canvas.id, { type: 'team', team: await teamOfCanvas(canvas) })
  broadcast(canvas.id, { type: 'frame-statuses', statuses: frameStatusesFor(canvas.id) })
}

/** A workspace changed its frame statuses: every canvas in it gets the list. */
export async function broadcastFrameStatuses(workspaceId: string): Promise<void> {
  /* read again first: a tab that joins meanwhile has the old list and is in the room for the new one, or the new one */
  await holdWorkspace(workspaceId)
  for (const canvasId of openRooms()) {
    if (store.canvasIfLoaded(canvasId)?.workspaceId === workspaceId)
      broadcast(canvasId, { type: 'frame-statuses', statuses: frameStatusesFor(canvasId) })
  }
}

/** A workspace's (or a person's own) custom agents changed: every open canvas
 *  that takes its agents from there gets the new list, so its mention picker
 *  and its automation steps offer what the team now has. */
export function broadcastCustomAgents(scope: { workspaceId: string } | { ownerId: string }): Promise<void> {
  /* one after another, so a room hears two changes in the order they were stored */
  const told = lastTold.then(() => tellTeam(scope))
  lastTold = told.catch(() => {})
  return told
}

let lastTold = Promise.resolve()

async function tellTeam(scope: { workspaceId: string } | { ownerId: string }): Promise<void> {
  const team = await teamOfCanvas(scope)
  for (const canvasId of openRooms()) {
    /* a room whose canvas is still being read has nothing on screen to update yet */
    const canvas = store.canvasIfLoaded(canvasId)
    if (!canvas) continue
    const hears =
      'workspaceId' in scope
        ? canvas.workspaceId === scope.workspaceId
        : !canvas.workspaceId && canvas.ownerId === scope.ownerId
    if (hears) broadcast(canvas.id, { type: 'team', team })
  }
}
