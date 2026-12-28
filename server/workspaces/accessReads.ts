import { isWidePreview, preferredPreview } from '../../shared/canvasPreview.ts'
import { nanoid } from 'nanoid'
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { user } from '../db/auth-schema.ts'
import * as t from '../db/schema.ts'
import { isCanvasRole, toLinkAccess, type CanvasRole, type LinkAccess } from '../../shared/canvasRole.ts'
import {
  higherFolderRole,
  isFolderAccess,
  isFolderRole,
  type ApprovalPolicy,
  type FolderAccess,
  type FolderRole,
} from '../../shared/folders.ts'
import { isWorkspaceRole, type LinkSharingPolicy, type WorkspaceRole } from '../../shared/types.ts'
import { keep } from '../db/writes/journal.ts'
import { mustSave, NotSaved } from '../db/writes/notSaved.ts'

/**
 * What an access decision (server/workspaces/access.ts) reads, from Postgres: a person's side (the
 * workspaces they are in, those workspaces' folders, and the folder grants that reach them,
 * their own or a group's) and a canvas's side (its owner, share link, workspace, folder and
 * invites, and its workspace's sharing policies). Nothing here is kept beyond a short cache of
 * the person's side, so a change made in the database applies without a restart.
 *
 * A change made through the app is stored before it answers: every access write (a canvas's owner,
 * share link, workspace, folder or invites, and the writes of `workspaces.ts` and `folders.ts`) goes
 * through `accessWrite`, which empties the cache once it lands and fails with `AccessNotSaved`
 * when it does not, before memory changes. Access changes are rare and deliberate, so they wait for
 * Postgres rather than saving in the background.
 */

export interface FolderNode {
  id: string
  workspaceId: string
  parentId: string | null
  access: FolderAccess
}

export interface PersonAccess {
  userId: string
  /** the workspaces they are in, and their role in each */
  workspaces: Map<string, WorkspaceRole>
  /** every folder of those workspaces, to find a folder's top-level folder */
  folders: Map<string, FolderNode>
  /** top-level folder id -> the most its grants give them: their own grant or a group's */
  grants: Map<string, FolderRole>
}

export interface CanvasAccess {
  id: string
  /** unset for an ownerless legacy canvas */
  ownerId?: string
  linkAccess: LinkAccess
  /** unset for a personal canvas, and for one whose workspace is gone */
  workspaceId?: string
  folderId?: string
  /** invited people, and the role each invite carries */
  invites: Map<string, CanvasRole>
  /** its workspace's policies; a personal canvas restricts nothing */
  linkSharing: LinkSharingPolicy
  approvals: ApprovalPolicy
}

/* ---- access writes ---- */

/** Written with the permission change. An older acknowledgement cannot clear a newer token. */
export function pendingActorRevoke() {
  return sql`case when ${t.canvases.frameStore} = 'actor' then ${nanoid()} end`
}

/** An access change that Postgres did not store: nothing changed, and the request says so. */
export class AccessNotSaved extends NotSaved {
  override readonly code = 'access_not_saved'
  override name = 'AccessNotSaved'
}

/** moves on with every access write, so a read that began before one is not cached after it */
let generation = 0

/** Store an access change: resolves once Postgres has it, and nobody's cached access outlives it;
 *  rejects with `AccessNotSaved` when it was not stored. The caller changes memory after. */
export async function accessWrite<T>(write: PromiseLike<T>): Promise<T> {
  keep()
  try {
    return await mustSave('access.write', write, AccessNotSaved)
  } finally {
    forgetPeopleAccess()
  }
}

/* ---- the person's side, and what they last read of canvases ---- */

/** How long a person's access, and their read of a canvas, is reused before it is read again:
 *  well inside the 30 s a change made in the database may take. A change through the app
 *  empties it at once. */
const TTL_MS = 10_000
/** people kept at most, the oldest read going first; and canvases kept per person */
const MAX_PEOPLE = 500
const MAX_CANVASES = 50

interface Cached {
  access: PersonAccess
  at: number
  /** the canvases this person's requests read lately */
  canvases: Map<string, { access: CanvasAccess; at: number }>
}

const people = new Map<string, Cached>()

/** Forget every cached person's access: something they rest on changed. */
export function forgetPeopleAccess(): void {
  generation++
  people.clear()
}

const fresh = (at: number) => Date.now() - at < TTL_MS

