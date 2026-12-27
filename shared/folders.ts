/* Folders and user groups inside a workspace: which canvases each member sees,
   edits and approves. Shared by the server's access gate and the dashboard.
   Spec: .context/specs/folders-and-groups.md */

import type { CanvasRole } from './canvasRole.ts'

/** What a folder grants one person or group, least to most. `approve` edits like
 *  `edit` and may also mark frames approved where the workspace keeps approval to
 *  approvers. */
const FOLDER_ROLES = ['view', 'comment', 'edit', 'approve'] as const
export type FolderRole = (typeof FOLDER_ROLES)[number]

export function isFolderRole(value: unknown): value is FolderRole {
  return typeof value === 'string' && (FOLDER_ROLES as readonly string[]).includes(value)
}

/** What a top-level folder gives the workspace's other members: `none` keeps the
 *  folder and everything in it to the people and groups it is shared with, and
 *  hides it from everyone else. A subfolder follows its top-level folder. */
const FOLDER_ACCESS_LEVELS = ['none', 'view', 'comment', 'edit'] as const
export type FolderAccess = (typeof FOLDER_ACCESS_LEVELS)[number]

export function isFolderAccess(value: unknown): value is FolderAccess {
  return typeof value === 'string' && (FOLDER_ACCESS_LEVELS as readonly string[]).includes(value)
}

/** How deep folders nest under a top-level folder, the top one counted. */
export const MAX_FOLDER_DEPTH = 10

/** The top-level folder a folder sits under (itself when it is one). Undefined for a folder that
 *  is gone or a chain that does not end, so access fails closed. */
export function topFolder<Folder extends { parentId: string | null }>(
  folders: ReadonlyMap<string, Folder>,
  id: string,
): Folder | undefined {
  let folder = folders.get(id)
  for (let depth = 0; folder && depth < MAX_FOLDER_DEPTH; depth++) {
    if (!folder.parentId) return folder
    folder = folders.get(folder.parentId)
  }
  return undefined
}

export const MAX_FOLDER_NAME = 80

const RANK: Record<FolderRole, number> = { view: 0, comment: 1, edit: 2, approve: 3 }

/** The more permissive of two roles; access only adds up. */
export function higherFolderRole(a: FolderRole | null, b: FolderRole | null): FolderRole | null {
  if (!a) return b
  if (!b) return a
  return RANK[a] >= RANK[b] ? a : b
}

/** Does `role` include everything `need` allows? */
export function folderRoleAllows(role: FolderRole | null | undefined, need: FolderRole): boolean {
  return !!role && RANK[role] >= RANK[need]
}

/** The role a folder's access level gives the workspace's other members. */
export function accessRole(access: FolderAccess): FolderRole | null {
  return access === 'none' ? null : access
}

/** What a folder role lets someone do on a canvas inside it. */
export function canvasRoleOf(role: FolderRole): CanvasRole {
  return role === 'approve' ? 'edit' : role
}

/** Who a folder is shared with: one person, or one of the workspace's groups. */
export type PrincipalType = 'user' | 'group'

export function isPrincipalType(value: unknown): value is PrincipalType {
  return value === 'user' || value === 'group'
}

export interface FolderGrant {
  principalType: PrincipalType
  principalId: string
  role: FolderRole
  /** the person's or the group's name, for the share list */
  name: string
  email?: string
  /** a person's profile photo */
  image?: string
  /** a group's size */
  memberCount?: number
}

export interface FolderSummary {
  id: string
  workspaceId: string
  /** the folder it sits in; unset for a top-level folder */
  parentId?: string
  name: string
  /** what the workspace's other members get; a subfolder carries its top-level folder's */
  access: FolderAccess
  /** what the viewer may do in it */
  role: FolderRole
  /** may the viewer rename or delete it (and, on a top-level folder, change who it is shared with) */
  manage: boolean
  /** canvases directly inside it */
  canvasCount: number
  createdAt: number
  updatedAt: number
}

export interface FolderDetail extends FolderSummary {
  /** who it is shared with; a subfolder lists its top-level folder's */
  grants: FolderGrant[]
}

/** A named set of a workspace's members that folders are shared with. */
export interface UserGroup {
  id: string
  workspaceId: string
  name: string
  memberIds: string[]
  createdAt: number
  updatedAt: number
}

export const MAX_GROUP_NAME = 80

/** Who may mark frames approved in a workspace: anyone who can edit the canvas, or
 *  approvers only (folder `approve` grants, and the workspace's owner and admins). */
const APPROVAL_POLICIES = ['editors', 'approvers'] as const
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number]

export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return typeof value === 'string' && (APPROVAL_POLICIES as readonly string[]).includes(value)
}

/** Whether a workspace's members may keep canvases in their personal space. `off`
 *  files every canvas they make in the workspace. */
const PERSONAL_CANVAS_POLICIES = ['allowed', 'off'] as const
export type PersonalCanvasPolicy = (typeof PERSONAL_CANVAS_POLICIES)[number]

export function isPersonalCanvasPolicy(value: unknown): value is PersonalCanvasPolicy {
  return typeof value === 'string' && (PERSONAL_CANVAS_POLICIES as readonly string[]).includes(value)
}
