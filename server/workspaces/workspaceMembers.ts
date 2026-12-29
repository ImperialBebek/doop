import { and, asc, desc, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db, type Db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { user } from '../db/authSchema.ts'
import { notifyUsers } from '../http/userEvents.ts'
import { avatarUrl } from '../../shared/avatar.ts'
import { isWorkspaceRole, type WorkspaceInvite, type WorkspaceMember, type WorkspaceRole } from '../../shared/types.ts'
import { holdWorkspaceRow, revokeOnActorsIn } from '../db/writes/canvasRow.ts'
import { accessWrite } from './accessReads.ts'
import * as folders from './folders.ts'
import { reconcileSeats } from './workspaceBilling.ts'

/**
 * Who is in a workspace and in which role, and who is invited to it: the rows of `workspace_members` and
 * `workspace_invites`, read from Postgres each time it is asked, so nothing of it is in memory. Who may open a canvas reads the same rows with the folders and their grants
 * (server/workspaces/accessReads.ts).
 *
 * Every change is stored before anything answers, and one that is not rejects with `AccessNotSaved`.
 */

const membership = (workspaceId: string, userId: string) =>
  and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, userId))

/* ---- reads ---- */

const RANK: Record<WorkspaceRole, number> = { member: 0, admin: 1, owner: 2 }

export const roleAtLeast = (role: WorkspaceRole, atLeast: WorkspaceRole) => RANK[role] >= RANK[atLeast]

/** This person's role in the workspace, undefined when they are not in it. */
export async function memberRole(workspaceId: string, userId: string | undefined): Promise<WorkspaceRole | undefined> {
  if (!userId) return undefined
  const [row] = await db
    .select({ role: t.workspaceMembers.role })
    .from(t.workspaceMembers)
    .where(membership(workspaceId, userId))
  return isWorkspaceRole(row?.role) ? row.role : undefined
}

export async function isWorkspaceMember(workspaceId: string, userId: string | undefined): Promise<boolean> {
  return !!(await memberRole(workspaceId, userId))
}

/** The workspaces this person is in, the one joined first leading, and their role in each. */
export async function workspaceRolesOf(userId: string): Promise<Map<string, WorkspaceRole>> {
  const rows = await db
    .select({ workspaceId: t.workspaceMembers.workspaceId, role: t.workspaceMembers.role })
    .from(t.workspaceMembers)
    .where(eq(t.workspaceMembers.userId, userId))
    .orderBy(asc(t.workspaceMembers.addedAt))
  return new Map(rows.flatMap(({ workspaceId, role }) => (isWorkspaceRole(role) ? [[workspaceId, role]] : [])))
}

/** Every member of a workspace: the people a workspace canvas is shared with. */
export async function workspaceMemberIds(workspaceId: string, tx: Pick<Db, 'select'> = db): Promise<string[]> {
  const rows = await tx
    .select({ userId: t.workspaceMembers.userId })
    .from(t.workspaceMembers)
    .where(eq(t.workspaceMembers.workspaceId, workspaceId))
  return rows.map((row) => row.userId)
}

/** The members with their names and faces, the owner first. */
export async function listMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const rows = await db
    .select({
      userId: t.workspaceMembers.userId,
      role: t.workspaceMembers.role,
      addedAt: t.workspaceMembers.addedAt,
      name: user.name,
      email: user.email,
      image: user.image,
    })
    .from(t.workspaceMembers)
    .leftJoin(user, eq(user.id, t.workspaceMembers.userId))
    .where(eq(t.workspaceMembers.workspaceId, workspaceId))
  return rows
    .flatMap(({ role, name, email, image, ...row }) =>
      isWorkspaceRole(role)
        ? [{ ...row, role, name: name ?? 'Unknown', email: email ?? '', image: avatarUrl(image) }]
        : [],
    )
    .sort((a, b) => RANK[b.role] - RANK[a.role] || a.addedAt - b.addedAt)
}

/** Who is invited and has not joined, the newest first. */
export async function listInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
  const rows = await db
    .select({
      id: t.workspaceInvites.id,
      email: t.workspaceInvites.email,
      role: t.workspaceInvites.role,
      invitedByName: user.name,
      createdAt: t.workspaceInvites.createdAt,
    })
    .from(t.workspaceInvites)
    .leftJoin(user, eq(user.id, t.workspaceInvites.invitedBy))
    .where(eq(t.workspaceInvites.workspaceId, workspaceId))
    .orderBy(desc(t.workspaceInvites.createdAt))
  return rows.map((row) => ({
    ...row,
    role: isWorkspaceRole(row.role) ? row.role : 'member',
    invitedByName: row.invitedByName ?? 'someone',
  }))
}

