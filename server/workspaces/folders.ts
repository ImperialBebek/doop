import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db, type Db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { accessWrite } from './accessReads.ts'
import { mustSave } from '../db/writes/notSaved.ts'
import {
  MAX_FOLDER_DEPTH,
  isFolderAccess,
  isFolderRole,
  isPrincipalType,
  type FolderAccess,
  type FolderRole,
  type PrincipalType,
} from '../../shared/folders.ts'

/**
 * Folders and user groups of a workspace (shared/folders.ts), read from and written to Postgres:
 * nothing of them is kept in memory. Who they let open which canvas is read by
 * server/workspaces/accessReads.ts and decided by server/workspaces/access.ts; this module knows nothing of workspace
 * roles.
 *
 * Access is set on top-level folders only: `access` for the workspace's other members, and grants
 * to people and groups. A subfolder is for sorting and follows its top-level folder.
 *
 * Every change is stored before it answers and before anyone hears of it (`accessChanged`), and
 * one Postgres refuses changes nothing: a change of who sees what (a folder made or deleted, its
 * access, a grant, a group made or gone, a member in or out of one) fails with AccessNotSaved
 * (`accessWrite`), a rename with NotSaved (`mustSave`). What two changes at once could break (a
 * group's name taken twice, a folder filled as it is deleted) is decided inside the write's
 * transaction, and the function says so.
 */

export interface FolderRecord {
  id: string
  workspaceId: string
  parentId: string | null
  name: string
  /** meaningful on a top-level folder; a subfolder keeps 'edit' and follows its top folder */
  access: FolderAccess
  createdBy: string
  createdAt: number
  updatedAt: number
}

export interface GroupRecord {
  id: string
  workspaceId: string
  name: string
  createdBy: string
  createdAt: number
  updatedAt: number
  /** in the order they were added */
  memberIds: string[]
}

export interface Grant {
  principalType: PrincipalType
  principalId: string
  role: FolderRole
}

/* Who hears that access inside a workspace changed (server/realtime/access.ts): its open
   rooms get each connection's new role, and its members' dashboards refetch. */
let accessListener: (workspaceId: string) => void = () => {}

export function onAccessChanged(listener: (workspaceId: string) => void) {
  accessListener = listener
}

/** Tell the rooms and dashboards of a workspace: at once, since the change is stored already and
 *  stays whatever the rest of the operation does. */
export function accessChanged(workspaceId: string) {
  accessListener(workspaceId)
}

/* ---- reads ---- */

type FolderRow = typeof t.folders.$inferSelect

const folderOf = (row: FolderRow): FolderRecord => ({
  ...row,
  access: isFolderAccess(row.access) ? row.access : 'edit',
})

const byName = (a: { name: string; createdAt: number }, b: { name: string; createdAt: number }) =>
  a.name.localeCompare(b.name) || a.createdAt - b.createdAt

export async function getFolder(id: string): Promise<FolderRecord | undefined> {
  const [row] = await db.select().from(t.folders).where(eq(t.folders.id, id))
  return row && folderOf(row)
}

/** The folders of these workspaces, by name; one query. */
export async function foldersIn(workspaceIds: readonly string[]): Promise<FolderRecord[]> {
  if (!workspaceIds.length) return []
  const rows = await db
    .select()
    .from(t.folders)
    .where(inArray(t.folders.workspaceId, [...workspaceIds]))
  return rows.map(folderOf).sort(byName)
}

/** The names of these folders; one that is gone has none. One query. */
export async function folderNames(ids: readonly string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map()
  const rows = await db
    .select({ id: t.folders.id, name: t.folders.name })
    .from(t.folders)
    .where(inArray(t.folders.id, [...new Set(ids)]))
  return new Map(rows.map((row) => [row.id, row.name]))
}

export async function hasSubfolders(id: string): Promise<boolean> {
  const rows = await db.select({ id: t.folders.id }).from(t.folders).where(eq(t.folders.parentId, id)).limit(1)
  return rows.length > 0
}

/** The grants of a top-level folder, oldest first. */
export async function grantsOn(folderId: string): Promise<Grant[]> {
  const rows = await db
    .select({
      principalType: t.folderGrants.principalType,
      principalId: t.folderGrants.principalId,
      role: t.folderGrants.role,
    })
    .from(t.folderGrants)
    .where(eq(t.folderGrants.folderId, folderId))
    .orderBy(asc(t.folderGrants.addedAt))
  return rows.flatMap(({ principalType, principalId, role }) =>
    isPrincipalType(principalType) && isFolderRole(role) ? [{ principalType, principalId, role }] : [],
  )
}

