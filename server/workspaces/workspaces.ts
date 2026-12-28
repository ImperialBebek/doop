import { reportError } from '../ops/errorReports.ts'
import { env } from '../env.ts'
import express from 'express'
import { provided, refuse, routesOn, signedIn } from '../http/apiRoute.ts'
import { and, asc, desc, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import * as authSchema from '../db/authSchema.ts'
import { store } from '../canvas/store.ts'
import { afterCommit, checkpoint, keep } from '../db/writes/journal.ts'
import { revokeActorAccess } from '../canvas/actor/actorFrames.ts'
import * as billing from './billing.ts'
import * as workspaceBilling from './workspaceBilling.ts'
import { mayGrow, readBilling, readBillings, workspaceActive, type WorkspaceBilling } from './workspaceBilling.ts'
import {
  acceptInvite,
  addMember,
  listMembers,
  memberRole,
  removeMember,
  roleAtLeast,
  setRole,
  workspaceRolesOf,
} from './workspaceMembers.ts'
import { mailerConfigured, sendMail } from '../ops/mailer.ts'
import { dropWorkspaceFonts } from '../assets/fontLibrary.ts'
import { dropWorkspaceAgents } from './customAgents.ts'
import { dropWorkspaceSkills } from './skills.ts'
import { notifyUsers } from '../http/userEvents.ts'
import * as folders from './folders.ts'
import { accessWrite, forgetPeopleAccess, pendingActorRevoke, workspaceCanvasIds } from './accessReads.ts'
import { mustSave, NotSaved } from '../db/writes/notSaved.ts'
import { countWorkspaceCanvases } from '../canvas/canvasRows.ts'
import { avatarUrl } from '../../shared/avatar.ts'
import { isWorkspaceActive } from '../../shared/billing.ts'
import { isWorkspaceRole } from '../../shared/types.ts'
import { DEFAULT_FRAME_STATUSES, parseFrameStatuses, type FrameStatus } from '../../shared/frameStatuses.ts'
import type { ApprovalPolicy, PersonalCanvasPolicy } from '../../shared/folders.ts'
import { messageOf } from '../http/http.ts'
import type {
  LibraryPublishPolicy,
  LinkSharingPolicy,
  WorkspaceDetail,
  WorkspaceInvite,
  WorkspaceRole,
  WorkspaceSummary,
} from '../../shared/types.ts'

/**
 * Shared workspaces: the org-level home for canvases. A member (server/workspaces/workspaceMembers.ts)
 * opens every canvas on its top level and what its folders let them (server/workspaces/folders.ts;
 * the gate is server/workspaces/access.ts). A workspace's name and settings are held in memory
 * and stored before they change there.
 *
 * Paid: with Stripe configured (server/workspaces/billing.ts) a workspace must be on a
 * live plan (server/workspaces/workspaceBilling.ts, read from Postgres and not kept
 * here) before it can GROW — create canvases, invite, take canvases in.
 * Its existing canvases stay reachable whatever the subscription does; a lapsed
 * card never locks a team out of its work. Without Stripe every workspace is active.
 */

export interface WorkspaceRecord {
  id: string
  name: string
  ownerId: string
  /** who may publish to the component library; stored null for 'everyone' */
  libraryPublish: LibraryPublishPolicy
  /** whether its canvases may be shared by link or listed in the gallery;
   *  stored null for 'allowed' */
  linkSharing: LinkSharingPolicy
  /** its frame statuses; null uses the defaults */
  frameStatuses: FrameStatus[] | null
  /** who may mark frames approved; stored null for 'editors' */
  approvals: ApprovalPolicy
  /** may its members keep personal canvases; stored null for 'allowed' */
  personalCanvases: PersonalCanvasPolicy
  createdAt: number
  updatedAt: number
}

const records = new Map<string, WorkspaceRecord>()

const ORIGIN = env.BETTER_AUTH_URL

export async function hydrateWorkspaces(): Promise<void> {
  const rows = await db.select().from(t.workspaces)
  records.clear()
  for (const r of rows) {
    records.set(r.id, {
      id: r.id,
      name: r.name,
      ownerId: r.ownerId,
      libraryPublish: r.libraryPublish === 'admins' ? 'admins' : 'everyone',
      linkSharing: r.linkSharing === 'off' ? 'off' : 'allowed',
      frameStatuses: storedStatuses(r.frameStatuses),
      approvals: r.approvals === 'approvers' ? 'approvers' : 'editors',
      personalCanvases: r.personalCanvases === 'off' ? 'off' : 'allowed',
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })
  }
}

/** A stored list read back; one that no longer parses (hand-edited) is the defaults. */
function storedStatuses(raw: unknown): FrameStatus[] | null {
  if (raw == null) return null
  const parsed = parseFrameStatuses(raw)
  return typeof parsed === 'string' ? null : parsed
}

/* ---- reads ---- */

export function getWorkspace(id: string): WorkspaceRecord | undefined {
  return records.get(id)
}

/** Where a canvas this person makes without naming a workspace goes: their
 *  personal space (null), unless a workspace they are in keeps every canvas
 *  ('off'). Two such workspaces leave it to them to say which. */
export async function personalCanvasHome(userId: string): Promise<{ workspaceId: string } | null | 'ambiguous'> {
  const homes = await db
    .select({ workspaceId: t.workspaces.id })
    .from(t.workspaceMembers)
    .innerJoin(t.workspaces, eq(t.workspaces.id, t.workspaceMembers.workspaceId))
    .where(and(eq(t.workspaceMembers.userId, userId), eq(t.workspaces.personalCanvases, 'off')))
    .limit(2)
  return homes.length > 1 ? 'ambiguous' : (homes[0] ?? null)
}

/** A workspace as this role in it sees it, with its plan, its people and its canvases counted in Postgres. */
async function summaryFor(ws: WorkspaceRecord, role: WorkspaceRole): Promise<WorkspaceSummary> {
  return (await summariesFor([{ ws, role }]))[0]!
}

async function summariesFor(list: { ws: WorkspaceRecord; role: WorkspaceRole }[]): Promise<WorkspaceSummary[]> {
  const ids = list.map(({ ws }) => ws.id)
  const [counts, billings] = await Promise.all([countWorkspaceCanvases(ids), readBillings(ids)])
  return list.map(({ ws, role }) => {
    /* deleted between the two reads: as one that never paid */
    const paying: Partial<WorkspaceBilling> = billings.get(ws.id) ?? {}
    const { status = 'inactive', currentPeriodEnd } = paying
    return {
      id: ws.id,
      name: ws.name,
      ownerId: ws.ownerId,
      role,
      status,
      active: mayGrow({ status }),
      plan: paying.plan ?? null,
      interval: paying.interval ?? null,
      seats: paying.seats ?? 0,
      seatsBought: paying.seatsBought ?? 1,
      memberCount: paying.memberCount ?? 0,
      canvasCount: counts.get(ws.id) ?? 0,
      ...(currentPeriodEnd ? { currentPeriodEnd } : {}),
      cancelAtPeriodEnd: paying.cancelAtPeriodEnd ?? false,
      libraryPublish: ws.libraryPublish,
      linkSharing: ws.linkSharing,
      frameStatuses: ws.frameStatuses ?? [...DEFAULT_FRAME_STATUSES],
      frameStatusesCustom: !!ws.frameStatuses,
      approvals: ws.approvals,
      personalCanvases: ws.personalCanvases,
      createdAt: ws.createdAt,
      updatedAt: ws.updatedAt,
    }
  })
}

/** May this person publish to (or withdraw from) the workspace's component
 *  library, as far as the workspace's setting goes? Editing the library canvas
 *  is the caller's check. A workspace that is gone restricts nothing. */
export async function mayPublishLibrary(workspaceId: string, userId: string | undefined): Promise<boolean> {
  const ws = records.get(workspaceId)
  if (!ws || ws.libraryPublish === 'everyone') return true
  const role = await memberRole(workspaceId, userId)
  return !!role && roleAtLeast(role, 'admin')
}

/** May canvases in this workspace be shared beyond the team (a share link for
 *  anyone, a Community listing)? A personal canvas (no workspace) and a
 *  workspace that is gone restrict nothing. */
export function linkSharingAllowed(workspaceId: string | undefined): boolean {
  if (!workspaceId) return true
  return records.get(workspaceId)?.linkSharing !== 'off'
}

/** A workspace's frame statuses: the defaults when it has not changed them. A canvas goes by those held for it
 *  (server/canvas/actions/frameStatuses.ts). */
export async function readFrameStatuses(workspaceId: string): Promise<FrameStatus[]> {
  const [row] = await db
    .select({ frameStatuses: t.workspaces.frameStatuses })
    .from(t.workspaces)
    .where(eq(t.workspaces.id, workspaceId))
  return storedStatuses(row?.frameStatuses) ?? [...DEFAULT_FRAME_STATUSES]
}

/** Every workspace on the instance, for the admin's default-workspace pick. */
export async function listAll(): Promise<{ id: string; name: string; memberCount: number }[]> {
  return db
    .select({
      id: t.workspaces.id,
      name: t.workspaces.name,
      memberCount: db.$count(t.workspaceMembers, eq(t.workspaceMembers.workspaceId, t.workspaces.id)),
    })
    .from(t.workspaces)
    .orderBy(asc(t.workspaces.createdAt))
}

async function listFor(userId: string): Promise<WorkspaceSummary[]> {
  const list = [...(await workspaceRolesOf(userId))].flatMap(([id, role]) => {
    const ws = records.get(id)
    return ws ? [{ ws, role }] : []
  })
  return summariesFor(list.sort((a, b) => a.ws.createdAt - b.ws.createdAt))
}

/* ---- writes ---- */

async function createWorkspace(name: string, ownerId: string): Promise<WorkspaceRecord> {
  const now = Date.now()
  const ws: WorkspaceRecord = {
    id: nanoid(10),
    name,
    ownerId,
    libraryPublish: 'everyone',
    linkSharing: 'allowed',
    frameStatuses: null,
    approvals: 'editors',
    personalCanvases: 'allowed',
    createdAt: now,
    updatedAt: now,
  }
  /* its owner's membership is access: stored before it answers */
  await accessWrite(
    db.transaction(async (tx) => {
      await tx
        .insert(t.workspaces)
        .values({ ...ws, libraryPublish: null, linkSharing: null, approvals: null, personalCanvases: null })
      await tx
        .insert(t.workspaceMembers)
        .values({ workspaceId: ws.id, userId: ownerId, role: 'owner', addedBy: ownerId, addedAt: now })
    }),
  )
  records.set(ws.id, ws)
  return ws
}

type Settings = Pick<WorkspaceRecord, 'name' | 'libraryPublish' | 'personalCanvases' | 'frameStatuses'>

const settingsWrites = new WeakMap<WorkspaceRecord, Promise<void>>()

/** Store settings that decide nothing about who may open what (those go through `accessWrite`), and use them from
 *  then on. Rejects with `NotSaved`, nothing changed, when Postgres does not take them. One at a time per workspace:
 *  two answered in the opposite order would leave the older value in memory. */
function storeSettings(ws: WorkspaceRecord, settings: Partial<Settings>): Promise<void> {
  /* what was left out stays as it is */
  const change = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined))
  const write = async () => {
    const updatedAt = Date.now()
    keep()
    await mustSave(
      'workspaces.write',
      db
        .update(t.workspaces)
        .set({ ...change, updatedAt })
        .where(eq(t.workspaces.id, ws.id)),
    )
    Object.assign(ws, change, { updatedAt })
    /* what open canvases go by is read again (server/canvas/heldWorkspaces.ts) */
    forgetPeopleAccess()
  }
  const next = (settingsWrites.get(ws) ?? Promise.resolve()).then(write, write)
  settingsWrites.set(ws, next)
  return next
}

