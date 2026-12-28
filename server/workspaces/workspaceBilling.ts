import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { mustSave } from '../db/writes/notSaved.ts'
import { reportError } from '../ops/errorReports.ts'
import { billedSeats, isBillingInterval, isWorkspaceActive } from '../../shared/billing.ts'
import type { BillingInterval, WorkspaceStatus } from '../../shared/billing.ts'
import { forgetPeopleAccess } from './accessReads.ts'
import * as stripe from './billing.ts'

/**
 * What a workspace pays for: the billing columns of its row, which mirror its Stripe subscription
 * (server/workspaces/billing.ts). Read from Postgres each time it is asked, so nothing of it is in memory. Only which
 * libraries serve a canvas, asked in the middle of a frame write, goes by a plan read just before
 * (server/canvas/components/componentLibrary.ts).
 *
 * Without Stripe configured (the self-hosting default) there is nothing to buy: every workspace is active.
 *
 * Every change is stored before anything answers, and one that is not rejects with `NotSaved`.
 */

export interface WorkspaceBilling {
  status: WorkspaceStatus
  plan: 'team' | null
  interval: BillingInterval | null
  /** the seats Stripe bills for */
  seats: number
  /** the seats the owner chose; billing never drops below them */
  seatsBought: number
  /** the people in it, each of whom takes a seat */
  memberCount: number
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
  /** when Stripe was last asked (epoch s, always growing) */
  billingEventAt: number | null
}

/* ---- reads ---- */

/** What each of these workspaces pays for, in one query. One that is gone is left out. */
export async function readBillings(workspaceIds: readonly string[]): Promise<Map<string, WorkspaceBilling>> {
  if (!workspaceIds.length) return new Map()
  const rows = await db
    .select({
      id: t.workspaces.id,
      status: t.workspaces.status,
      plan: t.workspaces.plan,
      interval: t.workspaces.interval,
      seats: t.workspaces.seats,
      seatsBought: t.workspaces.seatsBought,
      memberCount: db.$count(t.workspaceMembers, eq(t.workspaceMembers.workspaceId, t.workspaces.id)),
      stripeCustomerId: t.workspaces.stripeCustomerId,
      stripeSubscriptionId: t.workspaces.stripeSubscriptionId,
      currentPeriodEnd: t.workspaces.currentPeriodEnd,
      cancelAtPeriodEnd: t.workspaces.cancelAtPeriodEnd,
      billingEventAt: t.workspaces.billingEventAt,
    })
    .from(t.workspaces)
    .where(inArray(t.workspaces.id, [...workspaceIds]))
  return new Map(
    rows.map(({ id, ...row }) => [
      id,
      {
        ...row,
        status: row.status as WorkspaceStatus,
        plan: row.plan === 'team' ? 'team' : null,
        interval: isBillingInterval(row.interval) ? row.interval : null,
      },
    ]),
  )
}

/** Undefined once the workspace is gone. */
export async function readBilling(workspaceId: string): Promise<WorkspaceBilling | undefined> {
  return (await readBillings([workspaceId])).get(workspaceId)
}

/** May a workspace with this status grow (take canvases and people in)? Every one may without billing. */
export function mayGrow({ status }: Pick<WorkspaceBilling, 'status'>): boolean {
  return !stripe.billingEnabled() || isWorkspaceActive(status)
}

/** May members grow this workspace right now? */
export async function workspaceActive(workspaceId: string): Promise<boolean> {
  if (!stripe.billingEnabled()) return true
  const [row] = await db
    .select({ status: t.workspaces.status })
    .from(t.workspaces)
    .where(eq(t.workspaces.id, workspaceId))
  return !!row && isWorkspaceActive(row.status as WorkspaceStatus)
}

/** 'team' when the person belongs to at least one live paid workspace. */
export async function planFor(userId: string): Promise<'free' | 'team'> {
  if (!stripe.billingEnabled()) return 'free'
  const rows = await db
    .select({ status: t.workspaces.status })
    .from(t.workspaceMembers)
    .innerJoin(t.workspaces, eq(t.workspaces.id, t.workspaceMembers.workspaceId))
    .where(eq(t.workspaceMembers.userId, userId))
  return rows.some((row) => isWorkspaceActive(row.status as WorkspaceStatus)) ? 'team' : 'free'
}