/** Groups with their members; one query. A change answers with what this reads in its transaction,
 *  so what someone else changed since the request began is in the answer too. */
async function readGroups(where: SQL, tx: Pick<Db, 'select'> = db): Promise<GroupRecord[]> {
  const rows = await tx
    .select({ group: t.userGroups, memberId: t.userGroupMembers.userId })
    .from(t.userGroups)
    .leftJoin(t.userGroupMembers, eq(t.userGroupMembers.groupId, t.userGroups.id))
    .where(where)
    .orderBy(asc(t.userGroupMembers.addedAt))
  const groups = new Map<string, GroupRecord>()
  for (const { group: row, memberId } of rows) {
    const group = groups.get(row.id) ?? { ...row, memberIds: [] }
    if (memberId) group.memberIds.push(memberId)
    groups.set(row.id, group)
  }
  return [...groups.values()]
}

export async function getGroup(id: string, tx?: Pick<Db, 'select'>): Promise<GroupRecord | undefined> {
  return (await readGroups(eq(t.userGroups.id, id), tx))[0]
}

/** These groups by their id; one that is gone is left out. */
export async function getGroups(ids: readonly string[]): Promise<Map<string, GroupRecord>> {
  if (!ids.length) return new Map()
  return new Map((await readGroups(inArray(t.userGroups.id, [...ids]))).map((group) => [group.id, group]))
}

/** A workspace's groups, by name. */
export async function groupsIn(workspaceId: string): Promise<GroupRecord[]> {
  return (await readGroups(eq(t.userGroups.workspaceId, workspaceId))).sort(byName)
}

/* ---- folder writes ---- */

/** 'too_deep', and nothing made, in a folder as deep as folders go. */
export async function createFolder(
  workspaceId: string,
  name: string,
  parentId: string | null,
  by: string,
): Promise<FolderRecord | 'too_deep'> {
  const now = Date.now()
  const folder: FolderRecord = {
    id: nanoid(10),
    workspaceId,
    parentId,
    name,
    access: 'edit',
    createdBy: by,
    createdAt: now,
    updatedAt: now,
  }
  const made = await accessWrite(
    db.transaction(async (tx) => {
      /* its parent is held while it is made: one deleted meanwhile takes no subfolder (`deleteFolder`) */
      if (parentId) {
        const [parent] = await tx
          .select({ id: t.folders.id })
          .from(t.folders)
          .where(eq(t.folders.id, parentId))
          .for('share')
        if (!parent) throw new Error(`folder ${parentId} is gone`)
        if ((await depthOf(tx, parentId)) >= MAX_FOLDER_DEPTH) return false
      }
      await tx.insert(t.folders).values({ ...folder, access: storedAccess(folder.access) })
      return true
    }),
  )
  return made ? folder : 'too_deep'
}

/** How many levels down a folder is, 1 for a top-level one: one query up its parents. */
async function depthOf(tx: Pick<Db, 'execute'>, folderId: string): Promise<number> {
  const { rows } = await tx.execute<{ depth: number }>(sql`
    with recursive path as (
      select parent_id, 1 as depth from folders where id = ${folderId}
      union all
      select f.parent_id, path.depth + 1 from path
      join folders f on f.id = path.parent_id
      where path.depth < ${MAX_FOLDER_DEPTH}
    )
    select max(depth) as depth from path`)
  return rows[0]?.depth ?? 0
}

/** null stands for edit, the open default */
function storedAccess(access: FolderAccess): string | null {
  return access === 'edit' ? null : access
}

/** The folder as it is stored now; undefined when it was deleted meanwhile. */
export async function renameFolder(folder: FolderRecord, name: string): Promise<FolderRecord | undefined> {
  const [row] = await mustSave(
    'folders.write',
    db.update(t.folders).set({ name, updatedAt: Date.now() }).where(eq(t.folders.id, folder.id)).returning(),
  )
  return row && folderOf(row)
}

/** Who else in the workspace sees a top-level folder, and its name when that changes with it: one
 *  write, so a refused one leaves both. Answers as `renameFolder` does. */