/* Who hears that a workspace's frame statuses changed: its open canvases,
   through the room (registered at boot, server/index.ts). */
let statusesChanged: (workspaceId: string) => void = () => {}

export function onFrameStatusesChanged(listener: (workspaceId: string) => void) {
  statusesChanged = listener
}

/** Set the workspace's frame statuses, or go back to the defaults (null).
 *  Frames whose status is gone from the list read as the first status of
 *  their category (shared/frameStatuses.ts), so nothing is rewritten. */
async function setFrameStatuses(ws: WorkspaceRecord, frameStatuses: FrameStatus[] | null): Promise<void> {
  await storeSettings(ws, { frameStatuses })
  afterCommit(() => statusesChanged(ws.id))
  /* stored already: open canvases hear of it, whatever becomes of the rest of the request */
  await checkpoint()
}

/* Who hears that a canvas went private without a request on that canvas: the
   server's room, which tells open tabs and each connection its new role, and
   closes the ones left without access. Registered at boot (server/realtime/access.ts),
   since the room lives there. */
let sharingClosed: (canvasId: string) => void = () => {}

export function onCanvasSharingClosed(listener: (canvasId: string) => void) {
  sharingClosed = listener
}

/** What makes a canvas private: no share link, no gallery listing. */
const PRIVATE = { linkAccess: null, publishedAt: null, description: null, category: null }

