import { reportError } from '../ops/errorReports.ts'
import { env } from '../env.ts'
import express from 'express'
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from '../db/index.ts'
import * as writes from '../db/writes/lifecycle.ts'
import * as t from '../db/schema.ts'
import * as authSchema from '../db/auth-schema.ts'
import { store } from '../canvas/store.ts'
import { afterCommit, recordUndo } from '../db/writes/journal.ts'
import { revokeActorAccess } from '../canvas/actor/actorFrames.ts'
import * as billing from './billing.ts'
import { mailerConfigured, sendMail } from '../ops/mailer.ts'
import { dropWorkspaceFonts } from '../assets/fontLibrary.ts'
import { dropWorkspaceAgents } from './customAgents.ts'
import { dropWorkspaceSkills } from './skills.ts'
import { notifyUsers } from '../http/userEvents.ts'
import * as folders from './folders.ts'
import { accessWrite, pendingActorRevoke, workspaceCanvasIds } from './accessReads.ts'
import { mustSave, NotSaved } from '../db/writes/notSaved.ts'
import { countWorkspaceCanvases } from '../canvas/canvasRows.ts'
import { avatarUrl } from '../../shared/avatar.ts'
import { billedSeats, isBillingInterval, isWorkspaceActive, parseSeats } from '../../shared/billing.ts'
import type { BillingInterval, WorkspaceStatus } from '../../shared/billing.ts'
import { isLibraryPublishPolicy, isLinkSharingPolicy, isWorkspaceRole } from '../../shared/types.ts'
import { DEFAULT_FRAME_STATUSES, parseFrameStatuses, type FrameStatus } from '../../shared/frameStatuses.ts'
import {
  isApprovalPolicy,
  isPersonalCanvasPolicy,
  type ApprovalPolicy,
  type PersonalCanvasPolicy,
} from '../../shared/folders.ts'
import type {
  LibraryPublishPolicy,
  LinkSharingPolicy,
  WorkspaceDetail,
  WorkspaceInvite,
  WorkspaceMember,
  WorkspaceRole,
  WorkspaceSummary,
} from '../../shared/types.ts'

/**
 * Shared workspaces: the org-level home for canvases. A member opens every
 * canvas on its top level and what its folders let them (server/workspaces/folders.ts;
 * the gate is server/workspaces/access.ts), so the membership index lives in memory next
 * to the canvases (canAccessCanvas runs on every request and every MCP call)
 * and is written through to the database the way the store does it.
 *
 * Paid: with Stripe configured (server/workspaces/billing.ts) a workspace must hold a
 * live per-seat subscription before it can GROW — create canvases, invite,
 * take canvases in. Its existing canvases stay reachable whatever the
 * subscription does; a lapsed card never locks a team out of its work.
 * Without Stripe every workspace is active.
 */

