import express from 'express'
import { inArray } from 'drizzle-orm'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/authSchema.ts'
import { countFolderCanvases } from '../../canvas/canvasRows.ts'
import * as folders from '../folders.ts'
import { canManageFolder, folderAccess, folderRoleFor } from '../access.ts'
import { checkpoint } from '../../db/writes/journal.ts'
import { provided, Refusal, refuse, routesOn, type Gate, type SessionUser } from '../../http/apiRoute.ts'
import { workspace, type WorkspaceRecord } from '../workspaces.ts'
import { isWorkspaceMember, roleAtLeast } from '../workspaceMembers.ts'
import { avatarUrl } from '../../../shared/avatar.ts'
import {
  MAX_FOLDER_DEPTH,
  folderRoleAllows,
  type FolderDetail,
  type FolderGrant,
  type FolderSummary,
  type UserGroup,
} from '../../../shared/folders.ts'
import type { WorkspaceRole } from '../../../shared/types.ts'

/**
 * Folders and user groups of a workspace, under /api/workspaces/:id
 * (shared/folders.ts; the gate is server/workspaces/access.ts). Any member sees the
 * folders they may open and the workspace's groups, and adds folders where they
 * may add canvases. Who a top-level folder is shared with, and the groups
 * themselves, are the workspace owner's and admins'.
 */

export const folderRouter = express.Router()
const on = routesOn(folderRouter, '/api/workspaces')
const folderNotFound = refuse(404, 'folder not found')
const groupNotFound = refuse(404, 'group not found')

/** What a viewer is told of a folder, from their folder access (`folderAccess`, read once for a
 *  whole list) and the canvases in it (`countFolderCanvases`, idem); null for one they may not see. */
function summaryOf(
  folder: folders.FolderRecord,
  theirs: Awaited<ReturnType<typeof folderAccess>>,
  canvasCount: number,
): FolderSummary | null {
  const role = theirs.role(folder.id)
  if (!role) return null
  return {
    id: folder.id,
    workspaceId: folder.workspaceId,
    ...(folder.parentId ? { parentId: folder.parentId } : {}),
    name: folder.name,
    access: theirs.root(folder.id)?.access ?? 'none',
    role,
    manage: theirs.manages(folder.id),
    canvasCount,
    createdAt: folder.createdAt,
    updatedAt: folder.updatedAt,
  }
}

async function detailOf(folder: folders.FolderRecord, viewerId: string): Promise<FolderDetail | Refusal> {
  const [theirs, counts] = await Promise.all([folderAccess(viewerId), countFolderCanvases([folder.id])])
  const summary = summaryOf(folder, theirs, counts.get(folder.id) ?? 0)
  if (!summary) return folderNotFound
  const root = theirs.root(folder.id)
  const list = root ? await folders.grantsOn(root.id) : []
  const groups = await folders.getGroups(list.filter((g) => g.principalType === 'group').map((g) => g.principalId))
  const userIds = list.filter((g) => g.principalType === 'user').map((g) => g.principalId)
  const rows = userIds.length
    ? await db
        .select({
          id: authSchema.user.id,
          name: authSchema.user.name,
          email: authSchema.user.email,
          image: authSchema.user.image,
        })
        .from(authSchema.user)
        .where(inArray(authSchema.user.id, userIds))
    : []
  const people = new Map(rows.map((r) => [r.id, r]))
  const grants = list.flatMap((g): FolderGrant[] => {
    if (g.principalType === 'group') {
      const group = groups.get(g.principalId)
      if (!group) return []
      return [{ ...g, name: group.name, memberCount: group.memberIds.length }]
    }
    const person = people.get(g.principalId)
    return [
      {
        ...g,
        name: person?.name ?? 'Unknown',
        ...(person ? { email: person.email } : {}),
        ...(avatarUrl(person?.image) ? { image: avatarUrl(person?.image) } : {}),
      },
    ]
  })
  /* groups first, then people, each by name */
  grants.sort((a, b) => a.principalType.localeCompare(b.principalType) || a.name.localeCompare(b.name))
  return { ...summary, grants }
}

function groupOf(group: folders.GroupRecord): UserGroup {
  return {
    id: group.id,
    workspaceId: group.workspaceId,
    name: group.name,
    memberIds: group.memberIds,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  }
}

type FolderParams = { id: string; folderId: string }

/** The folder in the path and its workspace, for members who may see it. */
const folderIn = (atLeast?: WorkspaceRole) => ({
  admit: async (req: express.Request<FolderParams>) => {
    const found = await workspace(atLeast).admit(req)
    if (found instanceof Refusal) return found
    const role = await folderRoleFor(found.user.id, req.params.folderId)
    const folder = role ? await folders.getFolder(req.params.folderId) : undefined
    return folder?.workspaceId === found.workspace.id ? { ...found, folder } : folderNotFound
  },
})

/** The group in the path and its workspace, for the workspace's owner and admins. */
const groupIn: Gate<
  { id: string; groupId: string },
  { workspace: WorkspaceRecord; user: SessionUser; group: folders.GroupRecord }
> = {
  admit: async (req) => {
    const found = await workspace('admin').admit(req)
    if (found instanceof Refusal) return found
    const group = await folders.getGroup(req.params.groupId)
    return group?.workspaceId === found.workspace.id ? { ...found, group } : groupNotFound
  },
}

/* ---- folders ---- */