/** The canvases of a workspace shared by link or listed in the gallery. */
const sharedOrListedIn = (workspaceId: string) =>
  and(eq(t.canvases.workspaceId, workspaceId), or(isNotNull(t.canvases.linkAccess), isNotNull(t.canvases.publishedAt)))

/** Allow or stop sharing the workspace's canvases beyond the team. Stopping
 *  makes every canvas in it private at once: its share link goes back to no
 *  access and it leaves the Community gallery, so allowing sharing again
 *  re-opens nothing by itself. Returns the canvases it closed. */
async function setLinkSharing(id: string, policy: LinkSharingPolicy): Promise<string[]> {
  const ws = records.get(id)
  if (!ws) return []
  /* access reads the policy from the database: it is stored before anything answers, and when
     sharing stops, so is every canvas of it the database holds shared or listed (one opened there
     by hand included), in the same transaction, so allowing sharing again re-opens nothing by itself.
     A listing waits for this policy (`persist.writeCanvasListing` reads it under a share lock) and no
     content save writes one, so nothing queued can list a canvas here again */
  const updatedAt = Date.now()
  const stored = await accessWrite(
    db.transaction(async (tx) => {
      await tx
        .update(t.workspaces)
        .set({ linkSharing: policy === 'off' ? 'off' : null, updatedAt })
        .where(eq(t.workspaces.id, id))
      if (policy === 'allowed') return []
      return tx.update(t.canvases).set(PRIVATE).where(sharedOrListedIn(id)).returning({ id: t.canvases.id })
    }),
  )
  ws.linkSharing = policy
  ws.updatedAt = updatedAt
  if (policy === 'allowed') return []
  /* the server's copies of every canvas of it follow, a row made private by hand included */
  const held = store.closePublicSharing(await workspaceCanvasIds(id))
  const closed = [...new Set([...stored.map((row) => row.id), ...held])]
  afterCommit(() => {
    for (const canvasId of closed) sharingClosed(canvasId)
    revokeActorAccess(...closed)
  })
  /* stored already: its visitors go, whatever becomes of the rest of the request */
  await checkpoint()
  return closed
}

