import { z } from 'zod'
import {
  FOLDER_ACCESS_LEVELS,
  FOLDER_ROLES,
  MAX_FOLDER_NAME,
  MAX_GROUP_NAME,
  type FolderDetail,
  type FolderSummary,
  type UserGroup,
} from '../folders.ts'
import { nameUpTo } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* A workspace's folders, which decide who sees the canvases in them, and its groups: named sets of
   members a folder is shared with (shared/folders.ts). */

const PRINCIPAL_RULE = 'principalType (user or group) and principalId are required'

/** Someone a top-level folder is shared with, and what they may do in it: nothing any more with
 *  no role. */
const grant = z.object({
  principalType: z.enum(['user', 'group'], PRINCIPAL_RULE),
  principalId: z.string(PRINCIPAL_RULE),
  role: z.enum(FOLDER_ROLES, 'role must be view, comment, edit, approve or null').nullable().default(null),
})

const folder = json<FolderDetail>()
const group = json<UserGroup>()
const done = json<{ ok: true }>()
const groupName = z.object({ name: nameUpTo(MAX_GROUP_NAME) })

export const folderRoutes = {
  'GET /api/workspaces/:id/folders': { answer: json<{ folders: FolderSummary[] }>() },
  'POST /api/workspaces/:id/folders': {
    body: z.object({
      name: nameUpTo(MAX_FOLDER_NAME),
      parentId: z.string('parentId must be a folder id or null').nullable().default(null),
    }),
    answer: json<FolderSummary>(),
  },
  'GET /api/workspaces/:id/folders/:folderId': { answer: folder },
  'PATCH /api/workspaces/:id/folders/:folderId': {
    body: z
      .object({
        name: nameUpTo(MAX_FOLDER_NAME),
        access: z.enum(FOLDER_ACCESS_LEVELS, 'access must be none, view, comment or edit'),
      })
      .partial()
      .refine((change) => Object.keys(change).length > 0, 'nothing to change'),
    answer: folder,
    failure: 'could not change who sees this folder',
  },
  /** only an empty one: a 409 `folder_not_empty` otherwise */
  'DELETE /api/workspaces/:id/folders/:folderId': { answer: done },
  'PUT /api/workspaces/:id/folders/:folderId/grants': {
    body: grant,
    answer: folder,
    failure: 'could not change who this folder is shared with',
  },

  'GET /api/workspaces/:id/groups': { answer: json<{ groups: UserGroup[] }>() },
  'POST /api/workspaces/:id/groups': { body: groupName, answer: group },
  'PATCH /api/workspaces/:id/groups/:groupId': { body: groupName, answer: group },
  'DELETE /api/workspaces/:id/groups/:groupId': { answer: done, failure: 'could not delete the group' },
  'PUT /api/workspaces/:id/groups/:groupId/members/:userId': { answer: group },
  'DELETE /api/workspaces/:id/groups/:groupId/members/:userId': {
    answer: group,
    failure: 'could not take them out of the group',
  },
} satisfies RouteTable