const seatsToBill = (billing: Pick<WorkspaceBilling, 'seatsBought' | 'memberCount'>) =>
  billedSeats(billing.seatsBought, billing.memberCount)

/* ---- writes ---- */

type BillingChange = Partial<typeof t.workspaces.$inferInsert>

/** Change a workspace's billing fields: `decide` gets them as the locked row holds them and says what to change.
 *  Answers with that change once Postgres has it, undefined when the workspace is gone. Never wait for Stripe in here:
 *  the row is locked. What is held of a workspace's plan is read again after it, as after a change of access. */
async function changeBilling<Change extends BillingChange>(
  workspaceId: string,
  decide: (row: typeof t.workspaces.$inferSelect) => Change,
): Promise<Change | undefined> {
  const write = db.transaction(async (tx) => {
    const [row] = await tx.select().from(t.workspaces).where(eq(t.workspaces.id, workspaceId)).for('update')
    if (!row) return undefined
    const change = decide(row)
    await tx.update(t.workspaces).set(change).where(eq(t.workspaces.id, workspaceId))
    return change
  })
  try {
    return await mustSave('billing.write', write)
  } finally {
    forgetPeopleAccess()
  }
}

const billingChains = new Map<string, Promise<unknown>>()

/** Run work that asks Stripe and then writes the row, after whatever this workspace already has queued: whole, so what
 *  Stripe said last is what the row says last. Rejects with the work's error. */
function onBillingChain<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
  const result = (billingChains.get(workspaceId) ?? Promise.resolve()).then(work, work)
  billingChains.set(workspaceId, result)
  const forget = () => {
    if (billingChains.get(workspaceId) === result) billingChains.delete(workspaceId)
  }
  result.then(forget, forget)
  return result
}

/** Mirror a Stripe subscription onto the row, and answer with what the workspace pays for then: undefined when nothing
 *  was mirrored. The one place a subscription lands: the webhook and the post-checkout sync both come here with its id,
 *  and what counts is what Stripe answers for it now, so events may arrive late or in any order.
 *
 *  Single: a workspace may end up with two subscriptions (two checkouts completed). The live one is kept, and of two
 *  live ones the one bought last; the other is cancelled so nobody is billed twice.
 *
 *  Rejects when Stripe or Postgres refuses any of it, and doing it again finishes the job: the webhook must not
 *  acknowledge the event then, or Stripe would never send it again. That is why the other subscription is cancelled
 *  first: once the row is written, nothing leads back to it. */
export function applySubscription(workspaceId: string, subscriptionId: string): Promise<WorkspaceBilling | undefined> {
  return onBillingChain(workspaceId, async () => {
    /* the row first: what another server stores from here on makes Stripe's answer below an old one */
    const row = await readBilling(workspaceId)
    const reported = row && (await stripe.readSubscription(subscriptionId))
    if (!reported || (reported.workspaceId && reported.workspaceId !== workspaceId)) return undefined
    const onFile =
      row.stripeSubscriptionId && row.stripeSubscriptionId !== reported.id
        ? await stripe.readSubscription(row.stripeSubscriptionId)
        : null
    if (onFile) {
      const [live, fileLive] = [isWorkspaceActive(reported.patch.status), isWorkspaceActive(onFile.patch.status)]
      const replaces = live === fileLive ? reported.createdAt > onFile.createdAt : live
      if (live && fileLive) await cancelDuplicate(workspaceId, replaces ? onFile.id : reported.id)
      if (!replaces) return undefined
    }
    const stored = await changeBilling(workspaceId, (now) => {
      if (now.billingEventAt !== row.billingEventAt) throw new Error('another server stored a subscription meanwhile')
      const at = Date.now()
      /* always past the last one, whatever the clocks say: a repeat would hide this write */
      const billingEventAt = Math.max(Math.floor(at / 1000), (now.billingEventAt ?? 0) + 1)
      return { ...reported.patch, billingEventAt, updatedAt: at }
    })
    return stored && { ...row, ...stored }
  })
}

