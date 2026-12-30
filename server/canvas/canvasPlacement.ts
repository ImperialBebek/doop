import type { Canvas } from '../../shared/types.ts'
import { canManageCanvas, hasDurableCanvasAccess, mayFileIn } from '../workspaces/access.ts'
import { sharingClosed } from '../realtime/access.ts'
import { setWorkspace } from './canvasSharing.ts'
import { holdWorkspace } from './heldWorkspaces.ts'
import { holdFonts } from './heldFonts.ts'
import * as workspaces from '../workspaces/workspaces.ts'
import { isWorkspaceMember } from '../workspaces/workspaceMembers.ts'
import { workspaceActive } from '../workspaces/workspaceBilling.ts'

type Place = { workspaceId?: string; folderId?: string }
/** Why a canvas cannot go somewhere, and the status to say it with. */
export type PlaceRefusal = { status: number; error: string; message?: string; workspaceId?: string }

async function workspaceRefusal(userId: string, workspaceId: string): Promise<PlaceRefusal | undefined> {
  const ws = await workspaces.getWorkspace(workspaceId)
  if (!ws || !(await isWorkspaceMember(ws.id, userId))) return { status: 404, error: 'workspace not found' }
  if (!(await workspaceActive(ws.id)))
    return {
      status: 402,
      error: 'workspace_plan_required',
      workspaceId,
      message: `"${ws.name}" needs a Team plan before it can grow`,
    }
}

export async function newCanvasHome(userId: string, workspaceId?: string): Promise<Place | PlaceRefusal> {
  const home = workspaceId ? { workspaceId } : await workspaces.personalCanvasHome(userId)
  if (home === 'ambiguous')
    return {
      status: 400,
      error: 'personal_canvases_off',
      message: 'your workspaces keep every canvas: say which workspace this one goes in',
    }
  return home ? ((await workspaceRefusal(userId, home.workspaceId)) ?? home) : {}
}

/** Keep a copy beside its source whenever the copier may add there. */
export async function copyHome(userId: string, source: Canvas): Promise<Place | PlaceRefusal> {
  if (!(await hasDurableCanvasAccess(userId, source))) return { status: 403, error: 'access denied' }
  const { workspaceId, folderId } = source
  if (workspaceId && (await workspaceActive(workspaceId)) && (await mayFileIn(userId, workspaceId, folderId)))
    return { workspaceId, folderId }
  /* A canvas invitation does not grant permission to copy a restricted folder's
     contents to the workspace root. Only a private copy is safe here. */
  if (folderId) {
    if ((await workspaces.personalCanvasHome(userId)) !== null)
      return {
        status: 403,
        error: 'folder_copy_refused',
        message: 'this canvas is in a folder you cannot add to, and your workspace keeps every canvas',
      }
    return {}
  }
  return newCanvasHome(userId)
}

/** Both callers gate on edit access first. Only the owner may bring a canvas
 * into another workspace. An admin can return it to its owner's personal space. */
export async function moveCanvasWorkspace(
  userId: string,
  canvas: Canvas,
  target: string | null,
): Promise<PlaceRefusal | { sharingClosed: boolean }> {
  if (!(await canManageCanvas(userId, canvas)))
    return { status: 403, error: 'only the canvas owner or a workspace admin can move it' }
  if (target === (canvas.workspaceId ?? null)) return { sharingClosed: false }
  if (target === null) {
    if (canvas.workspaceId && (await workspaces.getWorkspace(canvas.workspaceId))?.personalCanvases === 'off')
      return {
        status: 403,
        error: 'personal_canvases_off',
        message: 'this workspace keeps every canvas: it cannot move to a personal space',
      }
  } else {
    if (canvas.ownerId !== userId) return { status: 403, error: 'only the canvas owner can move it into a workspace' }
    const refusal = await workspaceRefusal(userId, target)
    if (refusal) return refusal
    await holdWorkspace(target)
  }
  /* work under way on the canvas goes by its new workspace and fonts as soon as it has moved */
  await holdFonts({ workspaceId: target ?? undefined, ownerId: canvas.ownerId })
  const closed =
    !(await workspaces.linkSharingAllowed(target ?? undefined)) &&
    (!!canvas.linkAccess || canvas.publishedAt !== undefined)
  if (!(await setWorkspace(canvas.id, target ?? undefined, closed))) return { status: 404, error: 'canvas not found' }
  if (closed) void sharingClosed(canvas.id)
  return { sharingClosed: closed }
}