export interface WorkspaceRecord {
  id: string
  name: string
  ownerId: string
  status: WorkspaceStatus
  plan: 'team' | null
  interval: BillingInterval | null
  seats: number
  /** seats the owner chose; billing never drops below them */
  seatsBought: number
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
  billingEventAt: number | null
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

interface Membership {
  role: WorkspaceRole
  addedAt: number
}

const records = new Map<string, WorkspaceRecord>()
/** workspaceId -> userId -> membership */
const members = new Map<string, Map<string, Membership>>()

const ORIGIN = env.BETTER_AUTH_URL

/* a write that changes nothing of who may open what (a name, a library or personal-canvas
   policy), written through and not awaited; access writes (`accessWrite`) and billing's
   (`changeBilling`) are awaited */
function swallow(p: Promise<unknown>) {
  writes.swallow(p, 'workspaces.write')
}

export async function hydrateWorkspaces(): Promise<void> {
  const [rows, memberRows] = await Promise.all([db.select().from(t.workspaces), db.select().from(t.workspaceMembers)])
  records.clear()
  members.clear()
  for (const r of rows) {
    records.set(r.id, {
      id: r.id,
      name: r.name,
      ownerId: r.ownerId,
      status: r.status as WorkspaceStatus,
      plan: r.plan === 'team' ? 'team' : null,
      interval: isBillingInterval(r.interval) ? r.interval : null,
      seats: r.seats,
      seatsBought: r.seatsBought,
      stripeCustomerId: r.stripeCustomerId,
      stripeSubscriptionId: r.stripeSubscriptionId,
      currentPeriodEnd: r.currentPeriodEnd,
      cancelAtPeriodEnd: r.cancelAtPeriodEnd,
      billingEventAt: r.billingEventAt,
      libraryPublish: r.libraryPublish === 'admins' ? 'admins' : 'everyone',
      linkSharing: r.linkSharing === 'off' ? 'off' : 'allowed',
      frameStatuses: storedStatuses(r.frameStatuses),
      approvals: r.approvals === 'approvers' ? 'approvers' : 'editors',
      personalCanvases: r.personalCanvases === 'off' ? 'off' : 'allowed',
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    })
  }
  for (const m of memberRows) {
    if (!records.has(m.workspaceId) || !isWorkspaceRole(m.role)) continue
    membersOf(m.workspaceId).set(m.userId, { role: m.role, addedAt: m.addedAt })
  }
}

/** A stored list read back; one that no longer parses (hand-edited) is the defaults. */
function storedStatuses(raw: unknown): FrameStatus[] | null {
  if (raw == null) return null
  const parsed = parseFrameStatuses(raw)
  return typeof parsed === 'string' ? null : parsed
}

function membersOf(workspaceId: string): Map<string, Membership> {
  let map = members.get(workspaceId)
  if (!map) members.set(workspaceId, (map = new Map()))
  return map
}

/* ---- reads ---- */

export function getWorkspace(id: string): WorkspaceRecord | undefined {
  return records.get(id)
}

export function isWorkspaceMember(workspaceId: string, userId: string | undefined): boolean {
  return !!userId && !!members.get(workspaceId)?.has(userId)
}

function roleOf(workspaceId: string, userId: string | undefined): WorkspaceRole | undefined {
  return userId ? members.get(workspaceId)?.get(userId)?.role : undefined
}

const RANK: Record<WorkspaceRole, number> = { member: 0, admin: 1, owner: 2 }

export function hasRole(workspaceId: string, userId: string | undefined, atLeast: WorkspaceRole): boolean {
  const role = roleOf(workspaceId, userId)
  return !!role && RANK[role] >= RANK[atLeast]
}

/** Every member of a workspace — the people a workspace canvas is shared with. */
export function workspaceMemberIds(workspaceId: string): string[] {
  return [...(members.get(workspaceId)?.keys() ?? [])]
}

export function workspaceIdsFor(userId: string): string[] {
  const ids: string[] = []
  for (const [id, map] of members) if (map.has(userId)) ids.push(id)
  return ids
}

/** Where a canvas this person makes without naming a workspace goes: their
 *  personal space (null), unless a workspace they are in keeps every canvas
 *  ('off'). Two such workspaces leave it to them to say which. */
export function personalCanvasHome(userId: string): { workspaceId: string } | null | 'ambiguous' {
  const homes = workspaceIdsFor(userId).filter((id) => records.get(id)?.personalCanvases === 'off')
  if (homes.length > 1) return 'ambiguous'
  return homes[0] ? { workspaceId: homes[0] } : null
}

/** May members grow this workspace right now? */
export function isActive(ws: Pick<WorkspaceRecord, 'status'>): boolean {
  return !billing.billingEnabled() || isWorkspaceActive(ws.status)
}

/** 'team' when the user belongs to at least one live paid workspace. */
export function planFor(userId: string): 'free' | 'team' {
  if (!billing.billingEnabled()) return 'free'
  for (const id of workspaceIdsFor(userId)) {
    const ws = records.get(id)
    if (ws && isWorkspaceActive(ws.status)) return 'team'
  }
  return 'free'
}

/** The summary, with its canvas count read from Postgres. */
async function summaryFor(ws: WorkspaceRecord, viewerId: string): Promise<WorkspaceSummary> {
  const counts = await countWorkspaceCanvases([ws.id])
  return summaryWith(ws, viewerId, counts.get(ws.id) ?? 0)
}

function summaryWith(ws: WorkspaceRecord, viewerId: string, canvasCount: number): WorkspaceSummary {
  return {
    id: ws.id,
    name: ws.name,
    ownerId: ws.ownerId,
    role: roleOf(ws.id, viewerId) ?? 'member',
    status: ws.status,
    active: isActive(ws),
    plan: ws.plan,
    interval: ws.interval,
    seats: ws.seats,
    seatsBought: ws.seatsBought,
    memberCount: members.get(ws.id)?.size ?? 0,
    canvasCount,
    ...(ws.currentPeriodEnd ? { currentPeriodEnd: ws.currentPeriodEnd } : {}),
    cancelAtPeriodEnd: ws.cancelAtPeriodEnd,
    libraryPublish: ws.libraryPublish,
    linkSharing: ws.linkSharing,
    frameStatuses: frameStatusesOf(ws.id),
    frameStatusesCustom: !!ws.frameStatuses,
    approvals: ws.approvals,
    personalCanvases: ws.personalCanvases,
    createdAt: ws.createdAt,
    updatedAt: ws.updatedAt,
  }
}

/** May this person publish to (or withdraw from) the workspace's component
 *  library, as far as the workspace's setting goes? Editing the library canvas
 *  is the caller's check. A workspace that is gone restricts nothing. */
export function mayPublishLibrary(workspaceId: string, userId: string | undefined): boolean {
  const ws = records.get(workspaceId)
  if (!ws || ws.libraryPublish === 'everyone') return true
  return hasRole(workspaceId, userId, 'admin')
}

/** May canvases in this workspace be shared beyond the team (a share link for
 *  anyone, a Community listing)? A personal canvas (no workspace) and a
 *  workspace that is gone restrict nothing. */
export function linkSharingAllowed(workspaceId: string | undefined): boolean {
  if (!workspaceId) return true
  return records.get(workspaceId)?.linkSharing !== 'off'
}

/** The frame statuses of a workspace, or the defaults for a personal canvas
 *  (no workspace) and a workspace that has not changed them. */
export function frameStatusesOf(workspaceId: string | undefined | null): FrameStatus[] {
  const own = workspaceId ? records.get(workspaceId)?.frameStatuses : null
  return [...(own ?? DEFAULT_FRAME_STATUSES)]
}

/** Every workspace on the instance, for the admin's default-workspace pick. */
export function listAll(): { id: string; name: string; memberCount: number }[] {
  return [...records.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((ws) => ({ id: ws.id, name: ws.name, memberCount: members.get(ws.id)?.size ?? 0 }))
}

async function listFor(userId: string): Promise<WorkspaceSummary[]> {
  const list = workspaceIdsFor(userId)
    .map((id) => records.get(id))
    .filter((ws): ws is WorkspaceRecord => !!ws)
    .sort((a, b) => a.createdAt - b.createdAt)
  const counts = await countWorkspaceCanvases(list.map((ws) => ws.id))
  return list.map((ws) => summaryWith(ws, userId, counts.get(ws.id) ?? 0))
}

/* ---- writes ---- */

async function createWorkspace(name: string, ownerId: string): Promise<WorkspaceRecord> {
  const now = Date.now()
  const ws: WorkspaceRecord = {
    id: nanoid(10),
    name,
    ownerId,
    status: 'inactive',
    plan: null,
    interval: null,
    seats: 0,
    seatsBought: 1,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    billingEventAt: null,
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
  membersOf(ws.id).set(ownerId, { role: 'owner', addedAt: now })
  return ws
}

function renameWorkspace(id: string, name: string): WorkspaceRecord | undefined {
  const ws = records.get(id)
  if (!ws) return undefined
  ws.name = name
  ws.updatedAt = Date.now()
  swallow(db.update(t.workspaces).set({ name, updatedAt: ws.updatedAt }).where(eq(t.workspaces.id, id)))
  return ws
}

function setLibraryPublish(id: string, policy: LibraryPublishPolicy): WorkspaceRecord | undefined {
  const ws = records.get(id)
  if (!ws) return undefined
  ws.libraryPublish = policy
  ws.updatedAt = Date.now()
  swallow(
    db
      .update(t.workspaces)
      .set({ libraryPublish: policy === 'admins' ? 'admins' : null, updatedAt: ws.updatedAt })
      .where(eq(t.workspaces.id, id)),
  )
  return ws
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
function setFrameStatuses(id: string, statuses: FrameStatus[] | null): WorkspaceRecord | undefined {
  const ws = records.get(id)
  if (!ws) return undefined
  const before = { frameStatuses: ws.frameStatuses, updatedAt: ws.updatedAt }
  ws.frameStatuses = statuses
  ws.updatedAt = Date.now()
  recordUndo(() => Object.assign(ws, before))
  const updatedAt = ws.updatedAt
  afterCommit(() => {
    swallow(db.update(t.workspaces).set({ frameStatuses: statuses, updatedAt }).where(eq(t.workspaces.id, id)))
    statusesChanged(id)
  })
  return ws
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

/** Let the workspace's members keep personal canvases, or file every new one
 *  here. Canvases already in someone's personal space stay where they are. */
function setPersonalCanvases(id: string, policy: PersonalCanvasPolicy): WorkspaceRecord | undefined {
  const ws = records.get(id)
  if (!ws) return undefined
  const before = { personalCanvases: ws.personalCanvases, updatedAt: ws.updatedAt }
  ws.personalCanvases = policy
  ws.updatedAt = Date.now()
  recordUndo(() => Object.assign(ws, before))
  const updatedAt = ws.updatedAt
  afterCommit(() =>
    swallow(
      db
        .update(t.workspaces)
        .set({ personalCanvases: policy === 'off' ? 'off' : null, updatedAt })
        .where(eq(t.workspaces.id, id)),
    ),
  )
  return ws
}

/** Tear a workspace down: its canvases return to their owners' personal
 *  spaces (nothing is deleted), its subscription is canceled on Stripe. */
async function deleteWorkspace(id: string): Promise<void> {
  const ws = records.get(id)
  if (!ws) return
  if (billing.billingEnabled()) await billing.cancelSubscription(ws)
  /* stored before memory changes: its canvases go back to their owners' personal spaces */
  const moved = await accessWrite(
    db.transaction(async (tx) => {
      /* the workspace's row first, then its canvases': the order every access write takes them
         in (server/db/persist.ts `writeCanvasAccess`), so the two never wait on each other */
      await tx.select({ id: t.workspaces.id }).from(t.workspaces).where(eq(t.workspaces.id, id)).for('update')
      const rows = await tx
        .update(t.canvases)
        .set({ workspaceId: null, folderId: null, pendingActorRevoke: pendingActorRevoke() })
        .where(eq(t.canvases.workspaceId, id))
        .returning({ id: t.canvases.id, token: t.canvases.pendingActorRevoke })
      await tx.delete(t.workspaceMembers).where(eq(t.workspaceMembers.workspaceId, id))
      await tx.delete(t.workspaceInvites).where(eq(t.workspaceInvites.workspaceId, id))
      await tx.delete(t.workspaces).where(eq(t.workspaces.id, id))
      return rows
    }),
  )
  records.delete(id)
  const former = [...(members.get(id)?.keys() ?? [])]
  members.delete(id)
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

/* ---- billing fields: decided from Postgres, stored before anything answers ---- */

const BILLING_COLUMNS = {
  status: t.workspaces.status,
  seats: t.workspaces.seats,
  seatsBought: t.workspaces.seatsBought,
  stripeCustomerId: t.workspaces.stripeCustomerId,
  stripeSubscriptionId: t.workspaces.stripeSubscriptionId,
  billingEventAt: t.workspaces.billingEventAt,
}

type BillingFields = Pick<WorkspaceRecord, keyof typeof BILLING_COLUMNS>
type BillingChange = Partial<
  billing.SubscriptionPatch & Pick<WorkspaceRecord, 'seatsBought' | 'billingEventAt' | 'updatedAt'>
>

/** The workspace with the billing fields Postgres holds: what a checkout, the portal, a sync and a
 *  seat change decide from. Undefined once its row is gone. */
async function readBilling(ws: WorkspaceRecord): Promise<WorkspaceRecord | undefined> {
  const row = await billingFields(ws.id)
  return row && { ...ws, ...row }
}

async function billingFields(id: string): Promise<BillingFields | undefined> {
  const [row] = await db.select(BILLING_COLUMNS).from(t.workspaces).where(eq(t.workspaces.id, id))
  return row as BillingFields | undefined
}

const billingWrites = new Map<string, Promise<unknown>>()

/** Change a workspace's billing fields: `decide` gets them as the locked row holds them and says
 *  what to change, or undefined for nothing. Resolves once Postgres has it, with the fields as they
 *  were and the change made (undefined without a row); rejects with `NotSaved`, nothing changed.
 *
 *  The rest of the app reads these fields from `records`, so the record takes the same change once
 *  it is stored. One write at a time per workspace: two finishing together could otherwise reach
 *  the record in the opposite order. Never wait for Stripe in here: the row is locked. */
function changeBilling<Change extends BillingChange>(
  id: string,
  decide: (row: BillingFields) => Change | undefined,
): Promise<{ before: BillingFields; change: Change | undefined } | undefined> {
  const write = async () => {
    const result = await mustSave(
      'billing.write',
      db.transaction(async (tx) => {
        const locked = tx.select(BILLING_COLUMNS).from(t.workspaces).where(eq(t.workspaces.id, id)).for('update')
        const before = (await locked)[0] as BillingFields | undefined
        if (!before) return undefined
        const change = decide(before)
        if (change) await tx.update(t.workspaces).set(change).where(eq(t.workspaces.id, id))
        return { before, change }
      }),
    )
    const ws = records.get(id)
    if (ws) Object.assign(ws, result?.change)
    return result
  }
  const next = (billingWrites.get(id) ?? Promise.resolve()).then(write, write)
  billingWrites.set(id, next)
  return next
}

const hasLiveSubscription = (row: BillingFields) => !!row.stripeSubscriptionId && isWorkspaceActive(row.status)

/** Mirror a Stripe subscription onto the row, and answer with what landed there. The one place a
 *  subscription lands: the webhook and the post-checkout sync both come here with its id, and what
 *  counts is what Stripe answers for it now, so events may arrive late or in any order.
 *
 *  Single: a workspace may end up with two subscriptions (two checkouts completed). The live one is
 *  kept, and of two live ones the one bought last; the other is cancelled so nobody is billed twice.
 *
 *  Rejects when Stripe or Postgres refuses any of it, and doing it again finishes the job: the webhook
 *  must not acknowledge the event then, or Stripe would never send it again. That is why the other
 *  subscription is cancelled first: once the row is written, nothing leads back to it. */
function applySubscription(id: string, subscriptionId: string): Promise<billing.SubscriptionPatch | undefined> {
  return onBillingChain(id, async () => {
    /* the row first: what another server stores from here on makes Stripe's answer below an old one */
    const row = await billingFields(id)
    const reported = row && (await billing.readSubscription(subscriptionId))
    if (!reported || (reported.workspaceId && reported.workspaceId !== id)) return undefined
    const onFile =
      row.stripeSubscriptionId && row.stripeSubscriptionId !== reported.id
        ? await billing.readSubscription(row.stripeSubscriptionId)
        : null
    if (onFile) {
      const [live, fileLive] = [isActive(reported.patch), isActive(onFile.patch)]
      const replaces = live === fileLive ? reported.createdAt > onFile.createdAt : live
      if (live && fileLive) await cancelDuplicate(id, replaces ? onFile.id : reported.id)
      if (!replaces) return undefined
    }
    const stored = await changeBilling(id, (now) => {
      if (now.billingEventAt !== row.billingEventAt) throw new Error('another server stored a subscription meanwhile')
      const at = Date.now()
      /* always past the last one, whatever the clocks say: a repeat would hide this write */
      const billingEventAt = Math.max(Math.floor(at / 1000), (now.billingEventAt ?? 0) + 1)
      return { ...reported.patch, billingEventAt, updatedAt: at }
    })
    return stored?.change
  })
}

async function cancelDuplicate(id: string, subscriptionId: string): Promise<void> {
  console.warn(`[billing] workspace ${id} has two live subscriptions; cancelling ${subscriptionId}`)
  await billing.cancelSubscriptionById(subscriptionId)
}

/** Keep Stripe's quantity at the seats bought or the member count, whichever
 *  is larger (`billedSeats`), in the background:
 *  seat changes must never make the invite itself fail. One chain per
 *  workspace, and the count is read when the update runs, not when it was
 *  queued — so a burst of adds and removes settles on the real number
 *  instead of whichever request finished last. */
function reconcileSeats(ws: WorkspaceRecord): void {
  onBillingChain(ws.id, () => syncSeatsNow(ws)).catch((err: unknown) =>
    console.error(`[billing] seat sync failed for workspace ${ws.id}`, err),
  )
}

const billingChains = new Map<string, Promise<unknown>>()

/** Run work that asks Stripe and then writes the row, after whatever this workspace already has
 *  queued: whole, so what Stripe said last is what the row says last. Rejects with the work's error. */
function onBillingChain<T>(id: string, work: () => Promise<T>): Promise<T> {
  const result = (billingChains.get(id) ?? Promise.resolve()).then(work, work)
  billingChains.set(id, result)
  return result
}

const seatsToBill = (ws: WorkspaceRecord) => billedSeats(ws.seatsBought, members.get(ws.id)?.size ?? 0)

/** Tell Stripe the quantity this workspace should be billed for now. */
async function syncSeatsNow(ws: WorkspaceRecord): Promise<void> {
  if (!billing.billingEnabled()) return
  const current = await readBilling(ws)
  if (!current?.stripeSubscriptionId) return // deleted while queued, or never paid
  const seats = seatsToBill(current)
  await billing.syncSeats(current, seats)
  if (current.seats !== seats) await changeBilling(ws.id, () => ({ seats }))
}

/** The owner's seat choice; false when Stripe refused it. Stripe is asked first and the row written
 *  second, so a refusal leaves nothing to put back. When the row is what fails, Stripe gets its old
 *  quantity back. Should that fail too, or the process die between the two, Stripe bills the new
 *  number and the row holds the old one until the owner tries again or the next seat sync, which
 *  sets Stripe to what the row says. */
async function chooseSeats(ws: WorkspaceRecord, seatsBought: number): Promise<boolean> {
  const before = await readBilling(ws)
  if (!before) return true // deleted meanwhile
  const seats = seatsToBill({ ...before, seatsBought })
  let billedBefore: number | undefined
  try {
    billedBefore = await billing.syncSeats(before, seats)
  } catch (err) {
    console.error(`[billing] Stripe refused ${seats} seats for workspace ${ws.id}`, err)
    return false
  }
  try {
    await changeBilling(ws.id, () => (before.stripeSubscriptionId ? { seatsBought, seats } : { seatsBought }))
  } catch (error) {
    if (billedBefore !== undefined)
      await billing
        .syncSeats(before, billedBefore)
        .catch((err: unknown) => reportError(err, { where: 'billing.seats_put_back' }))
    throw error
  }
  return true
}

/** Stored before it answers, like every access write (`accessWrite`). */
export async function addMember(
  workspaceId: string,
  userId: string,
  role: WorkspaceRole,
  addedBy: string,
): Promise<boolean> {
  const ws = records.get(workspaceId)
  if (!ws) return false
  if (membersOf(workspaceId).has(userId)) return false
  const addedAt = Date.now()
  await accessWrite(
    db.insert(t.workspaceMembers).values({ workspaceId, userId, role, addedBy, addedAt }).onConflictDoNothing(),
  )
  const map = membersOf(workspaceId)
  if (map.has(userId)) return false
  map.set(userId, { role, addedAt })
  reconcileSeats(ws)
  /* someone already in one of its rooms (by a link, an invite) is decided again with the new role,
     and the members' dashboards (the new one's included) refetch */
  folders.accessChanged(workspaceId)
  return true
}

/** A new account joins the instance's default workspace (Admin → Sign-in)
 *  as a member. Nothing to do without one, with one that cannot grow
 *  (billing), or for someone already in it. Called from sign-up and verification, which go on when
 *  the membership could not be stored: they are left out, as for an inactive workspace. */
export async function joinDefaultWorkspace(userId: string, workspaceId: string | null): Promise<boolean> {
  if (!workspaceId) return false
  const ws = records.get(workspaceId)
  if (!ws) return false
  if (!isActive(ws)) {
    console.warn(`[workspaces] default workspace ${ws.name} is inactive — ${userId} not added`)
    return false
  }
  return addMember(workspaceId, userId, 'member', ws.ownerId).catch((error: unknown) => {
    console.error(`[workspaces] ${userId} could not join the default workspace ${ws.name}`, error)
    return false
  })
}

/** Stored before it answers: access reads the role from the database. */
async function setRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<boolean> {
  const entry = members.get(workspaceId)?.get(userId)
  if (!entry) return false
  await accessWrite(
    db
      .update(t.workspaceMembers)
      .set({ role })
      .where(and(eq(t.workspaceMembers.workspaceId, workspaceId), eq(t.workspaceMembers.userId, userId))),
  )
  entry.role = role
  /* an admin sees every folder; a member only theirs */
  folders.accessChanged(workspaceId)
  return true
}

/** Unlike an add or a role change, a revocation is durable before it
 *  answers: one that only reached memory would quietly come back at the
 *  next restart, with the member's access to every workspace canvas. */
export async function removeMember(workspaceId: string, userId: string): Promise<boolean> {
  const ws = records.get(workspaceId)
  const map = members.get(workspaceId)
  if (!ws || !map?.has(userId)) return false
  await folders.dropMember(workspaceId, userId)
  map.delete(userId)
  /* Recheck open rooms and close the workspace's actor sockets. */
  folders.accessChanged(workspaceId)
  reconcileSeats(ws)
  notifyUsers([userId], { type: 'canvases' })
  return true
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
  const rows = await db.select().from(t.workspaceInvites).where(eq(t.workspaceInvites.workspaceId, workspaceId))
  const inviterIds = [...new Set(rows.map((r) => r.invitedBy))]
  const names = await userRows(inviterIds)
  return rows
    .map((r) => ({
      id: r.id,
      email: r.email,
      role: isWorkspaceRole(r.role) ? r.role : 'member',
      invitedByName: names.get(r.invitedBy)?.name ?? 'someone',
      createdAt: r.createdAt,
    }))
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** Invites can only be honoured for an address someone has proven they
 *  own. With a mailer that is email verification; without one nobody can
 *  ever verify, so in production such invites are refused up front (the
 *  same line ADMIN_EMAILS draws) and local development takes the address
 *  at face value. */
function unknownEmailInvitesAllowed(): boolean {
  return mailerConfigured || !env.isProduction
}

/** Turn an invite into a membership: the member row and the invite's
 *  deletion land in one transaction, so a failed write leaves the invite
 *  to retry rather than a person with neither access nor an invite. */
async function acceptInvite(
  ws: WorkspaceRecord,
  userId: string,
  invite: { id: string; role: string; invitedBy: string },
): Promise<void> {
  const role: WorkspaceRole = isWorkspaceRole(invite.role) ? invite.role : 'member'
  const addedAt = Date.now()
  await accessWrite(
    db.transaction(async (tx) => {
      await tx
        .insert(t.workspaceMembers)
        .values({ workspaceId: ws.id, userId, role, addedBy: invite.invitedBy, addedAt })
        .onConflictDoNothing()
      await tx.delete(t.workspaceInvites).where(eq(t.workspaceInvites.id, invite.id))
    }),
  )
  const map = membersOf(ws.id)
  if (!map.has(userId)) {
    map.set(userId, { role, addedAt })
    reconcileSeats(ws)
    folders.accessChanged(ws.id)
  }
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
    if (!isActive(ws)) continue
    await acceptInvite(ws, userId, invite)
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
    if (invite) await acceptInvite(ws, u.id, invite)
  }
}

async function userRows(ids: string[]) {
  const rows = ids.length
    ? await db
        .select({
          id: authSchema.user.id,
          name: authSchema.user.name,
          email: authSchema.user.email,
          image: authSchema.user.image,
        })
        .from(authSchema.user)
        .where(inArray(authSchema.user.id, ids))
    : []
  return new Map(rows.map((r) => [r.id, r]))
}

async function listMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const map = members.get(workspaceId) ?? new Map<string, Membership>()
  const users = await userRows([...map.keys()])
  return [...map]
    .map(([userId, m]) => ({
      userId,
      name: users.get(userId)?.name ?? 'Unknown',
      email: users.get(userId)?.email ?? '',
      image: avatarUrl(users.get(userId)?.image),
      role: m.role,
      addedAt: m.addedAt,
    }))
    .sort((a, b) => RANK[b.role] - RANK[a.role] || a.addedAt - b.addedAt)
}

async function detailFor(ws: WorkspaceRecord, viewerId: string): Promise<WorkspaceDetail> {
  const admin = hasRole(ws.id, viewerId, 'admin')
  const [memberList, invites] = await Promise.all([listMembers(ws.id), admin ? listInvites(ws.id) : []])
  return {
    ...(await summaryFor(ws, viewerId)),
    members: memberList,
    invites,
    billing: { enabled: billing.billingEnabled(), portal: !!ws.stripeCustomerId },
  }
}

/* ------------------------------------------------------------------ */
/* Routes: /api/workspaces (behind the session gate in index.ts)       */
/* ------------------------------------------------------------------ */

export const workspacesRouter = express.Router()

/** 402 with a stable error code — every client surface turns this into the
 *  upgrade modal for that workspace. */
export function planRequired(res: express.Response, ws: WorkspaceRecord) {
  return res.status(402).json({
    error: 'workspace_plan_required',
    workspaceId: ws.id,
    message: `"${ws.name}" needs a Team plan before it can grow`,
  })
}

export function requireWorkspace(
  req: express.Request,
  res: express.Response,
  id: string,
  atLeast: WorkspaceRole = 'member',
) {
  const ws = records.get(id)
  if (!ws || !isWorkspaceMember(id, req.user!.id)) {
    /* 404 for non-members: a workspace's existence is its members' business */
    res.status(404).json({ error: 'workspace not found' })
    return null
  }
  if (!hasRole(id, req.user!.id, atLeast)) {
    res.status(403).json({ error: `only workspace ${atLeast === 'owner' ? 'owners' : 'admins'} can do that` })
    return null
  }
  return ws
}

workspacesRouter.get('/', async (req, res) => {
  res.json({ workspaces: await listFor(req.user!.id), billing: { enabled: billing.billingEnabled() } })
})

workspacesRouter.post('/', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : ''
  if (!name) return res.status(400).json({ error: 'name required' })
  const ws = await createWorkspace(name, req.user!.id)
  res.json(await summaryFor(ws, req.user!.id))
})

workspacesRouter.get('/:id', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  res.json(await detailFor(ws, req.user!.id))
})

workspacesRouter.patch('/:id', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  /* a name, the library's publish setting, link sharing, or any of them */
  const policy: unknown = req.body?.libraryPublish
  if (policy !== undefined && !isLibraryPublishPolicy(policy))
    return res.status(400).json({ error: 'libraryPublish must be everyone or admins' })
  const linkSharing: unknown = req.body?.linkSharing
  if (linkSharing !== undefined && !isLinkSharingPolicy(linkSharing))
    return res.status(400).json({ error: 'linkSharing must be allowed or off' })
  const approvals: unknown = req.body?.approvals
  if (approvals !== undefined && !isApprovalPolicy(approvals))
    return res.status(400).json({ error: 'approvals must be editors or approvers' })
  const personalCanvases: unknown = req.body?.personalCanvases
  if (personalCanvases !== undefined && !isPersonalCanvasPolicy(personalCanvases))
    return res.status(400).json({ error: 'personalCanvases must be allowed or off' })
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 80) : ''
  if (
    !name &&
    policy === undefined &&
    linkSharing === undefined &&
    approvals === undefined &&
    personalCanvases === undefined
  )
    return res.status(400).json({ error: 'name required' })
  if (name) renameWorkspace(ws.id, name)
  if (policy !== undefined) setLibraryPublish(ws.id, policy)
  try {
    /* stored whenever asked for, even when the server's copy already says so: access reads the
       database, which may say otherwise */
    if (linkSharing !== undefined) await setLinkSharing(ws.id, linkSharing)
    if (approvals !== undefined) await setApprovals(ws.id, approvals)
  } catch (err) {
    reportError(err, { where: 'workspaces.sharing_policy', req })
    return res.status(500).json({ error: 'could not change the workspace’s sharing — try again' })
  }
  if (personalCanvases !== undefined && personalCanvases !== ws.personalCanvases)
    setPersonalCanvases(ws.id, personalCanvases)
  res.json(await summaryFor(ws, req.user!.id))
})

/* The workspace's frame statuses: { statuses } replaces the list, { statuses:
   null } goes back to the defaults. Admins only. */
workspacesRouter.put('/:id/frame-statuses', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const raw: unknown = req.body?.statuses
  const statuses = raw === null ? null : parseFrameStatuses(raw)
  if (typeof statuses === 'string') return res.status(400).json({ error: statuses })
  setFrameStatuses(ws.id, statuses)
  res.json(await summaryFor(ws, req.user!.id))
})