/** Keep approval to approvers, or give it back to everyone who can edit. Open
 *  rooms in the workspace hear who may approve now. */
async function setApprovals(id: string, policy: ApprovalPolicy): Promise<WorkspaceRecord | undefined> {
  const ws = records.get(id)
  if (!ws) return undefined
  /* access reads the policy from the database: it is stored before anything answers */
  const updatedAt = Date.now()
  await accessWrite(
    db
      .update(t.workspaces)
      .set({ approvals: policy === 'approvers' ? 'approvers' : null, updatedAt })
      .where(eq(t.workspaces.id, id)),
  )
  ws.approvals = policy
  ws.updatedAt = updatedAt
  folders.accessChanged(id)
  return ws
}

/** Tear a workspace down: its canvases return to their owners' personal
 *  spaces (nothing is deleted), its subscription is canceled on Stripe. */
async function deleteWorkspace(id: string): Promise<void> {
  const ws = records.get(id)
  if (!ws) return
  await workspaceBilling.endSubscriptions(id)
  /* stored before memory changes: its canvases go back to their owners' personal spaces */
  const { moved, former } = await accessWrite(
    db.transaction(async (tx) => {
      /* the workspace's row first, then its canvases': the order every access write takes them
         in (server/db/persist.ts `writeCanvasAccess`), so the two never wait on each other */
      await tx.select({ id: t.workspaces.id }).from(t.workspaces).where(eq(t.workspaces.id, id)).for('update')
      const canvases = await tx
        .update(t.canvases)
        .set({ workspaceId: null, folderId: null, pendingActorRevoke: pendingActorRevoke() })
        .where(eq(t.canvases.workspaceId, id))
        .returning({ id: t.canvases.id, token: t.canvases.pendingActorRevoke })
      const people = await tx
        .delete(t.workspaceMembers)
        .where(eq(t.workspaceMembers.workspaceId, id))
        .returning({ userId: t.workspaceMembers.userId })
      await tx.delete(t.workspaceInvites).where(eq(t.workspaceInvites.workspaceId, id))
      await tx.delete(t.workspaces).where(eq(t.workspaces.id, id))
      return { moved: canvases, former: people.map((person) => person.userId) }
    }),
  )
  records.delete(id)
  /* The workspace query now finds nothing. A socket can outlive both eviction and restart. */
  revokeActorAccess(...moved.filter((row) => row.token))
  store.detachWorkspace(moved.map((row) => row.id))
  /* and every open room and actor ticket is decided again: the database may have filed a canvas
     here that the server's copy files elsewhere */
  folders.accessChanged(id)
  notifyUsers(former, { type: 'canvases' })
  await dropWorkspaceFonts(id)
  await dropWorkspaceAgents(id)
  await dropWorkspaceSkills(id)
  await folders.dropWorkspace(id)
  /* each canvas now has its owner's personal team: its open room hears it once it has been
     decided again, so a former member never does (store.onAccessChanged, server/realtime/access.ts) */
}