export async function setFolderAccess(
  folder: FolderRecord,
  access: FolderAccess,
  name?: string,
): Promise<FolderRecord | undefined> {
  const [row] = await accessWrite(
    db
      .update(t.folders)
      .set({ access: storedAccess(access), name, updatedAt: Date.now() })
      .where(eq(t.folders.id, folder.id))
      .returning(),
  )
  if (!row) return undefined
  accessChanged(row.workspaceId)
  return folderOf(row)
}

/** Remove an empty folder with its grants. False, and nothing removed, when it holds a canvas or
 *  a subfolder: the folder's row is taken first, which a move into it and a subfolder made in it
 *  hold (`persist.writeCanvasAccess`, `createFolder`), so one that lands while this runs is either
 *  seen here or refused there. */
export async function deleteFolder(folder: FolderRecord): Promise<boolean> {
  const deleted = await accessWrite(
    db.transaction(async (tx) => {
      await tx.select({ id: t.folders.id }).from(t.folders).where(eq(t.folders.id, folder.id)).for('update')
      const [canvas] = await tx
        .select({ id: t.canvases.id })
        .from(t.canvases)
        .where(eq(t.canvases.folderId, folder.id))
        .limit(1)
      const [child] = await tx
        .select({ id: t.folders.id })
        .from(t.folders)
        .where(eq(t.folders.parentId, folder.id))
        .limit(1)
      if (canvas || child) return false
      await tx.delete(t.folderGrants).where(eq(t.folderGrants.folderId, folder.id))
      await tx.delete(t.folders).where(eq(t.folders.id, folder.id))
      return true
    }),
  )
  if (deleted) accessChanged(folder.workspaceId)
  return deleted
}

/** Share a top-level folder with a person or group at `role`, or (null) stop. */
export async function setGrant(
  folder: FolderRecord,
  principal: Omit<Grant, 'role'>,
  role: FolderRole | null,
  by: string,
): Promise<void> {
  await accessWrite(
    role
      ? db
          .insert(t.folderGrants)
          .values({ folderId: folder.id, ...principal, role, addedBy: by, addedAt: Date.now() })
          .onConflictDoUpdate({
            target: [t.folderGrants.folderId, t.folderGrants.principalType, t.folderGrants.principalId],
            set: { role },
          })
      : db
          .delete(t.folderGrants)
          .where(
            and(
              eq(t.folderGrants.folderId, folder.id),
              eq(t.folderGrants.principalType, principal.principalType),
              eq(t.folderGrants.principalId, principal.principalId),
            ),
          ),
  )
  accessChanged(folder.workspaceId)
}

/* ---- group writes ---- */

/** Has the workspace another group of this name, in whatever case? Its row is held until the
 *  transaction ends, so of two groups given one name at the same moment the second is told. */
async function groupNameTaken(tx: Pick<Db, 'select'>, workspaceId: string, name: string, groupId?: string) {
  await tx.select({ id: t.workspaces.id }).from(t.workspaces).where(eq(t.workspaces.id, workspaceId)).for('update')
  const groups = await tx
    .select({ id: t.userGroups.id, name: t.userGroups.name })
    .from(t.userGroups)
    .where(eq(t.userGroups.workspaceId, workspaceId))
  return groups.some((group) => group.id !== groupId && group.name.toLowerCase() === name.toLowerCase())
}

/** 'name_taken', and nothing made, when the workspace has a group of that name. */
export async function createGroup(workspaceId: string, name: string, by: string): Promise<GroupRecord | 'name_taken'> {
  const now = Date.now()
  const group = { id: nanoid(10), workspaceId, name, createdBy: by, createdAt: now, updatedAt: now }
  const made = await accessWrite(
    db.transaction(async (tx) => {
      if (await groupNameTaken(tx, workspaceId, name)) return false
      await tx.insert(t.userGroups).values(group)
      return true
    }),
  )
  return made ? { ...group, memberIds: [] } : 'name_taken'
}

/** The group under its new name; 'name_taken' when another has it, undefined when it was deleted
 *  meanwhile. */
export async function renameGroup(group: GroupRecord, name: string): Promise<GroupRecord | 'name_taken' | undefined> {
  return mustSave(
    'folders.write',
    db.transaction(async (tx) => {
      if (await groupNameTaken(tx, group.workspaceId, name, group.id)) return 'name_taken'
      await tx.update(t.userGroups).set({ name, updatedAt: Date.now() }).where(eq(t.userGroups.id, group.id))
      return getGroup(group.id, tx)
    }),
  )
}

