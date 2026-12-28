import { asc, eq, inArray, sql } from 'drizzle-orm'
import { db, type Db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { mustSave } from '../db/writes/notSaved.ts'
import { reportError } from '../ops/errorReports.ts'
import { billedSeats, isBillingInterval, isWorkspaceActive, workspaceStatusFrom } from '../../shared/billing.ts'
import type { BillingInterval, WorkspaceStatus } from '../../shared/billing.ts'
import { forgetPeopleAccess } from './accessReads.ts'
import * as stripe from './billing.ts'

/**
 * What a workspace pays for. Read from Postgres each time it is asked, so nothing of it is in memory. Only which
 * libraries serve a canvas, asked in the middle of a frame write, goes by a plan read just before
 * (server/canvas/components/componentLibrary.ts).
 *
 * - `stripe_customers` and `stripe_subscriptions` copy what Stripe says (server/workspaces/billing.ts).
 * - `workspace_subscriptions` says which plans a workspace has: one per Stripe subscription, or one given by hand.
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
  /** null for a plan given by hand */
  stripeSubscriptionId: string | null
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
}

/* ---- reads ---- */

const itsStripeSubscription = eq(t.stripeSubscriptions.id, t.workspaceSubscriptions.stripeSubscriptionId)

/** What each of these workspaces pays for, in one query. One that is gone is left out. */
export async function readBillings(workspaceIds: readonly string[]): Promise<Map<string, WorkspaceBilling>> {
  const billings = new Map<string, WorkspaceBilling>()
  if (!workspaceIds.length) return billings
  const rows = await db
    .select({
      id: t.workspaces.id,
      seatsBought: t.workspaces.seatsBought,
      memberCount: db.$count(t.workspaceMembers, eq(t.workspaceMembers.workspaceId, t.workspaces.id)),
      stripeCustomerId: t.stripeCustomers.stripeId,
      plan: t.workspaceSubscriptions.plan,
      subscription: t.stripeSubscriptions,
    })
    .from(t.workspaces)
    .leftJoin(t.stripeCustomers, eq(t.stripeCustomers.workspaceId, t.workspaces.id))
    .leftJoin(t.workspaceSubscriptions, eq(t.workspaceSubscriptions.workspaceId, t.workspaces.id))
    .leftJoin(t.stripeSubscriptions, itsStripeSubscription)
    .where(inArray(t.workspaces.id, [...workspaceIds]))
    .orderBy(asc(t.workspaceSubscriptions.createdAt))
  for (const { id, plan, subscription, ...row } of rows) {
    const billing: WorkspaceBilling = {
      ...row,
      /* a plan without a subscription was given by hand */
      status: subscription ? workspaceStatusFrom(subscription.status) : plan ? 'active' : 'inactive',
      plan: plan === 'team' ? 'team' : null,
      interval: isBillingInterval(subscription?.interval) ? subscription.interval : null,
      seats: subscription?.quantity ?? 0,
      stripeSubscriptionId: subscription?.id ?? null,
      currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false,
    }
    const other = billings.get(id)
    if (!other || rank(billing) >= rank(other)) billings.set(id, billing)
  }
  return billings
}

/** Of a workspace's plans a live one counts, then one on Stripe, then (as they are read) the newest. */
const rank = (billing: WorkspaceBilling) =>
  (isWorkspaceActive(billing.status) ? 2 : 0) + (billing.stripeSubscriptionId ? 1 : 0)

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
  const billing = await readBilling(workspaceId)
  return !!billing && mayGrow(billing)
}

/** 'team' when the person belongs to at least one live paid workspace. */
export async function planFor(userId: string): Promise<'free' | 'team'> {
  if (!stripe.billingEnabled()) return 'free'
  const theirs = await db
    .select({ id: t.workspaceMembers.workspaceId })
    .from(t.workspaceMembers)
    .where(eq(t.workspaceMembers.userId, userId))
  const billings = await readBillings(theirs.map((row) => row.id))
  return [...billings.values()].some(mayGrow) ? 'team' : 'free'
}

const seatsToBill = (billing: Pick<WorkspaceBilling, 'seatsBought' | 'memberCount'>) =>
  billedSeats(billing.seatsBought, billing.memberCount)

/* ---- writes ---- */

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0]

/** Change what a workspace pays for, with its row locked. Nothing happens when the workspace is gone. Never wait for
 *  Stripe in here. What is held of a workspace's plan is read again after it, as after a change of access. */