workspacesRouter.delete('/:id', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'owner')
  if (!ws) return
  try {
    await deleteWorkspace(ws.id)
    res.json({ ok: true })
  } catch (err) {
    reportError(err, { where: 'workspaces.delete', req })
    res.status(500).json({ error: 'could not delete the workspace — try again' })
  }
})

/* ---- members ---- */

workspacesRouter.post('/:id/members', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  if (!isActive(ws)) return planRequired(res, ws)
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
  if (!email || !email.includes('@')) return res.status(400).json({ error: 'a valid email is required' })
  const role: WorkspaceRole = req.body?.role === 'admin' ? 'admin' : 'member'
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
    if (!(await addMember(ws.id, row.id, role, req.user!.id)))
      return res.status(400).json({ error: 'already a member' })
    const member: WorkspaceMember = {
      userId: row.id,
      name: row.name,
      email: row.email,
      image: avatarUrl(row.image),
      role,
      addedAt: Date.now(),
    }
    return res.json({ member })
  }
  if (!unknownEmailInvitesAllowed())
    return res.status(404).json({ error: 'no doop account with that email — ask them to sign up first' })
  const invite = await createInvite(ws.id, email, role, req.user!.id)
  if (mailerConfigured) {
    sendMail({
      to: email,
      subject: `${req.user!.name} invited you to "${ws.name}" on doop`,
      text: `${req.user!.name} invited you to the "${ws.name}" workspace on doop.\n\nCreate an account with this email address and you'll be in:\n\n${ORIGIN}/\n`,
    }).catch((err) => console.error('[workspaces] invite email failed', err))
  }
  const pending: WorkspaceInvite = {
    id: invite.id,
    email,
    role,
    invitedByName: req.user!.name,
    createdAt: invite.createdAt,
  }
  res.json({ invite: pending, emailed: mailerConfigured })
})

