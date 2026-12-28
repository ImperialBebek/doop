import { reportError } from '../../ops/errorReports.ts'
import express from 'express'
import { inArray } from 'drizzle-orm'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/auth-schema.ts'
import { countFolderCanvases } from '../../canvas/canvasRows.ts'
import * as folders from '../folders.ts'
import { canManageFolder, folderAccess, folderRoleFor } from '../access.ts'
import { checkpoint } from '../../db/writes/journal.ts'
import { hasRole, isWorkspaceMember, requireWorkspace } from '../workspaces.ts'
import { avatarUrl } from '../../../shared/avatar.ts'
import {
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_NAME,
  MAX_GROUP_NAME,
  folderRoleAllows,
  isFolderAccess,
  isFolderRole,
  isPrincipalType,
  type FolderDetail,
  type FolderGrant,
  type FolderSummary,
  type UserGroup,
} from '../../../shared/folders.ts'

/**
 * Folders and user groups of a workspace, under /api/workspaces/:id
 * (shared/folders.ts; the gate is server/workspaces/access.ts). Any member sees the
 * folders they may open and the workspace's groups, and adds folders where they
 * may add canvases. Who a top-level folder is shared with, and the groups
 * themselves, are the workspace owner's and admins'.
 */

export const folderRouter = express.Router()

/** A write that takes access away is saved before it answers (server/workspaces/folders.ts):
 *  one the database refused changed nothing, and the admin is told so. */
function writeFailed(res: express.Response, err: unknown, error: string) {
  reportError(err, { where: 'folders.write', req: res.req })
  return res.status(500).json({ error })
}

function cleanName(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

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

async function detailOf(folder: folders.FolderRecord, viewerId: string): Promise<FolderDetail | null> {
  const [theirs, counts] = await Promise.all([folderAccess(viewerId), countFolderCanvases([folder.id])])
  const summary = summaryOf(folder, theirs, counts.get(folder.id) ?? 0)
  if (!summary) return null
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

/** The folder, when it is in this workspace and the caller may see it; else a 404. */
async function requireFolder(req: express.Request, res: express.Response, workspaceId: string, folderId: string) {
  const role = await folderRoleFor(req.user!.id, folderId)
  const folder = role ? await folders.getFolder(folderId) : undefined
  if (folder?.workspaceId !== workspaceId) {
    res.status(404).json({ error: 'folder not found' })
    return null
  }
  return folder
}

async function requireGroup(res: express.Response, workspaceId: string, groupId: string) {
  const group = await folders.getGroup(groupId)
  if (!group || group.workspaceId !== workspaceId) {
    res.status(404).json({ error: 'group not found' })
    return null
  }
  return group
}

/* ---- folders ---- */

folderRouter.get('/:id/folders', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  const inWorkspace = await folders.foldersIn([ws.id])
  const [theirs, counts] = await Promise.all([
    folderAccess(req.user!.id),
    countFolderCanvases(inWorkspace.map((f) => f.id)),
  ])
  const list = inWorkspace.flatMap((f) => summaryOf(f, theirs, counts.get(f.id) ?? 0) ?? [])
  res.json({ folders: list })
})

folderRouter.post('/:id/folders', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  const name = cleanName(req.body?.name, MAX_FOLDER_NAME)
  if (!name) return res.status(400).json({ error: 'name required' })
  const parentId: unknown = req.body?.parentId ?? null
  if (parentId !== null && typeof parentId !== 'string')
    return res.status(400).json({ error: 'parentId must be a folder id or null' })
  if (parentId) {
    const parent = await folders.getFolder(parentId)
    const role = parent?.workspaceId === ws.id ? await folderRoleFor(req.user!.id, parent.id) : null
    if (!parent || !role) return res.status(404).json({ error: 'folder not found' })
    if (!folderRoleAllows(role, 'edit')) return res.status(403).json({ error: 'you cannot add folders there' })
  }
  const folder = await folders.createFolder(ws.id, name, parentId, req.user!.id)
  if (folder === 'too_deep')
    return res.status(400).json({ error: `folders go ${MAX_FOLDER_DEPTH} levels deep at most` })
  /* the new folder is stored before the viewer's access to it is read */
  await checkpoint()
  res.json(summaryOf(folder, await folderAccess(req.user!.id), 0))
})

folderRouter.get('/:id/folders/:folderId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  const folder = await requireFolder(req, res, ws.id, req.params.folderId)
  if (!folder) return
  res.json(await detailOf(folder, req.user!.id))
})