async function cachedPerson(userId: string): Promise<Cached> {
  const cached = people.get(userId)
  if (cached && fresh(cached.at)) return cached
  const began = generation
  const at = Date.now()
  const entry: Cached = { access: (await readPeopleAccess([userId])).get(userId)!, at, canvases: new Map() }
  if (began === generation) {
    people.delete(userId)
    people.set(userId, entry)
    if (people.size > MAX_PEOPLE) people.delete(people.keys().next().value ?? '')
  }
  return entry
}

/** One person's access, from the cache while it is fresh. */
export async function personAccess(userId: string): Promise<PersonAccess> {
  return (await cachedPerson(userId)).access
}

/** A person's access and a canvas's, for one decision: both from this person's cache while it is
 *  fresh, otherwise read. Undefined for a canvas with no row. */
export async function accessOn(userId: string, canvasId: string): Promise<[PersonAccess, CanvasAccess | undefined]> {
  const person = await cachedPerson(userId)
  const kept = person.canvases.get(canvasId)
  if (kept && fresh(kept.at)) return [person.access, kept.access]
  const began = generation
  const at = Date.now()
  const access = (await readCanvasesAccess([canvasId])).get(canvasId)
  if (access && began === generation) {
    person.canvases.delete(canvasId)
    person.canvases.set(canvasId, { access, at })
    if (person.canvases.size > MAX_CANVASES) person.canvases.delete(person.canvases.keys().next().value ?? '')
  }
  return [person.access, access]
}

/** Several people's access, read now (never from the cache): four queries whatever their number. */
export async function readPeopleAccess(userIds: readonly string[]): Promise<Map<string, PersonAccess>> {
  const ids = [...new Set(userIds)]
  const found = new Map<string, PersonAccess>(
    ids.map((userId) => [userId, { userId, workspaces: new Map(), folders: new Map(), grants: new Map() }]),
  )
  if (!ids.length) return found
  const memberships = await db
    .select({
      userId: t.workspaceMembers.userId,
      workspaceId: t.workspaceMembers.workspaceId,
      role: t.workspaceMembers.role,
    })
    .from(t.workspaceMembers)
    .innerJoin(t.workspaces, eq(t.workspaces.id, t.workspaceMembers.workspaceId))
    .where(inArray(t.workspaceMembers.userId, ids))
  const workspaceIds = [...new Set(memberships.map((m) => m.workspaceId))]
  if (!workspaceIds.length) return found
  const groupsOf = db
    .select({ id: t.userGroupMembers.groupId })
    .from(t.userGroupMembers)
    .where(inArray(t.userGroupMembers.userId, ids))
  const [folders, groupRows, grantRows] = await Promise.all([
    readFolderNodes(workspaceIds),
    db
      .select({ groupId: t.userGroupMembers.groupId, userId: t.userGroupMembers.userId })
      .from(t.userGroupMembers)
      .innerJoin(t.userGroups, eq(t.userGroups.id, t.userGroupMembers.groupId))
      .where(and(inArray(t.userGroupMembers.userId, ids), inArray(t.userGroups.workspaceId, workspaceIds))),
    db
      .select({
        folderId: t.folderGrants.folderId,
        principalType: t.folderGrants.principalType,
        principalId: t.folderGrants.principalId,
        role: t.folderGrants.role,
      })
      .from(t.folderGrants)
      .innerJoin(t.folders, eq(t.folders.id, t.folderGrants.folderId))
      .where(
        and(
          inArray(t.folders.workspaceId, workspaceIds),
          or(
            and(eq(t.folderGrants.principalType, 'user'), inArray(t.folderGrants.principalId, ids)),
            and(eq(t.folderGrants.principalType, 'group'), inArray(t.folderGrants.principalId, groupsOf)),
          ),
        ),
      ),
  ])
  /* group id -> its members among these people */
  const groupMembers = new Map<string, string[]>()
  for (const g of groupRows) groupMembers.set(g.groupId, [...(groupMembers.get(g.groupId) ?? []), g.userId])
  for (const m of memberships) {
    const person = found.get(m.userId)
    if (!person || !isWorkspaceRole(m.role)) continue
    person.workspaces.set(m.workspaceId, m.role)
    for (const folder of folders.values())
      if (folder.workspaceId === m.workspaceId) person.folders.set(folder.id, folder)
  }
  for (const g of grantRows) {
    if (!isFolderRole(g.role)) continue
    const holders = g.principalType === 'user' ? [g.principalId] : (groupMembers.get(g.principalId) ?? [])
    for (const userId of holders) {
      const person = found.get(userId)
      if (person?.folders.has(g.folderId))
        person.grants.set(g.folderId, higherFolderRole(person.grants.get(g.folderId) ?? null, g.role)!)
    }
  }
  return found
}

