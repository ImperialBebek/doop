import type { CanvasRole, LinkAccess } from '../../shared/canvasRole.ts'
import type { Canvas, CommunityCategory } from '../../shared/types.ts'
import * as persist from '../db/persist.ts'
import { requireBoundary } from '../db/writes/journal.ts'
import { accessWrite } from '../workspaces/accessReads.ts'
import { revokeActorAccess } from './actor/actorFrames.ts'
import { store } from './store.ts'

/** Who can open a canvas and where it is listed. Each change is in the database before memory has it, and is not
 *  undone with the operation it is part of. */

let accessListener: (canvasId: string, teamChanged: boolean) => void = () => {}

export function onAccessChanged(listener: (canvasId: string, teamChanged: boolean) => void) {
  accessListener = listener
}

/** Write access changes first. Return undefined if this copy left memory during the write. */
async function storeAccess(
  c: Canvas,
  change: persist.CanvasAccessChange,
): Promise<{ linkClosed: boolean; unlisted: boolean } | undefined> {
  const written = await accessWrite(persist.writeCanvasAccess(c.id, change))
  /* The socket outlives eviction. Revoke on commit even if this copy is gone. */
  if (written.token) revokeActorAccess({ id: c.id, token: written.token })
  return store.canvasIfLoaded(c.id) === c ? written : undefined
}

/** Recheck live connections immediately because the access change is already durable. */
function accessChanged(c: Canvas, teamChanged: boolean) {
  persist.noteActorSettings(c)
  accessListener(c.id, teamChanged)
}

export async function claimCanvas(id: string, userId: string): Promise<Canvas | undefined> {
  const c = store.getCanvas(id)
  if (!c || c.ownerId) return undefined
  requireBoundary('claimCanvas')
  /* Only the first claim may set the owner, even across servers. */
  if (!(await accessWrite(persist.claimCanvasRow(id, userId)))) return undefined
  revokeActorAccess(id)
  if (store.canvasIfLoaded(id) !== c) return undefined
  c.ownerId = userId
  accessChanged(c, true)
  return c
}

/** Privacy changes must leave the design's updatedAt intact. */
export async function setLinkAccess(id: string, mode: LinkAccess): Promise<Canvas | undefined> {
  const c = store.getCanvas(id)
  if (!c) return undefined
  requireBoundary('setLinkAccess')
  if (!(await storeAccess(c, { linkAccess: mode }))) return undefined
  if (mode === 'none') delete c.linkAccess
  else c.linkAccess = mode
  accessChanged(c, false)
  return c
}

/**
 * The caller authorizes the move. Undefined means personal. `closeSharing` also revokes link and gallery
 * access atomically.
 */
export async function setWorkspace(
  id: string,
  workspaceId: string | undefined,
  closeSharing = false,
): Promise<Canvas | undefined> {
  const c = store.getCanvas(id)
  if (!c) return undefined
  requireBoundary('setWorkspace')
  /* Folders belong to one workspace, so moves always land at the top level. */
  const change: persist.CanvasAccessChange = { workspaceId: workspaceId ?? null, folderId: null }
  if (closeSharing) {
    change.linkAccess = 'none'
    change.unlist = true
  }
  const written = await storeAccess(c, change)
  if (!written) return undefined
  if (workspaceId) c.workspaceId = workspaceId
  else delete c.workspaceId
  delete c.folderId
  if (closeSharing || written.linkClosed || written.unlisted) dropSharing(c)
  /* Moving a library can change other canvases' dependencies. */
  store.content.reachChanged()
  accessChanged(c, true)
  return c
}

/** Apply a workspace sharing restriction that already committed in the database. */
export function closePublicSharing(canvasIds: readonly string[]): string[] {
  const closed: string[] = []
  for (const id of canvasIds) {
    const c = store.canvasIfLoaded(id)
    if (!c || (!c.linkAccess && c.publishedAt === undefined)) continue
    requireBoundary('closePublicSharing')
    closed.push(id)
    dropSharing(c)
  }
  return closed
}

function dropSharing(c: Canvas) {
  delete c.linkAccess
  unlist(c)
}