workspacesRouter.patch('/:id/members/:userId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  const role = req.body?.role
  if (role !== 'admin' && role !== 'member') return res.status(400).json({ error: 'role must be admin or member' })
  if (req.params.userId === ws.ownerId) return res.status(400).json({ error: 'the owner keeps the owner role' })
  try {
    if (!(await setRole(ws.id, req.params.userId, role))) return res.status(404).json({ error: 'not a member' })
  } catch (err) {
    reportError(err, { where: 'workspaces.set_role', req })
    return res.status(500).json({ error: 'could not change the role — try again' })
  }
  res.json({ ok: true })
})

workspacesRouter.delete('/:id/members/:userId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id)
  if (!ws) return
  const target = req.params.userId
  const self = target === req.user!.id
  if (!self && !hasRole(ws.id, req.user!.id, 'admin'))
    return res.status(403).json({ error: 'only workspace admins can remove people' })
  if (target === ws.ownerId)
    return res
      .status(400)
      .json({ error: self ? 'delete the workspace instead of leaving it' : 'the owner cannot be removed' })
  try {
    if (!(await removeMember(ws.id, target))) return res.status(404).json({ error: 'not a member' })
  } catch (err) {
    reportError(err, { where: 'workspaces.remove_member', req })
    return res.status(500).json({ error: 'could not remove the member' })
  }
  res.json({ ok: true })
})