/** Every folder of these workspaces, by its id. */
async function readFolderNodes(workspaceIds: readonly string[]): Promise<Map<string, FolderNode>> {
  const rows = await db
    .select({
      id: t.folders.id,
      workspaceId: t.folders.workspaceId,
      parentId: t.folders.parentId,
      access: t.folders.access,
    })
    .from(t.folders)
    .where(inArray(t.folders.workspaceId, [...workspaceIds]))
  return new Map(rows.map((row) => [row.id, { ...row, access: isFolderAccess(row.access) ? row.access : 'edit' }]))
}

/** A workspace's folders as they were read, and whether that read may still be used. */
export interface WorkspaceFolders {
  folders: ReadonlyMap<string, FolderNode>
  current: () => boolean
}

/** A workspace's folders, read now, for a reader that keeps them (server/canvas/components/componentLibrary.ts):
 *  `current` for as long as a person's cached access is, 10 s and never past an access write. */
export async function readWorkspaceFolders(workspaceId: string): Promise<WorkspaceFolders> {
  const began = generation
  const at = Date.now()
  const folders = await readFolderNodes([workspaceId])
  return { folders, current: () => began === generation && fresh(at) }
}

/* ---- the canvas's side ---- */

/** A canvas row's access columns and its workspace's policies (null when it has none or it is
 *  gone): what `accessOfRow` reads, with the invites. */
const accessColumns = {
  id: t.canvases.id,
  ownerId: t.canvases.ownerId,
  linkAccess: t.canvases.linkAccess,
  workspaceId: t.workspaces.id,
  folderId: t.canvases.folderId,
  linkSharing: t.workspaces.linkSharing,
  approvals: t.workspaces.approvals,
}

type AccessRow = {
  id: string
  ownerId: string | null
  linkAccess: string | null
  workspaceId: string | null
  folderId: string | null
  linkSharing: string | null
  approvals: string | null
  invites: unknown
}

function accessOfRow(r: AccessRow): CanvasAccess {
  return {
    id: r.id,
    ...(r.ownerId ? { ownerId: r.ownerId } : {}),
    linkAccess: toLinkAccess(r.linkAccess),
    ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
    ...(r.workspaceId && r.folderId ? { folderId: r.folderId } : {}),
    invites: invitesOf(r.invites),
    linkSharing: r.linkSharing === 'off' ? 'off' : 'allowed',
    approvals: r.approvals === 'approvers' ? 'approvers' : 'editors',
  }
}

/** Canvases' access as their rows hold it, read now: one query whatever their number, with each
 *  one's workspace policies and invites. A canvas with no row is left out. */
export async function readCanvasesAccess(canvasIds: readonly string[]): Promise<Map<string, CanvasAccess>> {
  const ids = [...new Set(canvasIds)]
  if (!ids.length) return new Map()
  /* the row, its workspace's policies, and its invites as a list of [user, role] */
  const rows = await db
    .select({
      ...accessColumns,
      invites: sql<unknown>`(select json_agg(json_build_array(${t.canvasMembers.userId}, ${t.canvasMembers.role})) from ${t.canvasMembers} where ${t.canvasMembers.canvasId} = ${t.canvases.id})`,
    })
    .from(t.canvases)
    .leftJoin(t.workspaces, eq(t.workspaces.id, t.canvases.workspaceId))
    .where(ids.length === 1 ? eq(t.canvases.id, ids[0]!) : inArray(t.canvases.id, ids))
  return new Map(rows.map((r) => [r.id, accessOfRow(r)]))
}

/** A canvas as a list shows it: its access, and the columns of its row a list needs. */
export interface ListedCanvas {
  access: CanvasAccess
  name: string
  createdAt: number
  updatedAt: number
  /** the preview frame stored on its row: `''` for none, null before one was worked out */
  previewFrameId: string | null
}

/** The canvases a person may have for good, by their rows, newest change first: those they own, are
 *  invited to, or that sit in one of their workspaces. A superset: the caller decides each one
 *  (server/workspaces/access.ts `listedCanvasesFor`). Ownerless canvases are never listed. */