/* ---- members ---- */

/** A new account joins the instance's default workspace (Admin → Sign-in)
 *  as a member. Nothing to do without one, with one that cannot grow
 *  (billing), or for someone already in it. Called from sign-up and verification, which go on when
 *  the membership could not be stored: they are left out, as for an inactive workspace. */
export async function joinDefaultWorkspace(userId: string, workspaceId: string | null): Promise<boolean> {
  if (!workspaceId) return false
  const ws = records.get(workspaceId)
  if (!ws) return false
  if (!(await workspaceActive(ws.id))) {
    console.warn(`[workspaces] default workspace ${ws.name} is inactive — ${userId} not added`)
    return false
  }
  return addMember(workspaceId, userId, 'member', ws.ownerId).catch((error: unknown) => {
    console.error(`[workspaces] ${userId} could not join the default workspace ${ws.name}`, error)
    return false
  })
}

/* ---- invites for people without an account ---- */

async function createInvite(workspaceId: string, email: string, role: WorkspaceRole, invitedBy: string) {
  const invite = { id: nanoid(12), workspaceId, email, role, invitedBy, createdAt: Date.now() }
  await db
    .insert(t.workspaceInvites)
    .values(invite)
    .onConflictDoUpdate({
      target: [t.workspaceInvites.workspaceId, t.workspaceInvites.email],
      set: { role, invitedBy, createdAt: invite.createdAt },
    })
  return invite
}

async function listInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
  const rows = await db
    .select({
      id: t.workspaceInvites.id,
      email: t.workspaceInvites.email,
      role: t.workspaceInvites.role,
      invitedByName: authSchema.user.name,
      createdAt: t.workspaceInvites.createdAt,
    })
    .from(t.workspaceInvites)
    .leftJoin(authSchema.user, eq(authSchema.user.id, t.workspaceInvites.invitedBy))
    .where(eq(t.workspaceInvites.workspaceId, workspaceId))
    .orderBy(desc(t.workspaceInvites.createdAt))
  return rows.map((row) => ({
    ...row,
    role: isWorkspaceRole(row.role) ? row.role : 'member',
    invitedByName: row.invitedByName ?? 'someone',
  }))
}

/** Invites can only be honoured for an address someone has proven they
 *  own. With a mailer that is email verification; without one nobody can
 *  ever verify, so in production such invites are refused up front (the
 *  same line ADMIN_EMAILS draws) and local development takes the address
 *  at face value. */