workspacesRouter.delete('/:id/invites/:inviteId', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  await db
    .delete(t.workspaceInvites)
    .where(and(eq(t.workspaceInvites.workspaceId, ws.id), eq(t.workspaceInvites.id, req.params.inviteId)))
  res.json({ ok: true })
})

/* ---- billing: hosted Stripe pages, and the mirror ---- */

/* The owner pays: the Stripe customer is theirs, and only they can start or
   manage a subscription. Admins run the people list; the bill is not theirs
   to move under their own name. */
workspacesRouter.post('/:id/billing/checkout', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'owner')
  if (!ws) return
  if (!billing.billingEnabled()) return res.status(400).json({ error: 'billing is not configured on this server' })
  const interval = req.body?.interval
  if (!isBillingInterval(interval)) return res.status(400).json({ error: 'interval must be month or year' })
  const asked = req.body?.seats === undefined ? undefined : parseSeats(req.body.seats)
  if (asked === null) return res.status(400).json({ error: 'seats must be a whole number from 1 to 500' })
  const current = await readBilling(ws)
  if (!current) return res.status(404).json({ error: 'workspace not found' })
  /* one subscription per workspace: a second checkout would bill twice
     while only the last one is on file */
  if (hasLiveSubscription(current))
    return res.status(409).json({ error: 'this workspace already has a plan — change it from the billing portal' })
  try {
    /* the customer and the seats are stored before Checkout opens. Of two checkouts at once both
       may ask for a customer: Stripe gives them the same one, and the row keeps the first */
    const created = await billing.ensureCustomer(current, req.user!.email)
    const saved = await changeBilling(ws.id, (row) => ({
      stripeCustomerId: row.stripeCustomerId ?? created,
      seatsBought: asked ?? row.seatsBought,
    }))
    if (!saved?.change) return res.status(404).json({ error: 'workspace not found' })
    const paying = { ...current, ...saved.change }
    res.json({ url: await billing.createCheckout(paying, interval, seatsToBill(paying)) })
  } catch (err) {
    if (err instanceof NotSaved) throw err
    console.error('[billing] checkout failed', err)
    res.status(502).json({ error: err instanceof Error ? err.message : 'could not start checkout' })
  }
})