async function changeBilling(workspaceId: string, change: (tx: Transaction) => Promise<unknown>): Promise<void> {
  const write = db.transaction(async (tx) => {
    const workspace = tx.select({ id: t.workspaces.id }).from(t.workspaces).where(eq(t.workspaces.id, workspaceId))
    if ((await workspace.for('update')).length) await change(tx)
  })
  try {
    await mustSave('billing.write', write)
  } finally {
    forgetPeopleAccess()
  }
}

/** Store what Stripe answered for a subscription of this workspace. */
async function storeSubscription(tx: Transaction, workspaceId: string, answer: stripe.CurrentSubscription) {
  const { row } = answer
  await tx.insert(t.stripeSubscriptions).values(row).onConflictDoUpdate({ target: t.stripeSubscriptions.id, set: row })
  await tx
    .insert(t.workspaceSubscriptions)
    .values({ workspaceId, plan: 'team', stripeSubscriptionId: row.id, createdAt: answer.boughtAt })
    .onConflictDoNothing()
  await tx
    .insert(t.stripeCustomers)
    .values({ workspaceId, stripeId: answer.customerId, createdAt: Date.now() })
    .onConflictDoUpdate({ target: t.stripeCustomers.workspaceId, set: { stripeId: answer.customerId } })
}

const storeQuantity = (tx: Transaction, subscriptionId: string, quantity: number) =>
  tx.update(t.stripeSubscriptions).set({ quantity }).where(eq(t.stripeSubscriptions.id, subscriptionId))

/** Which write each Stripe subscription of a workspace is from: Postgres's `xmin`, another after every write. Another
 *  answer than before means that another server stored one. */
async function storedVersions(from: Pick<Db, 'select'>, workspaceId: string): Promise<string> {
  const rows = await from
    .select({ version: sql<string>`${t.stripeSubscriptions}.xmin::text` })
    .from(t.workspaceSubscriptions)
    .innerJoin(t.stripeSubscriptions, itsStripeSubscription)
    .where(eq(t.workspaceSubscriptions.workspaceId, workspaceId))
    .orderBy(t.stripeSubscriptions.id)
  return rows.map((row) => row.version).join()
}

const billingChains = new Map<string, Promise<unknown>>()

/** Run work that asks Stripe and then stores the answer, after whatever this workspace already has queued: whole, so
 *  what Stripe said last is what is stored last. Rejects with the work's error. */
function onBillingChain<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
  const result = (billingChains.get(workspaceId) ?? Promise.resolve()).then(work, work)
  billingChains.set(workspaceId, result)
  const forget = () => {
    if (billingChains.get(workspaceId) === result) billingChains.delete(workspaceId)
  }
  result.then(forget, forget)
  return result
}

/** Store a Stripe subscription, and answer with what the workspace pays for then: undefined when nothing was stored. The
 *  one place a subscription lands: the webhook and the post-checkout sync both come here with its id, and what counts is
 *  what Stripe answers for it now, so events may arrive late or in any order.
 *
 *  Single: a workspace may end up with two subscriptions (two checkouts completed). Of two live ones the one bought last
 *  is kept, and the other is cancelled so nobody is billed twice.
 *
 *  Rejects when Stripe or Postgres refuses any of it, and doing it again finishes the job: the webhook must not
 *  acknowledge the event then, or Stripe would never send it again. */
export function applySubscription(workspaceId: string, subscriptionId: string): Promise<WorkspaceBilling | undefined> {
  return onBillingChain(workspaceId, async () => {
    /* what is stored first: what another server stores from here on makes Stripe's answers below old ones */
    const before = await storedVersions(db, workspaceId)
    const current = await readBilling(workspaceId)
    const reported = current && (await stripe.readSubscription(subscriptionId))
    if (!reported || (reported.workspaceId && reported.workspaceId !== workspaceId)) return undefined
    const onFile = current.stripeSubscriptionId
    const other = onFile && onFile !== subscriptionId ? await stripe.readSubscription(onFile) : null
    /* the one that counts goes last, so the customer stored is its own: a live one, else the one bought last */
    const answers = (other ? [reported, other] : [reported]).sort(
      (a, b) => Number(isLive(a)) - Number(isLive(b)) || a.boughtAt - b.boughtAt,
    )
    if (answers.length > 1 && answers.every(isLive)) await cancelDuplicate(workspaceId, answers[0]!)
    await changeBilling(workspaceId, async (tx) => {
      if ((await storedVersions(tx, workspaceId)) !== before)
        throw new Error('another server stored a subscription meanwhile')
      for (const answer of answers) await storeSubscription(tx, workspaceId, answer)
    })
    return readBilling(workspaceId)
  })
}