function unknownEmailInvitesAllowed(): boolean {
  return mailerConfigured || !env.isProduction
}

/** A new account with an invited email joins its workspaces on arrival.
 *  Called from the auth hooks — after email verification where a mailer
 *  exists, after signup in mailer-less development. An invite whose
 *  workspace cannot take members right now (no plan, lapsed) is kept, so
 *  reactivating the workspace does not lose the people it invited. */
export async function acceptInvites(userId: string, email: string): Promise<void> {
  const clean = email.trim().toLowerCase()
  const rows = await db.select().from(t.workspaceInvites).where(eq(t.workspaceInvites.email, clean))
  for (const invite of rows) {
    const ws = records.get(invite.workspaceId)
    if (!ws) {
      /* the workspace is gone; nothing to wait for */
      await db.delete(t.workspaceInvites).where(eq(t.workspaceInvites.id, invite.id))
      continue
    }
    if (!(await workspaceActive(ws.id))) continue
    await acceptInvite(userId, invite)
  }
}

/** Reactivation catches up on invites whose people signed up meanwhile. */
async function acceptPendingInvitesFor(ws: WorkspaceRecord): Promise<void> {
  const rows = await db.select().from(t.workspaceInvites).where(eq(t.workspaceInvites.workspaceId, ws.id))
  if (!rows.length) return
  const users = await db
    .select({ id: authSchema.user.id, email: authSchema.user.email, emailVerified: authSchema.user.emailVerified })
    .from(authSchema.user)
    .where(
      inArray(
        authSchema.user.email,
        rows.map((r) => r.email),
      ),
    )
  for (const u of users) {
    if (mailerConfigured && !u.emailVerified) continue
    const invite = rows.find((r) => r.email === u.email)
    if (invite) await acceptInvite(u.id, invite)
  }
}

async function detailFor(ws: WorkspaceRecord, role: WorkspaceRole): Promise<WorkspaceDetail> {
  const [memberList, invites, summary, paying] = await Promise.all([
    listMembers(ws.id),
    roleAtLeast(role, 'admin') ? listInvites(ws.id) : [],
    summaryFor(ws, role),
    readBilling(ws.id),
  ])
  return {
    ...summary,
    members: memberList,
    invites,
    billing: { enabled: billing.billingEnabled(), portal: !!paying?.stripeCustomerId },
  }
}

/* ------------------------------------------------------------------ */
/* Routes: /api/workspaces (behind the session gate in index.ts)       */
/* ------------------------------------------------------------------ */

export const workspacesRouter = express.Router()
const on = routesOn(workspacesRouter, '/api/workspaces')

/** 402 with a stable error code — every client surface turns this into the
 *  upgrade modal for that workspace. */
export const planRequired = (ws: WorkspaceRecord) =>
  refuse(402, {
    error: 'workspace_plan_required',
    workspaceId: ws.id,
    message: `"${ws.name}" needs a Team plan before it can grow`,
  })

/** The gate of a route on the workspace in its path: for its members, or for those whose role in
 *  it is `atLeast` this. Hands the route their role too. */
export const workspace = (atLeast: WorkspaceRole = 'member') => ({
  admit: async (req: express.Request<{ id: string }>) => {
    const user = req.user!
    const ws = records.get(req.params.id)
    /* 404 for non-members: a workspace's existence is its members' business */
    const role = ws && (await memberRole(ws.id, user.id))
    if (!role) return refuse(404, 'workspace not found')
    if (!roleAtLeast(role, atLeast))
      return refuse(403, `only workspace ${atLeast === 'owner' ? 'owners' : 'admins'} can do that`)
    return { workspace: ws, user, role }
  },
})

on('GET /api/workspaces', signedIn, async ({ user }) => ({
  workspaces: await listFor(user.id),
  billing: { enabled: billing.billingEnabled() },
}))

on('POST /api/workspaces', signedIn, async ({ user, body }) =>
  summaryFor(await createWorkspace(body.name, user.id), 'owner'),
)

on('GET /api/workspaces/:id', workspace(), ({ workspace: ws, role }) => detailFor(ws, role))