/* The seats the owner pays for. Fewer than the people in the workspace is
   allowed: the bill follows the people then, and freed seats are not kept.
   Answered once Stripe and the row have the new number; when either refuses
   it, both keep the old one (`chooseSeats`), so the page shows the bill
   Stripe is charging. */
workspacesRouter.put('/:id/billing/seats', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'owner')
  if (!ws) return
  if (!billing.billingEnabled()) return res.status(400).json({ error: 'billing is not configured on this server' })
  const seats = parseSeats(req.body?.seats)
  if (seats === null) return res.status(400).json({ error: 'seats must be a whole number from 1 to 500' })
  if (!(await onBillingChain(ws.id, () => chooseSeats(ws, seats))))
    return res.status(502).json({ error: 'Stripe did not take the seat change — nothing was changed, try again' })
  res.json(await summaryFor(ws, req.user!.id))
})

workspacesRouter.post('/:id/billing/portal', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'owner')
  if (!ws) return
  if (!billing.billingEnabled()) return res.status(400).json({ error: 'billing is not configured on this server' })
  const stripeCustomerId = (await readBilling(ws))?.stripeCustomerId
  if (!stripeCustomerId) return res.status(400).json({ error: 'no billing account yet — choose a plan first' })
  try {
    res.json({ url: await billing.createPortal({ ...ws, stripeCustomerId }) })
  } catch (err) {
    console.error('[billing] portal failed', err)
    res.status(502).json({ error: 'could not open the billing portal' })
  }
})