async function cancelDuplicate(workspaceId: string, subscriptionId: string): Promise<void> {
  console.warn(`[billing] workspace ${workspaceId} has two live subscriptions; cancelling ${subscriptionId}`)
  await stripe.cancelSubscription(subscriptionId)
}

/** End what a workspace about to be deleted pays for: nobody should keep paying for a thing that no longer exists. */
export async function endSubscriptions(workspaceId: string): Promise<void> {
  if (!stripe.billingEnabled()) return
  const subscriptionId = (await readBilling(workspaceId))?.stripeSubscriptionId
  if (subscriptionId) await stripe.cancelSubscription(subscriptionId)
}

/** What a checkout opens with: the workspace's Stripe customer, made if it has none, and the seats to bill. Both are
 *  stored before it opens. Of two checkouts at once both may ask for a customer: Stripe gives them the same one, and
 *  the row keeps the first. Undefined when the workspace is gone. */
export async function prepareCheckout(
  workspace: { id: string; name: string },
  email: string,
  seatsChosen: number | undefined,
): Promise<{ customerId: string; seats: number } | undefined> {
  const current = await readBilling(workspace.id)
  if (!current) return undefined
  const created = current.stripeCustomerId ?? (await stripe.createCustomer(workspace, email))
  const stored = await changeBilling(workspace.id, (row) => ({
    stripeCustomerId: row.stripeCustomerId ?? created,
    seatsBought: seatsChosen ?? row.seatsBought,
  }))
  return stored && { customerId: stored.stripeCustomerId, seats: seatsToBill({ ...current, ...stored }) }
}

/** Keep Stripe's quantity at the seats bought or the member count, whichever is larger (`billedSeats`), in the
 *  background: seat changes must never make the invite itself fail. One chain per workspace, and the count is read when
 *  the update runs, not when it was queued, so a burst of adds and removes settles on the real number instead of
 *  whichever request finished last. */
export function reconcileSeats(workspaceId: string): void {
  if (!stripe.billingEnabled()) return
  onBillingChain(workspaceId, async () => {
    const current = await readBilling(workspaceId)
    if (!current?.stripeSubscriptionId) return // deleted while queued, or never paid
    const seats = seatsToBill(current)
    await stripe.syncSeats(current.stripeSubscriptionId, seats)
    if (current.seats !== seats) await changeBilling(workspaceId, () => ({ seats }))
  }).catch((err: unknown) => console.error(`[billing] seat sync failed for workspace ${workspaceId}`, err))
}

/** The owner's seat choice; false when Stripe refused it. Stripe is asked first and the row written second, so a
 *  refusal leaves nothing to put back. When the row is what fails, Stripe gets its old quantity back. Should that fail
 *  too, or the process die between the two, Stripe bills the new number and the row holds the old one until the owner
 *  tries again or the next seat sync, which sets Stripe to what the row says. */
export function chooseSeats(workspaceId: string, seatsBought: number): Promise<boolean> {
  return onBillingChain(workspaceId, async () => {
    const before = await readBilling(workspaceId)
    if (!before) return true // deleted meanwhile
    const subscriptionId = before.stripeSubscriptionId
    const seats = seatsToBill({ ...before, seatsBought })
    let billedBefore: number | undefined
    try {
      if (subscriptionId) billedBefore = await stripe.syncSeats(subscriptionId, seats)
    } catch (err) {
      console.error(`[billing] Stripe refused ${seats} seats for workspace ${workspaceId}`, err)
      return false
    }
    try {
      await changeBilling(workspaceId, () => (subscriptionId ? { seatsBought, seats } : { seatsBought }))
    } catch (error) {
      if (subscriptionId && billedBefore !== undefined)
        await stripe
          .syncSeats(subscriptionId, billedBefore)
          .catch((err: unknown) => reportError(err, { where: 'billing.seats_put_back' }))
      throw error
    }
    return true
  })
}