on('PATCH /api/workspaces/:id', workspace('admin'), async ({ workspace: ws, role, body }) => {
  const { linkSharing, approvals, ...settings } = body
  await storeSettings(ws, settings)
  /* stored whenever asked for, even when the server's copy already says so: access reads the
     database, which may say otherwise */
  if (linkSharing) await setLinkSharing(ws.id, linkSharing)
  if (approvals) await setApprovals(ws.id, approvals)
  return summaryFor(ws, role)
})

on('PUT /api/workspaces/:id/frame-statuses', workspace('admin'), async ({ workspace: ws, role, body }) => {
  await setFrameStatuses(ws, body.statuses)
  return summaryFor(ws, role)
})

on('DELETE /api/workspaces/:id', workspace('owner'), async ({ workspace: ws }) => {
  await deleteWorkspace(ws.id)
  return { ok: true }
})

/* ---- members ---- */

const canGrow = provided(
  workspace('admin'),
  async ({ workspace: ws }) => !(await workspaceActive(ws.id)) && planRequired(ws),
)

on('POST /api/workspaces/:id/members', canGrow, async ({ workspace: ws, user, body: { email, role } }) => {
  const [row] = await db
    .select({
      id: authSchema.user.id,
      name: authSchema.user.name,
      email: authSchema.user.email,
      image: authSchema.user.image,
    })
    .from(authSchema.user)
    .where(eq(authSchema.user.email, email))
  if (row) {
    if (!(await addMember(ws.id, row.id, role, user.id))) return refuse(400, 'already a member')
    const { id: userId, name, image } = row
    return { member: { userId, name, email: row.email, image: avatarUrl(image), role, addedAt: Date.now() } }
  }
  if (!unknownEmailInvitesAllowed()) return refuse(404, 'no doop account with that email — ask them to sign up first')
  const { id, createdAt } = await createInvite(ws.id, email, role, user.id)
  if (mailerConfigured) {
    sendMail({
      to: email,
      subject: `${user.name} invited you to "${ws.name}" on doop`,
      text: `${user.name} invited you to the "${ws.name}" workspace on doop.\n\nCreate an account with this email address and you'll be in:\n\n${ORIGIN}/\n`,
    }).catch((err) => console.error('[workspaces] invite email failed', err))
  }
  return { invite: { id, email, role, invitedByName: user.name, createdAt }, emailed: mailerConfigured }
})

on('PATCH /api/workspaces/:id/members/:userId', workspace('admin'), async ({ workspace: ws, params, body }) => {
  if (params.userId === ws.ownerId) return refuse(400, 'the owner keeps the owner role')
  return (await setRole(ws.id, params.userId, body.role)) ? { ok: true } : refuse(404, 'not a member')
})

on('DELETE /api/workspaces/:id/members/:userId', workspace(), async ({ workspace: ws, user, role, params }) => {
  const self = params.userId === user.id
  if (!self && !roleAtLeast(role, 'admin')) return refuse(403, 'only workspace admins can remove people')
  if (params.userId === ws.ownerId)
    return refuse(400, self ? 'delete the workspace instead of leaving it' : 'the owner cannot be removed')
  return (await removeMember(ws.id, params.userId)) ? { ok: true } : refuse(404, 'not a member')
})

on('DELETE /api/workspaces/:id/invites/:inviteId', workspace('admin'), async ({ workspace: ws, params }) => {
  await db
    .delete(t.workspaceInvites)
    .where(and(eq(t.workspaceInvites.workspaceId, ws.id), eq(t.workspaceInvites.id, params.inviteId)))
  return { ok: true }
})

/* ---- billing: hosted Stripe pages, and the mirror ---- */

/* The owner pays: the Stripe customer is theirs, and only they can start or
   manage a subscription. Admins run the people list; the bill is not theirs
   to move under their own name. */
const payer = provided(
  workspace('owner'),
  () => !billing.billingEnabled() && refuse(400, 'billing is not configured on this server'),
)