const isLive = ({ row }: stripe.CurrentSubscription) => isWorkspaceActive(workspaceStatusFrom(row.status))

async function cancelDuplicate(workspaceId: string, { row }: stripe.CurrentSubscription): Promise<void> {
  console.warn(`[billing] workspace ${workspaceId} has two live subscriptions; cancelling ${row.id}`)
  await stripe.cancelSubscription(row.id)
  row.status = 'canceled'
}

/** End what a workspace about to be deleted pays for: nobody should keep paying for a thing that no longer exists. */
export async function endSubscriptions(workspaceId: string): Promise<void> {
  if (!stripe.billingEnabled()) return
  /* first the pages it could still be paid on */
  const customerId = (await readBilling(workspaceId))?.stripeCustomerId
  if (customerId) await stripe.closeCheckouts(customerId)
  /* every one of them, not only the one that counts: one not paid yet could still be */
  const theirs = await db
    .select({ id: t.stripeSubscriptions.id })
    .from(t.workspaceSubscriptions)
    .innerJoin(t.stripeSubscriptions, itsStripeSubscription)
    .where(eq(t.workspaceSubscriptions.workspaceId, workspaceId))
  const ids = theirs.map((row) => row.id)
  if (!ids.length) return
  for (const id of ids) await stripe.cancelSubscription(id)
  /* the rows outlive the workspace, and no event finds them then */
  await changeBilling(workspaceId, (tx) =>
    tx.update(t.stripeSubscriptions).set({ status: 'canceled' }).where(inArray(t.stripeSubscriptions.id, ids)),
  )
}

/** What a checkout opens with: the workspace's Stripe customer, made if it has none, and the seats to bill. Both are
 *  stored before it opens. Of two checkouts at once both may ask for a customer: Stripe gives them the same one, and
 *  the row keeps the first. Undefined when the workspace is gone. */
export async function prepareCheckout(
  workspace: { id: string; name: string },
  email: string,
  seatsChosen: number | undefined,
): Promise<{ customerId: string; seats: number } | undefined> {
  const before = await readBilling(workspace.id)
  if (!before) return undefined
  const stripeId = before.stripeCustomerId ?? (await stripe.createCustomer(workspace, email))
  await changeBilling(workspace.id, async (tx) => {
    await tx
      .insert(t.stripeCustomers)
      .values({ workspaceId: workspace.id, stripeId, createdAt: Date.now() })
      .onConflictDoNothing()
    if (seatsChosen !== undefined)
      await tx.update(t.workspaces).set({ seatsBought: seatsChosen }).where(eq(t.workspaces.id, workspace.id))
  })
  const stored = await readBilling(workspace.id)
  return stored?.stripeCustomerId ? { customerId: stored.stripeCustomerId, seats: seatsToBill(stored) } : undefined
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
    const { stripeSubscriptionId } = current
    const seats = seatsToBill(current)
    await stripe.syncSeats(stripeSubscriptionId, seats)
    if (current.seats !== seats)
      await changeBilling(workspaceId, (tx) => storeQuantity(tx, stripeSubscriptionId, seats))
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
      await changeBilling(workspaceId, async (tx) => {
        await tx.update(t.workspaces).set({ seatsBought }).where(eq(t.workspaces.id, workspaceId))
        if (subscriptionId) await storeQuantity(tx, subscriptionId, seats)
      })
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

/** Without its key a server that sells plans gives them all away: reported at start. It starts all the same. */
export async function reportMissingKey(): Promise<void> {
  if (stripe.billingEnabled()) return
  const rows = await db.selectDistinct({ status: t.stripeSubscriptions.status }).from(t.stripeSubscriptions)
  if (!rows.some((row) => isWorkspaceActive(workspaceStatusFrom(row.status)))) return
  const error = new Error(
    'workspaces pay through Stripe, but STRIPE_SECRET_KEY is not set: billing is off for all of them',
  )
  reportError(error, { where: 'billing.key_missing' })
}