export async function readCanvasesReaching(person: PersonAccess): Promise<ListedCanvas[]> {
  const workspaceIds = [...person.workspaces.keys()]
  /* the canvases they are invited to as a list of ids, not a subquery: Postgres cannot join a
     subquery in an OR to the owner and workspace indexes, and scans every canvas row instead */
  const invited = await db
    .select({ id: t.canvasMembers.canvasId })
    .from(t.canvasMembers)
    .where(eq(t.canvasMembers.userId, person.userId))
  const rows = await db
    .select({
      ...accessColumns,
      name: t.canvases.name,
      createdAt: t.canvases.createdAt,
      updatedAt: t.canvases.updatedAt,
      previewFrameId: t.canvases.previewFrameId,
    })
    .from(t.canvases)
    .leftJoin(t.workspaces, eq(t.workspaces.id, t.canvases.workspaceId))
    .where(
      and(
        isNotNull(t.canvases.ownerId),
        or(
          eq(t.canvases.ownerId, person.userId),
          invited.length
            ? inArray(
                t.canvases.id,
                invited.map((row) => row.id),
              )
            : undefined,
          workspaceIds.length ? inArray(t.canvases.workspaceId, workspaceIds) : undefined,
        ),
      ),
    )
    .orderBy(desc(t.canvases.updatedAt))
  /* their invites in a second query: one per row, inside the first, is the slower by half */
  const members = rows.length
    ? await db
        .select({ canvasId: t.canvasMembers.canvasId, userId: t.canvasMembers.userId, role: t.canvasMembers.role })
        .from(t.canvasMembers)
        .where(
          inArray(
            t.canvasMembers.canvasId,
            rows.map((r) => r.id),
          ),
        )
        .orderBy(t.canvasMembers.addedAt)
    : []
  const invites = new Map<string, [string, string | null][]>()
  for (const m of members) invites.set(m.canvasId, [...(invites.get(m.canvasId) ?? []), [m.userId, m.role]])
  return rows.map((r) => ({
    access: accessOfRow({ ...r, invites: invites.get(r.id) }),
    name: r.name,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    previewFrameId: r.previewFrameId,
  }))
}

/** What a list shows of canvases that are not in memory, from their rows: how many frames each has,
 *  and the frame its preview shows as `store.previewFrameOf` picks it (the preview frame stored on the
 *  canvas's row, `''` being none; a canvas whose row has none yet, the frame changed last). Read dimensions in bulk so a list never needs to load every canvas. */
export async function readListedFrames(
  canvases: readonly Pick<ListedCanvas, 'access' | 'previewFrameId'>[],
): Promise<
  Map<string, { frameCount: number; previewFrameId?: string; fitPreview?: boolean; reviewPreview?: boolean }>
> {
  if (!canvases.length) return new Map()
  const unpicked = canvases.flatMap((c) => (c.previewFrameId === null ? [c.access.id] : []))
  const picked = canvases.flatMap((c) => (c.previewFrameId ? [c.previewFrameId] : []))
  const dimensions = { canvasId: t.frames.canvasId, id: t.frames.id, width: t.frames.width, height: t.frames.height }
  const [counts, newest, previews] = await Promise.all([
    db
      .select({ canvasId: t.frames.canvasId, frameCount: sql<number>`count(*)::int` })
      .from(t.frames)
      .where(
        inArray(
          t.frames.canvasId,
          canvases.map((c) => c.access.id),
        ),
      )
      .groupBy(t.frames.canvasId),
    unpicked.length
      ? db
          .selectDistinctOn([t.frames.canvasId], dimensions)
          .from(t.frames)
          .where(inArray(t.frames.canvasId, unpicked))
          .orderBy(t.frames.canvasId, desc(t.frames.updatedAt))
      : [],
    picked.length
      ? db
          .select({ ...dimensions, thumbnail: t.canvases.thumbnailFrameId, pageId: t.frames.pageId })
          .from(t.frames)
          .innerJoin(t.canvases, eq(t.canvases.id, t.frames.canvasId))
          .where(inArray(t.frames.id, picked))
      : [],
  ])
  const frameCounts = new Map(counts.map((row) => [row.canvasId, row.frameCount]))
  const byCanvas = new Map([...newest, ...previews].map((row) => [row.canvasId, row]))
  const legacy = new Map(
    previews
      .filter((p) => !p.thumbnail && !preferredPreview(p) && (frameCounts.get(p.canvasId) ?? 0) > 1)
      .map((p) => [p.canvasId, p]),
  )
  const review = new Set<string>()
  if (legacy.size) {
    const candidates = await db
      .select({ ...dimensions, pageId: t.frames.pageId, hidden: t.frames.hidden, demo: t.frames.demo })
      .from(t.frames)
      .where(inArray(t.frames.canvasId, [...legacy.keys()]))
    for (const f of candidates) {
      if (!f.hidden && !f.demo && f.pageId === legacy.get(f.canvasId)?.pageId && preferredPreview(f))
        review.add(f.canvasId)
    }
  }
  return new Map(
    canvases.map(({ access: { id }, previewFrameId: stored }) => {
      const frame = byCanvas.get(id)
      const previewFrameId = stored === null ? frame?.id : stored || undefined
      return [
        id,
        {
          frameCount: frameCounts.get(id) ?? 0,
          ...(previewFrameId ? { previewFrameId } : {}),
          ...(frame && isWidePreview(frame) ? { fitPreview: true } : {}),
          ...(review.has(id) ? { reviewPreview: true } : {}),
        },
      ]
    }),
  )
}

