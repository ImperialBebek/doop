/* What the access gate reads from the database (server/workspaces/accessReads.ts), taken from the server's
   memory instead, for a unit test that runs with no database: a person's workspaces from `members`
   below, which the test fills, and each canvas as the store's copy has it,
   every workspace sharing by link and approving as editors. No workspace has folders: they are
   only in the database.

     vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
*/
import type { CanvasAccess, ListedCanvas, PersonAccess, WorkspaceFolders } from '../server/workspaces/accessReads.ts'
import { toLinkAccess } from '../shared/canvasRole.ts'
import type { WorkspaceRole } from '../shared/types.ts'

/** Who is in a workspace, for a test that has one: its id -> the people in it and their roles. Nobody otherwise. */
export const members = new Map<string, Map<string, WorkspaceRole>>()

async function person(userId: string): Promise<PersonAccess> {
  const workspaces = new Map<string, WorkspaceRole>()
  for (const [id, people] of members) {
    const role = people.get(userId)
    if (role) workspaces.set(id, role)
  }
  return { userId, workspaces, folders: new Map(), grants: new Map() }
}

let generation = 0

export async function readWorkspaceFolders(): Promise<WorkspaceFolders> {
  const began = generation
  return { folders: new Map(), current: () => began === generation }
}

/* the canvas as the store holds it, undefined when it does not */
async function canvas(canvasId: string): Promise<CanvasAccess | undefined> {
  const { store } = await import('../server/canvas/store.ts')
  const held = store.getCanvas(canvasId)
  if (!held) return undefined
  return {
    id: held.id,
    ...(held.ownerId ? { ownerId: held.ownerId } : {}),
    linkAccess: toLinkAccess(held.linkAccess),
    ...(held.workspaceId ? { workspaceId: held.workspaceId } : {}),
    ...(held.workspaceId && held.folderId ? { folderId: held.folderId } : {}),
    invites: new Map((held.memberIds ?? []).map((id) => [id, held.memberRoles?.[id] ?? 'edit'])),
    linkSharing: 'allowed',
    approvals: 'editors',
  }
}

export async function accessOn(userId: string, canvasId: string): Promise<[PersonAccess, CanvasAccess | undefined]> {
  return [await person(userId), await canvas(canvasId)]
}

export function personAccess(userId: string): Promise<PersonAccess> {
  return person(userId)
}

export async function readPeopleAccess(userIds: readonly string[]): Promise<Map<string, PersonAccess>> {
  return new Map(await Promise.all(userIds.map(async (id) => [id, await person(id)] as const)))
}

export async function readCanvasesAccess(canvasIds: readonly string[]): Promise<Map<string, CanvasAccess>> {
  const found = new Map<string, CanvasAccess>()
  for (const id of canvasIds) {
    const access = await canvas(id)
    if (access) found.set(id, access)
  }
  return found
}

/* every canvas the store holds with an owner, newest change first: the caller decides each one */
export async function readCanvasesReaching(): Promise<ListedCanvas[]> {
  const { store } = await import('../server/canvas/store.ts')
  const held = [...store.canvases.values()].filter((c) => c.ownerId).sort((a, b) => b.updatedAt - a.updatedAt)
  return Promise.all(
    held.map(async (c) => ({
      access: (await canvas(c.id))!,
      name: c.name,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      previewFrameId: c.previewFrameId ?? null,
    })),
  )
}

/* the store holds every canvas here, so a list counts nothing from frame rows */
export async function readListedFrames(): Promise<Map<string, { frameCount: number; previewFrameId?: string }>> {
  return new Map()
}

export async function readCanvasNames(canvasIds: readonly string[]): Promise<Map<string, string>> {
  const { store } = await import('../server/canvas/store.ts')
  return new Map(
    canvasIds.flatMap((id) => {
      const canvas = store.canvases.get(id)
      return canvas ? [[id, canvas.name] as const] : []
    }),
  )
}

export async function canvasIdsOpenToEdit(): Promise<string[]> {
  const { store } = await import('../server/canvas/store.ts')
  return [...store.canvases.values()].filter((c) => c.linkAccess === 'edit' || !c.ownerId).map((c) => c.id)
}

export async function workspaceCanvasIds(workspaceId: string): Promise<string[]> {
  const { store } = await import('../server/canvas/store.ts')
  return [...store.canvases.values()].filter((c) => c.workspaceId === workspaceId).map((c) => c.id)
}

export async function readActorRevocations(scope: readonly string[] | 'all' | 'pending' | { workspaceId: string }) {
  const { store } = await import('../server/canvas/store.ts')
  if (scope === 'pending') return []
  const asked =
    scope === 'all' ? undefined : new Set('workspaceId' in scope ? await workspaceCanvasIds(scope.workspaceId) : scope)
  return [...store.canvases.values()]
    .filter((c) => c.frameStore === 'actor' && (!asked || asked.has(c.id)))
    .map((c) => ({ id: c.id, token: null }))
}

export async function accessWrite<T>(write: PromiseLike<T>): Promise<T> {
  return write
}

export class AccessNotSaved extends Error {}

export function forgetPeopleAccess(): void {
  generation++
}