on('POST /api/workspaces/:id/billing/checkout', payer, async ({ workspace: ws, user, body }) => {
  const current = await readBilling(ws.id)
  if (!current) return refuse(404, 'workspace not found')
  /* one subscription per workspace: a second checkout would bill twice */
  if (current.stripeSubscriptionId && isWorkspaceActive(current.status))
    return refuse(409, 'this workspace already has a plan — change it from the billing portal')
  try {
    const paying = await workspaceBilling.prepareCheckout(ws, user.email, body.seats)
    if (!paying) return refuse(404, 'workspace not found')
    return { url: await billing.createCheckout(ws.id, paying.customerId, body.interval, paying.seats) }
  } catch (err) {
    if (err instanceof NotSaved) throw err
    console.error('[billing] checkout failed', err)
    return refuse(502, messageOf(err, 'could not start checkout'))
  }
})

/* The seats the owner pays for. Fewer than the people in the workspace is
   allowed: the bill follows the people then, and freed seats are not kept.
   Answered once Stripe and Postgres have the new number; when either refuses
   it, both keep the old one (`chooseSeats`), so the page shows the bill
   Stripe is charging. */
on('PUT /api/workspaces/:id/billing/seats', payer, async ({ workspace: ws, role, body: { seats } }) => {
  if (!(await workspaceBilling.chooseSeats(ws.id, seats)))
    return refuse(502, 'Stripe did not take the seat change — nothing was changed, try again')
  return summaryFor(ws, role)
})

on('POST /api/workspaces/:id/billing/portal', payer, async ({ workspace: ws }) => {
  const stripeCustomerId = (await readBilling(ws.id))?.stripeCustomerId
  if (!stripeCustomerId) return refuse(400, 'no billing account yet — choose a plan first')
  try {
    return { url: await billing.createPortal(ws.id, stripeCustomerId) }
  } catch (err) {
    console.error('[billing] portal failed', err)
    return refuse(502, 'could not open the billing portal')
  }
})

/* The browser is back from Checkout: pull the subscription now rather than
   wait for the webhook, so the workspace unlocks on the page they land on. */
on('POST /api/workspaces/:id/billing/sync', workspace('admin'), async ({ workspace: ws, role, body }) => {
  if (!billing.billingEnabled()) return summaryFor(ws, role)
  const current = await readBilling(ws.id)
  if (!current) return refuse(404, 'workspace not found')
  let applied: WorkspaceBilling | undefined
  try {
    const bought = body.sessionId ? await billing.subscriptionOfCheckout(ws.id, body.sessionId) : undefined
    const subscriptionId = bought ?? current.stripeSubscriptionId
    if (subscriptionId) applied = await workspaceBilling.applySubscription(ws.id, subscriptionId)
  } catch (err) {
    if (err instanceof NotSaved) throw err
    console.error('[billing] sync failed', err)
    return refuse(502, 'could not read the subscription from Stripe')
  }
  if (applied && mayGrow(applied)) await acceptPendingInvitesFor(ws)
  return summaryFor(ws, role)
})

/** Stripe → Postgres. Mounted outside the session gate in index.ts with
 *  the raw body (signatures are over the exact bytes). */
export async function handleStripeWebhook(req: express.Request, res: express.Response): Promise<void> {
  if (!billing.webhookConfigured()) {
    res.status(501).json({ error: 'webhook not configured' })
    return
  }
  let event
  try {
    event = billing.parseWebhook(req.body as Buffer, req.header('stripe-signature'))
  } catch (err) {
    res.status(400).json({ error: messageOf(err, 'bad signature') })
    return
  }
  try {
    const about = billing.subscriptionOfEvent(event)
    const applied = about && (await workspaceBilling.applySubscription(about.workspaceId, about.subscriptionId))
    if (applied) {
      const { workspaceId } = about
      console.log(`[billing] ${event.type}: workspace ${workspaceId} → ${applied.status} (${applied.seats} seats)`)
      const ws = records.get(workspaceId)
      if (ws && mayGrow(applied)) await acceptPendingInvitesFor(ws)
    }
    res.json({ received: true })
  } catch (err) {
    /* a 5xx makes Stripe retry, which is what we want for a transient failure */
    reportError(err, { where: 'billing.webhook', req })
    res.status(500).json({ error: 'webhook handling failed' })
  }
}