/* The browser is back from Checkout: pull the subscription now rather than
   wait for the webhook, so the workspace unlocks on the page they land on. */
workspacesRouter.post('/:id/billing/sync', async (req, res) => {
  const ws = requireWorkspace(req, res, req.params.id, 'admin')
  if (!ws) return
  if (!billing.billingEnabled()) return res.json(await summaryFor(ws, req.user!.id))
  const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined
  const current = await readBilling(ws)
  if (!current) return res.status(404).json({ error: 'workspace not found' })
  let applied: billing.SubscriptionPatch | undefined
  try {
    const bought = sessionId ? await billing.subscriptionOfCheckout(current, sessionId) : undefined
    const subscriptionId = bought ?? current.stripeSubscriptionId
    if (subscriptionId) applied = await applySubscription(ws.id, subscriptionId)
  } catch (err) {
    if (err instanceof NotSaved) throw err
    console.error('[billing] sync failed', err)
    return res.status(502).json({ error: 'could not read the subscription from Stripe' })
  }
  if (applied && isActive(applied)) await acceptPendingInvitesFor(ws)
  res.json(await summaryFor(ws, req.user!.id))
})

/** Stripe → workspace row. Mounted outside the session gate in index.ts with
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
    res.status(400).json({ error: err instanceof Error ? err.message : 'bad signature' })
    return
  }
  try {
    const about = billing.subscriptionOfEvent(event)
    const applied = about && (await applySubscription(about.workspaceId, about.subscriptionId))
    if (applied) {
      const { workspaceId } = about
      console.log(`[billing] ${event.type}: workspace ${workspaceId} → ${applied.status} (${applied.seats} seats)`)
      const ws = records.get(workspaceId)
      if (ws && isActive(applied)) await acceptPendingInvitesFor(ws)
    }
    res.json({ received: true })
  } catch (err) {
    /* a 5xx makes Stripe retry, which is what we want for a transient failure */
    reportError(err, { where: 'billing.webhook', req })
    res.status(500).json({ error: 'webhook handling failed' })
  }
}