on('GET /api/workspaces/:id/folders', workspace(), async ({ workspace: ws, user }) => {
  const inWorkspace = await folders.foldersIn([ws.id])
  const [theirs, counts] = await Promise.all([folderAccess(user.id), countFolderCanvases(inWorkspace.map((f) => f.id))])
  return { folders: inWorkspace.flatMap((f) => summaryOf(f, theirs, counts.get(f.id) ?? 0) ?? []) }
})

on('POST /api/workspaces/:id/folders', workspace(), async ({ workspace: ws, user, body: { name, parentId } }) => {
  if (parentId) {
    const parent = await folders.getFolder(parentId)
    const role = parent?.workspaceId === ws.id ? await folderRoleFor(user.id, parent.id) : null
    if (!parent || !role) return folderNotFound
    if (!folderRoleAllows(role, 'edit')) return refuse(403, 'you cannot add folders there')
  }
  const folder = await folders.createFolder(ws.id, name, parentId, user.id)
  if (folder === 'too_deep') return refuse(400, `folders go ${MAX_FOLDER_DEPTH} levels deep at most`)
  /* the new folder is stored before the viewer's access to it is read */
  await checkpoint()
  return summaryOf(folder, await folderAccess(user.id), 0) ?? folderNotFound
})

on('GET /api/workspaces/:id/folders/:folderId', folderIn(), ({ folder, user }) => detailOf(folder, user.id))

on(
  'PATCH /api/workspaces/:id/folders/:folderId',
  folderIn(),
  async ({ folder, user, role, body: { name, access } }) => {
    if (!(await canManageFolder(user.id, folder.id))) return refuse(403, 'only workspace admins can change this folder')
    let changed: folders.FolderRecord | undefined = folder
    if (access !== undefined) {
      if (folder.parentId) return refuse(400, 'a subfolder is shared like the folder it is in')
      if (!roleAtLeast(role, 'admin')) return refuse(403, 'only workspace admins can change who sees a folder')
      if (access !== folder.access) changed = await folders.setFolderAccess(folder, access, name)
    }
    if (changed && name !== undefined && name !== changed.name) changed = await folders.renameFolder(changed, name)
    return changed ? detailOf(changed, user.id) : folderNotFound
  },
)

const notEmpty = refuse(409, { error: 'folder_not_empty', message: 'move or delete what is in it first' })

on('DELETE /api/workspaces/:id/folders/:folderId', folderIn(), async ({ folder, user }) => {
  if (!(await canManageFolder(user.id, folder.id))) return refuse(403, 'only workspace admins can delete this folder')
  /* emptied first, so nothing in it is ever shown to more people by accident */
  if ((await countFolderCanvases([folder.id])).get(folder.id) || (await folders.hasSubfolders(folder.id)))
    return notEmpty
  /* and again as it is deleted: something filed in it meanwhile keeps it */
  return (await folders.deleteFolder(folder)) ? { ok: true } : notEmpty
})

const topLevelFolder = provided(
  folderIn('admin'),
  ({ folder }) => !!folder.parentId && refuse(400, 'a subfolder is shared like the folder it is in'),
)

/* Share a top-level folder with a person or a group, change their role, or
   (role null) stop sharing it with them. */
on(
  'PUT /api/workspaces/:id/folders/:folderId/grants',
  topLevelFolder,
  async ({ workspace: ws, folder, user, body: { role, ...principal } }) => {
    const { principalType, principalId } = principal
    const known =
      principalType === 'user'
        ? await isWorkspaceMember(ws.id, principalId)
        : (await folders.getGroup(principalId))?.workspaceId === ws.id
    if (!known) return refuse(404, `no ${principalType === 'user' ? 'member' : 'group'} with that id here`)
    await folders.setGrant(folder, principal, role, user.id)
    return detailOf(folder, user.id)
  },
)

/* ---- groups ---- */

const nameTaken = refuse(409, 'a group with that name exists')

on('GET /api/workspaces/:id/groups', workspace(), async ({ workspace: ws }) => ({
  groups: (await folders.groupsIn(ws.id)).map(groupOf),
}))

on('POST /api/workspaces/:id/groups', workspace('admin'), async ({ workspace: ws, user, body: { name } }) => {
  const group = await folders.createGroup(ws.id, name, user.id)
  return group === 'name_taken' ? nameTaken : groupOf(group)
})

on('PATCH /api/workspaces/:id/groups/:groupId', groupIn, async ({ group, body: { name } }) => {
  const renamed = await folders.renameGroup(group, name)
  if (renamed === 'name_taken') return nameTaken
  return renamed ? groupOf(renamed) : groupNotFound
})

on('DELETE /api/workspaces/:id/groups/:groupId', groupIn, async ({ group }) => {
  await folders.deleteGroup(group)
  return { ok: true }
})

on(
  'PUT /api/workspaces/:id/groups/:groupId/members/:userId',
  groupIn,
  async ({ workspace: ws, group, user, params }) => {
    if (!(await isWorkspaceMember(ws.id, params.userId))) return refuse(404, 'not a member of this workspace')
    const joined = await folders.addGroupMember(group, params.userId, user.id)
    return joined ? groupOf(joined) : groupNotFound
  },
)

on('DELETE /api/workspaces/:id/groups/:groupId/members/:userId', groupIn, async ({ group, params }) => {
  const left = await folders.removeGroupMember(group, params.userId)
  return left ? groupOf(left) : refuse(404, 'not in this group')
})