/** The caller authorizes the move. Undefined means the top level of the workspace. */
export async function setFolder(id: string, folderId: string | undefined): Promise<Canvas | undefined> {
  const c = store.getCanvas(id)
  if (!c?.workspaceId) return undefined
  requireBoundary('setFolder')
  if (!(await storeAccess(c, { folderId: folderId ?? null }))) return undefined
  if (folderId) c.folderId = folderId
  else delete c.folderId
  accessChanged(c, false)
  return c
}

/** The database has already moved these canvases back to personal space. */
export function detachWorkspace(canvasIds: readonly string[]) {
  for (const id of canvasIds) {
    const c = store.canvasIfLoaded(id)
    if (!c) continue
    requireBoundary('detachWorkspace')
    delete c.workspaceId
    delete c.folderId
    store.content.reachChanged()
    persist.noteActorSettings(c)
    accessListener(id, true)
  }
}

/** Editing a listing must preserve its original publish date and the design's updatedAt. */
export async function listCanvas(
  id: string,
  listing: { description: string; category: CommunityCategory } | null,
): Promise<Canvas | undefined> {
  const c = store.getCanvas(id)
  if (!c) return undefined
  requireBoundary('listCanvas')
  const publishedAt = await accessWrite(
    persist.writeCanvasListing(id, listing && { description: listing.description || null, category: listing.category }),
  )
  if (store.canvasIfLoaded(id) !== c) return undefined
  if (publishedAt === null || !listing) {
    unlist(c)
    return c
  }
  c.publishedAt = publishedAt
  c.category = listing.category
  if (listing.description) c.description = listing.description
  else delete c.description
  return c
}

function unlist(c: Canvas) {
  delete c.publishedAt
  delete c.description
  delete c.category
}

/** Reinviting a member preserves their role. Use setMemberRole to change it. */
export async function addMember(
  canvasId: string,
  userId: string,
  addedBy: string,
  role: CanvasRole = 'edit',
): Promise<Canvas | undefined> {
  const c = store.getCanvas(canvasId)
  if (!c || c.ownerId === userId || c.memberIds?.includes(userId)) return c
  requireBoundary('addMember')
  await accessWrite(persist.saveMember(canvasId, userId, addedBy, Date.now(), role))
  if (store.canvasIfLoaded(canvasId) !== c) return undefined
  if (!c.memberIds?.includes(userId)) {
    ;(c.memberIds ??= []).push(userId)
    if (role !== 'edit') c.memberRoles = { ...c.memberRoles, [userId]: role }
  }
  accessListener(canvasId, false)
  return c
}

export async function setMemberRole(canvasId: string, userId: string, role: CanvasRole): Promise<boolean> {
  const c = store.getCanvas(canvasId)
  if (!c?.memberIds?.includes(userId)) return false
  requireBoundary('setMemberRole')
  await accessWrite(persist.saveMemberRole(canvasId, userId, role))
  if (store.canvasIfLoaded(canvasId) !== c) return false
  const { [userId]: _was, ...others } = c.memberRoles ?? {}
  const next = role === 'edit' ? others : { ...others, [userId]: role }
  if (Object.keys(next).length) c.memberRoles = next
  else delete c.memberRoles
  revokeActorAccess(canvasId) // canvas-actors: their actor socket reconnects with the new role
  accessListener(canvasId, false)
  return true
}

export async function removeMember(canvasId: string, userId: string): Promise<boolean> {
  const c = store.getCanvas(canvasId)
  if (!c?.memberIds?.includes(userId)) return false
  requireBoundary('removeMember')
  await accessWrite(persist.deleteMember(canvasId, userId))
  return store.canvasIfLoaded(canvasId) === c && memberRemoved(canvasId, userId)
}

/** Apply a membership removal already committed in the database. */
export function memberRemoved(canvasId: string, userId: string): boolean {
  const c = store.canvasIfLoaded(canvasId)
  if (!c?.memberIds?.includes(userId)) return false
  requireBoundary('memberRemoved')
  c.memberIds.splice(c.memberIds.indexOf(userId), 1)
  if (c.memberRoles?.[userId]) {
    const { [userId]: _gone, ...others } = c.memberRoles
    if (Object.keys(others).length) c.memberRoles = others
    else delete c.memberRoles
  }
  revokeActorAccess(canvasId) // canvas-actors: the removed member's actor socket closes
  accessListener(canvasId, false)
  return true
}