/** A group goes, and with it every folder grant that named it. */
export async function deleteGroup(group: GroupRecord): Promise<void> {
  await accessWrite(
    db.transaction(async (tx) => {
      await tx
        .delete(t.folderGrants)
        .where(and(eq(t.folderGrants.principalType, 'group'), eq(t.folderGrants.principalId, group.id)))
      await tx.delete(t.userGroupMembers).where(eq(t.userGroupMembers.groupId, group.id))
      await tx.delete(t.userGroups).where(eq(t.userGroups.id, group.id))
    }),
  )
  accessChanged(group.workspaceId)
}

/** The group with this workspace member in it, whether or not they already were; undefined when it
 *  was deleted meanwhile. */
export async function addGroupMember(group: GroupRecord, userId: string, by: string): Promise<GroupRecord | undefined> {
  const { added, now } = await accessWrite(
    db.transaction(async (tx) => {
      const rows = await tx
        .insert(t.userGroupMembers)
        .values({ groupId: group.id, userId, addedBy: by, addedAt: Date.now() })
        .onConflictDoNothing()
        .returning()
      return { added: rows.length > 0, now: await getGroup(group.id, tx) }
    }),
  )
  if (added) accessChanged(group.workspaceId)
  return now
}

/** The group without this member; undefined when they were not in it, or it was deleted meanwhile. */
export async function removeGroupMember(group: GroupRecord, userId: string): Promise<GroupRecord | undefined> {
  const { removed, now } = await accessWrite(
    db.transaction(async (tx) => {
      const rows = await tx
        .delete(t.userGroupMembers)
        .where(and(eq(t.userGroupMembers.groupId, group.id), eq(t.userGroupMembers.userId, userId)))
        .returning()
      return { removed: rows.length > 0, now: await getGroup(group.id, tx) }
    }),
  )
  if (!removed) return undefined
  accessChanged(group.workspaceId)
  return now
}

/* ---- a member leaves, a workspace goes ---- */

const foldersOfWorkspace = (tx: Pick<Db, 'select'>, workspaceId: string) =>
  tx.select({ id: t.folders.id }).from(t.folders).where(eq(t.folders.workspaceId, workspaceId))

const groupsOfWorkspace = (tx: Pick<Db, 'select'>, workspaceId: string) =>
  tx.select({ id: t.userGroups.id }).from(t.userGroups).where(eq(t.userGroups.workspaceId, workspaceId))

/** Remove grants and membership together. A failed cleanup leaves the
 *  membership in place so removal can be retried without reviving old grants. */
export async function dropMember(workspaceId: string, userId: string): Promise<void> {
  await accessWrite(
    db.transaction(async (tx) => {
      await tx
        .delete(t.userGroupMembers)
        .where(
          and(
            inArray(t.userGroupMembers.groupId, groupsOfWorkspace(tx, workspaceId)),
            eq(t.userGroupMembers.userId, userId),
          ),
        )
      await tx
        .delete(t.folderGrants)
        .where(
          and(
            inArray(t.folderGrants.folderId, foldersOfWorkspace(tx, workspaceId)),
            eq(t.folderGrants.principalType, 'user'),
            eq(t.folderGrants.principalId, userId),
          ),
        )
      await tx
        .update(t.canvases)
        .set({ pendingActorRevoke: nanoid() })
        .where(and(eq(t.canvases.workspaceId, workspaceId), eq(t.canvases.frameStore, 'actor')))
      await tx
        .delete(t.workspaceMembers)
        .where(and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, userId)))
    }),
  )
}

/** A workspace was deleted: its folders, grants and groups go with it. */
export async function dropWorkspace(workspaceId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(t.folderGrants).where(inArray(t.folderGrants.folderId, foldersOfWorkspace(tx, workspaceId)))
    await tx.delete(t.folders).where(eq(t.folders.workspaceId, workspaceId))
    await tx.delete(t.userGroupMembers).where(inArray(t.userGroupMembers.groupId, groupsOfWorkspace(tx, workspaceId)))
    await tx.delete(t.userGroups).where(eq(t.userGroups.workspaceId, workspaceId))
  })
}