/** Have the open pages of everyone in the workspace fetch their canvases again. A ping only, so one that cannot be sent
 *  is logged: a page fetches them on every reconnect too. */
export async function tellMembers(workspaceId: string): Promise<void> {
  try {
    notifyUsers(await workspaceMemberIds(workspaceId), { type: 'canvases' })
  } catch (error) {
    console.error(`[workspaces] could not tell the members of ${workspaceId} that its canvases changed`, error)
  }
}

/* ---- writes ---- */

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

interface NewMember {
  workspaceId: string
  userId: string
  role: WorkspaceRole
  addedBy: string
}

/** Whether they were added: not when they are in it already, nor when the workspace is gone. */
export async function insertMember(tx: Transaction, member: NewMember): Promise<boolean> {
  if (!(await holdWorkspaceRow(tx, member.workspaceId))) return false
  const added = await tx
    .insert(t.workspaceMembers)
    .values({ ...member, addedAt: Date.now() })
    .onConflictDoNothing()
    .returning({ userId: t.workspaceMembers.userId })
  return added.length > 0
}

function memberAdded(workspaceId: string): void {
  reconcileSeats(workspaceId)
  /* someone already in one of its rooms (by a link, an invite) is decided again with the new role,
     and the members' dashboards (the new one's included) refetch */
  folders.accessChanged(workspaceId)
}

export async function addMember(
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
  addedBy: string,
): Promise<boolean> {
  const added = await accessWrite(db.transaction((tx) => insertMember(tx, { workspaceId, userId, role, addedBy })))
  if (added) memberAdded(workspaceId)
  return added
}

/** Invite an address without an account. Inviting it again changes the role it is offered. */
export async function createInvite(workspaceId: string, email: string, role: WorkspaceRole, invitedBy: string) {
  const invite = { id: nanoid(12), workspaceId, email, role, invitedBy, createdAt: Date.now() }
  await accessWrite(
    db
      .insert(t.workspaceInvites)
      .values(invite)
      .onConflictDoUpdate({
        target: [t.workspaceInvites.workspaceId, t.workspaceInvites.email],
        set: { role, invitedBy, createdAt: invite.createdAt },
      }),
  )
  return invite
}

export async function deleteInvite(workspaceId: string, id: string): Promise<void> {
  await accessWrite(
    db
      .delete(t.workspaceInvites)
      .where(and(eq(t.workspaceInvites.workspaceId, workspaceId), eq(t.workspaceInvites.id, id))),
  )
}

/** Turn an invite into a membership: the member row and the invite's
 *  deletion land in one transaction, so a failed write leaves the invite
 *  to retry rather than a person with neither access nor an invite. */
export async function acceptInvite(
  userId: string,
  { id, workspaceId, role, invitedBy }: { id: string; workspaceId: string; role: string; invitedBy: string },
): Promise<void> {
  const member = { workspaceId, userId, role: isWorkspaceRole(role) ? role : 'member', addedBy: invitedBy } as const
  const added = await accessWrite(
    db.transaction(async (tx) => {
      const inserted = await insertMember(tx, member)
      await tx.delete(t.workspaceInvites).where(eq(t.workspaceInvites.id, id))
      return inserted
    }),
  )
  if (added) memberAdded(workspaceId)
}

/** False when they are not in the workspace. */
export async function setRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<boolean> {
  const changed = await accessWrite(
    db
      .update(t.workspaceMembers)
      .set({ role })
      .where(membership(workspaceId, userId))
      .returning({ userId: t.workspaceMembers.userId }),
  )
  if (!changed.length) return false
  /* an admin sees every folder; a member only theirs */
  folders.accessChanged(workspaceId)
  return true
}

/** False when they are not in the workspace. Their folder grants and group memberships there go with them, or, when that
 *  fails, they stay a member and can be removed again. */
export async function removeMember(workspaceId: string, userId: string): Promise<boolean> {
  if (!(await isWorkspaceMember(workspaceId, userId))) return false
  await accessWrite(
    db.transaction(async (tx) => {
      await holdWorkspaceRow(tx, workspaceId)
      await folders.dropPersonIn(tx, workspaceId, userId)
      await revokeOnActorsIn(tx, eq(t.canvases.workspaceId, workspaceId))
      await tx.delete(t.workspaceMembers).where(membership(workspaceId, userId))
    }),
  )
  /* Recheck open rooms and close the workspace's actor sockets. */
  folders.accessChanged(workspaceId)
  reconcileSeats(workspaceId)
  notifyUsers([userId], { type: 'canvases' })
  return true
}