folderRouter.patch('/:id/folders/:folderId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  const folder = await requireFolder(req, res, ws.id, req.params.folderId)
  if (!folder) return
  const name = req.body?.name === undefined ? undefined : cleanName(req.body.name, MAX_FOLDER_NAME)
  const access: unknown = req.body?.access
  if (name === '') return res.status(400).json({ error: 'name required' })
  if (access !== undefined && !isFolderAccess(access))
    return res.status(400).json({ error: 'access must be none, view, comment or edit' })
  if (name === undefined && access === undefined) return res.status(400).json({ error: 'nothing to change' })
  if (!(await canManageFolder(req.user!.id, folder.id)))
    return res.status(403).json({ error: 'only workspace admins can change this folder' })
  let changed: folders.FolderRecord | undefined = folder
  if (access !== undefined) {
    if (folder.parentId) return res.status(400).json({ error: 'a subfolder is shared like the folder it is in' })
    if (!hasRole(ws.id, req.user!.id, 'admin'))
      return res.status(403).json({ error: 'only workspace admins can change who sees a folder' })
    if (access !== folder.access) {
      try {
        changed = await folders.setFolderAccess(folder, access, name)
      } catch (err) {
        return writeFailed(res, err, 'could not change who sees this folder')
      }
    }
  }
  if (changed && name !== undefined && name !== changed.name) changed = await folders.renameFolder(changed, name)
  if (!changed) return res.status(404).json({ error: 'folder not found' })
  res.json(await detailOf(changed, req.user!.id))
})

folderRouter.delete('/:id/folders/:folderId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  const folder = await requireFolder(req, res, ws.id, req.params.folderId)
  if (!folder) return
  if (!(await canManageFolder(req.user!.id, folder.id)))
    return res.status(403).json({ error: 'only workspace admins can delete this folder' })
  /* emptied first, so nothing in it is ever shown to more people by accident */
  if ((await countFolderCanvases([folder.id])).get(folder.id) || (await folders.hasSubfolders(folder.id)))
    return res.status(409).json({ error: 'folder_not_empty', message: 'move or delete what is in it first' })
  /* and again as it is deleted: something filed in it meanwhile keeps it */
  if (!(await folders.deleteFolder(folder)))
    return res.status(409).json({ error: 'folder_not_empty', message: 'move or delete what is in it first' })
  res.json({ ok: true })
})

/* Share a top-level folder with a person or a group, change their role, or
   (role null) stop sharing it with them. */
folderRouter.put('/:id/folders/:folderId/grants', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const folder = await requireFolder(req, res, ws.id, req.params.folderId)
  if (!folder) return
  if (folder.parentId) return res.status(400).json({ error: 'a subfolder is shared like the folder it is in' })
  const { principalType, principalId } = req.body ?? {}
  const role: unknown = req.body?.role ?? null
  if (!isPrincipalType(principalType) || typeof principalId !== 'string')
    return res.status(400).json({ error: 'principalType (user or group) and principalId are required' })
  if (role !== null && !isFolderRole(role))
    return res.status(400).json({ error: 'role must be view, comment, edit, approve or null' })
  const known =
    principalType === 'user'
      ? isWorkspaceMember(ws.id, principalId)
      : (await folders.getGroup(principalId))?.workspaceId === ws.id
  if (!known)
    return res.status(404).json({ error: `no ${principalType === 'user' ? 'member' : 'group'} with that id here` })
  try {
    await folders.setGrant(folder, { principalType, principalId }, role, req.user!.id)
  } catch (err) {
    return writeFailed(res, err, 'could not change who this folder is shared with')
  }
  res.json(await detailOf(folder, req.user!.id))
})

/* ---- groups ---- */

folderRouter.get('/:id/groups', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  res.json({ groups: (await folders.groupsIn(ws.id)).map(groupOf) })
})

folderRouter.post('/:id/groups', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const name = cleanName(req.body?.name, MAX_GROUP_NAME)
  if (!name) return res.status(400).json({ error: 'name required' })
  const group = await folders.createGroup(ws.id, name, req.user!.id)
  if (group === 'name_taken') return res.status(409).json({ error: 'a group with that name exists' })
  res.json(groupOf(group))
})

folderRouter.patch('/:id/groups/:groupId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const group = await requireGroup(res, ws.id, req.params.groupId)
  if (!group) return
  const name = cleanName(req.body?.name, MAX_GROUP_NAME)
  if (!name) return res.status(400).json({ error: 'name required' })
  const renamed = await folders.renameGroup(group, name)
  if (renamed === 'name_taken') return res.status(409).json({ error: 'a group with that name exists' })
  if (!renamed) return res.status(404).json({ error: 'group not found' })
  res.json(groupOf(renamed))
})

folderRouter.delete('/:id/groups/:groupId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const group = await requireGroup(res, ws.id, req.params.groupId)
  if (!group) return
  try {
    await folders.deleteGroup(group)
  } catch (err) {
    return writeFailed(res, err, 'could not delete the group')
  }
  res.json({ ok: true })
})

folderRouter.put('/:id/groups/:groupId/members/:userId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const group = await requireGroup(res, ws.id, req.params.groupId)
  if (!group) return
  if (!isWorkspaceMember(ws.id, req.params.userId))
    return res.status(404).json({ error: 'not a member of this workspace' })
  const joined = await folders.addGroupMember(group, req.params.userId, req.user!.id)
  if (!joined) return res.status(404).json({ error: 'group not found' })
  res.json(groupOf(joined))
})

folderRouter.delete('/:id/groups/:groupId/members/:userId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const group = await requireGroup(res, ws.id, req.params.groupId)
  if (!group) return
  try {
    const left = await folders.removeGroupMember(group, req.params.userId)
    if (!left) return res.status(404).json({ error: 'not in this group' })
    res.json(groupOf(left))
  } catch (err) {
    return writeFailed(res, err, 'could not take them out of the group')
  }
})