/** The names of these canvases, from their rows; a canvas with no row has none. */
export async function readCanvasNames(canvasIds: readonly string[]): Promise<Map<string, string>> {
  if (!canvasIds.length) return new Map()
  const rows = await db
    .select({ id: t.canvases.id, name: t.canvases.name })
    .from(t.canvases)
    .where(inArray(t.canvases.id, [...canvasIds]))
  return new Map(rows.map((row) => [row.id, row.name]))
}

/** The canvases anyone signed in may be able to edit without being given them: an edit share link,
 *  or no owner (a legacy canvas). A superset: the caller decides each one (a workspace can close
 *  its links). */
export async function canvasIdsOpenToEdit(): Promise<string[]> {
  const rows = await db
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(or(eq(t.canvases.linkAccess, 'edit'), isNull(t.canvases.ownerId)))
  return rows.map((row) => row.id)
}

/** The ids of a workspace's canvases, oldest first, as their rows say: where its libraries are asked
 *  who uses them (server/canvas/components/componentLibrary.ts `workspaceCanvases`). */
export async function workspaceCanvasIds(workspaceId: string): Promise<string[]> {
  const rows = await db
    .select({ id: t.canvases.id })
    .from(t.canvases)
    .where(eq(t.canvases.workspaceId, workspaceId))
    .orderBy(t.canvases.createdAt, t.canvases.id)
  return rows.map((row) => row.id)
}

/** A share link grants access without a membership. Serialize recording this
 *  grant with a ban or account deletion so a late request cannot escape it. */
export function recordActorVisitor(userId: string, canvasId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [account] = await tx.select({ banned: user.banned }).from(user).where(eq(user.id, userId)).for('share')
    if (!account || account.banned) return false
    await tx.insert(t.actorTicketHolders).values({ userId, canvasId }).onConflictDoNothing()
    return true
  })
}

/** Move the visitor's outstanding grants to the durable revocation queue
 *  atomically. A restart before the actor acknowledges will retry the change. */
export function revokeActorVisits(userId: string) {
  return db.transaction(async (tx) => {
    const held = t.actorTicketHolders
    const visits = tx.select({ id: held.canvasId }).from(held).where(eq(held.userId, userId))
    const rows = await tx
      .update(t.canvases)
      .set({ pendingActorRevoke: pendingActorRevoke() })
      .where(and(eq(t.canvases.frameStore, 'actor'), inArray(t.canvases.id, visits)))
      .returning({ id: t.canvases.id, token: t.canvases.pendingActorRevoke })
    await tx.delete(held).where(eq(held.userId, userId))
    return rows
  })
}

/** Read the token before contacting the actor, in one query even for a whole workspace. */
export async function readActorRevocations(scope: readonly string[] | 'all' | 'pending' | { workspaceId: string }) {
  const where =
    scope === 'all'
      ? undefined
      : scope === 'pending'
        ? isNotNull(t.canvases.pendingActorRevoke)
        : 'workspaceId' in scope
          ? eq(t.canvases.workspaceId, scope.workspaceId)
          : inArray(t.canvases.id, [...scope])
  return db
    .select({ id: t.canvases.id, token: t.canvases.pendingActorRevoke })
    .from(t.canvases)
    .where(and(eq(t.canvases.frameStore, 'actor'), where))
}

export async function confirmActorRevocation(id: string, token: string) {
  await db
    .update(t.canvases)
    .set({ pendingActorRevoke: null })
    .where(and(eq(t.canvases.id, id), eq(t.canvases.pendingActorRevoke, token)))
}

/** The invites as the query lists them (JSON, parsed by the driver or not): user -> role, null for edit. */
function invitesOf(value: unknown): Map<string, CanvasRole> {
  const list: unknown = typeof value === 'string' ? JSON.parse(value) : value
  const invites = new Map<string, CanvasRole>()
  if (!Array.isArray(list)) return invites
  for (const entry of list)
    if (Array.isArray(entry) && typeof entry[0] === 'string')
      invites.set(entry[0], isCanvasRole(entry[1]) ? entry[1] : 'edit')
  return invites
}
