import { createHash } from 'node:crypto'
import { env } from '../env.ts'
import express from 'express'
import { routesOn, signedIn } from '../http/apiRoute.ts'
import Stripe from 'stripe'
import { PLANS, isBillingInterval, workspaceStatusFrom } from '../../shared/billing.ts'
import type { BillingInterval, WorkspaceStatus } from '../../shared/billing.ts'

/**
 * The Stripe seam. Everything that talks to Stripe lives here; everything
 * that decides what a subscription MEANS lives in server/workspaces/workspaces.ts.
 *
 * Off by default: without STRIPE_SECRET_KEY there is nothing to buy and
 * every workspace is active — the self-hosting default. With it, a
 * workspace is a Stripe subscription (per seat, monthly or yearly) and the
 * workspace row mirrors that subscription. Two things write the mirror:
 * the webhook (the durable path) and the post-checkout sync the browser
 * asks for when it lands back from Stripe (so local development works
 * without a tunnel). Both only say which subscription to look at; what
 * lands in the row is what Stripe answers for it then (readSubscription).
 */

const SECRET_KEY = env.STRIPE_SECRET_KEY
const WEBHOOK_SECRET = env.STRIPE_WEBHOOK_SECRET
const PRICES: Record<BillingInterval, string | undefined> = {
  month: env.STRIPE_PRICE_TEAM_MONTHLY,
  year: env.STRIPE_PRICE_TEAM_YEARLY,
}
const ORIGIN = env.BETTER_AUTH_URL

export function billingEnabled(): boolean {
  return !!SECRET_KEY
}

let client: Stripe | null = null
function stripe(): Stripe {
  if (!SECRET_KEY) throw new Error('billing is not configured on this server')
  return (client ??= new Stripe(SECRET_KEY, stripeHost()))
}

/** Where STRIPE_API_URL says Stripe's API is (a test's stand-in, a proxy). */
function stripeHost(): Pick<Stripe.StripeConfig, 'protocol' | 'host' | 'port'> {
  const { protocol, hostname, port } = new URL(env.STRIPE_API_URL)
  const http = protocol === 'http:'
  return { protocol: http ? 'http' : 'https', host: hostname, port: port || (http ? 80 : 443) }
}

/** Boot-time sanity: a key without prices can bill nothing. */
export function reportBillingConfig(): void {
  if (!SECRET_KEY) return
  const missing = (Object.keys(PRICES) as BillingInterval[]).filter((k) => !PRICES[k])
  if (missing.length) {
    console.warn(
      `[billing] STRIPE_SECRET_KEY is set but STRIPE_PRICE_TEAM_${missing.map((m) => m.toUpperCase() + 'LY').join(' / STRIPE_PRICE_TEAM_')} is not — checkout for that interval will fail. Run \`node scripts/stripe-setup.mjs\` to create the prices.`,
    )
  }
  if (!WEBHOOK_SECRET) {
    console.warn('[billing] STRIPE_WEBHOOK_SECRET is not set — subscription changes made in Stripe will not sync back')
  }
}

/** What the workspace row learns from a subscription. */
export interface SubscriptionPatch {
  status: WorkspaceStatus
  plan: 'team' | null
  interval: BillingInterval | null
  seats: number
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
  currentPeriodEnd: number | null
  cancelAtPeriodEnd: boolean
}

/** A subscription as Stripe has it now. */
interface CurrentSubscription {
  id: string
  /** undefined for one made by hand in Stripe's dashboard */
  workspaceId: string | undefined
  /** when it was bought (epoch s) */
  createdAt: number
  patch: SubscriptionPatch
}

function subscriptionPatch(sub: Stripe.Subscription): SubscriptionPatch {
  const item = sub.items.data[0]
  const interval = item?.price.recurring?.interval
  /* current_period_end moved from the subscription to its items in the
     2025-03-31 API; read whichever this account's version sends */
  const periodEnd =
    item?.current_period_end ?? (sub as unknown as { current_period_end?: number }).current_period_end ?? null
  return {
    status: workspaceStatusFrom(sub.status),
    plan: 'team',
    interval: isBillingInterval(interval) ? interval : null,
    seats: item?.quantity ?? 0,
    stripeCustomerId: typeof sub.customer === 'string' ? sub.customer : sub.customer.id,
    stripeSubscriptionId: sub.id,
    currentPeriodEnd: periodEnd ? periodEnd * 1000 : null,
    cancelAtPeriodEnd: sub.cancel_at_period_end,
  }
}

interface BillableWorkspace {
  id: string
  name: string
  stripeCustomerId: string | null
  stripeSubscriptionId: string | null
}

/** One Stripe customer per workspace, created the first time it is needed. Asked again before the
 *  first answer was stored (a write that failed, two checkouts at once), Stripe returns the same
 *  customer: the idempotency key says it is the same request. The key covers every detail sent,
 *  since Stripe refuses one that comes back with others, and is a hash because it travels in a
 *  header, where a name may not fit. */
export async function ensureCustomer(ws: BillableWorkspace, email: string): Promise<string> {
  if (ws.stripeCustomerId) return ws.stripeCustomerId
  const details = createHash('sha256').update(JSON.stringify([ws.id, email, ws.name]))
  const customer = await stripe().customers.create(
    { email, name: ws.name, metadata: { workspaceId: ws.id } },
    { idempotencyKey: `doop-customer-${details.digest('hex')}` },
  )
  return customer.id
}

/** A Checkout Session for a per-seat Team subscription. The workspace id
 *  rides in the subscription's metadata, which is how the webhook finds the
 *  row again for every later event. */
export async function createCheckout(
  ws: BillableWorkspace & { stripeCustomerId: string },
  interval: BillingInterval,
  seats: number,
): Promise<string> {
  const price = PRICES[interval]
  if (!price) throw new Error(`no Stripe price configured for ${interval}ly billing`)
  const session = await stripe().checkout.sessions.create({
    mode: 'subscription',
    customer: ws.stripeCustomerId,
    line_items: [{ price, quantity: Math.max(1, seats) }],
    subscription_data: { metadata: { workspaceId: ws.id } },
    metadata: { workspaceId: ws.id },
    allow_promotion_codes: true,
    /* invoices need who is paying: the billing address always, a VAT or
       other tax id when the buyer is a business. Both are saved onto the
       customer (Stripe requires customer_update for an existing customer),
       so later invoices and the portal carry them too. */
    billing_address_collection: 'required',
    tax_id_collection: { enabled: true },
    customer_update: { address: 'auto', name: 'auto' },
    success_url: `${ORIGIN}/w/${ws.id}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${ORIGIN}/w/${ws.id}?checkout=canceled`,
  })
  if (!session.url) throw new Error('Stripe returned no checkout URL')
  return session.url
}

/** The Stripe-hosted billing portal: cards, invoices, cancel, switch interval. */
export async function createPortal(ws: BillableWorkspace & { stripeCustomerId: string }): Promise<string> {
  const session = await stripe().billingPortal.sessions.create({
    customer: ws.stripeCustomerId,
    return_url: `${ORIGIN}/w/${ws.id}`,
  })
  return session.url
}

/** Ask Stripe for a subscription; null for one it does not know. */
export async function readSubscription(id: string): Promise<CurrentSubscription | null> {
  try {
    const sub = await stripe().subscriptions.retrieve(id)
    return {
      id: sub.id,
      workspaceId: sub.metadata?.workspaceId,
      createdAt: sub.created,
      patch: subscriptionPatch(sub),
    }
  } catch (err) {
    if (isUnknownToStripe(err)) return null
    throw err
  }
}

const isUnknownToStripe = (err: unknown) => err instanceof Stripe.errors.StripeError && err.code === 'resource_missing'

/** The subscription a checkout ended in; undefined when the session is another workspace's, which
 *  proves nothing about this one. */
export async function subscriptionOfCheckout(ws: BillableWorkspace, sessionId: string): Promise<string | undefined> {
  const session = await stripe().checkout.sessions.retrieve(sessionId)
  return session.metadata?.workspaceId === ws.id ? idOf(session.subscription) : undefined
}

const idOf = (object: string | { id: string } | null) => (typeof object === 'string' ? object : object?.id)

/** Keep the billed quantity equal to the member count. An added seat is
 *  invoiced and charged at once for the rest of the period; a removed seat
 *  becomes a credit on the next invoice, so nobody gets a negative invoice
 *  per departure. Silently nothing without a live subscription — a
 *  workspace that never paid has no quantity to keep. Answers the quantity
 *  Stripe billed until now, undefined when it stays as it was. */
export async function syncSeats(ws: BillableWorkspace, seats: number): Promise<number | undefined> {
  if (!ws.stripeSubscriptionId) return
  const sub = await stripe().subscriptions.retrieve(ws.stripeSubscriptionId)
  if (sub.status === 'canceled' || sub.status === 'incomplete_expired') return
  const item = sub.items.data[0]
  if (!item || item.quantity === seats) return
  const quantity = Math.max(1, seats)
  const growing = quantity > (item.quantity ?? 0)
  await stripe().subscriptionItems.update(item.id, {
    quantity,
    proration_behavior: growing ? 'always_invoice' : 'create_prorations',
  })
  return item.quantity
}

/** Deleting a workspace ends its subscription now — nobody should keep
 *  paying for a thing that no longer exists. */
export async function cancelSubscription(ws: BillableWorkspace): Promise<void> {
  if (!ws.stripeSubscriptionId) return
  await cancelSubscriptionById(ws.stripeSubscriptionId)
}

export async function cancelSubscriptionById(id: string): Promise<void> {
  try {
    await stripe().subscriptions.cancel(id)
  } catch (err) {
    /* already gone on Stripe's side is the outcome we wanted */
    if (!isUnknownToStripe(err)) throw err
  }
}

/** Verify a webhook delivery. Throws on a bad signature; the caller answers 400. */
export function parseWebhook(rawBody: Buffer, signature: string | undefined): Stripe.Event {
  if (!WEBHOOK_SECRET) throw new Error('STRIPE_WEBHOOK_SECRET is not set')
  if (!signature) throw new Error('missing stripe-signature header')
  return stripe().webhooks.constructEvent(rawBody, signature, WEBHOOK_SECRET)
}

export function webhookConfigured(): boolean {
  return !!SECRET_KEY && !!WEBHOOK_SECRET
}

/** Which subscription an event is about, and whose it is. Not what the event says of it: Stripe
 *  does not promise to deliver events in order. */
export function subscriptionOfEvent(event: Stripe.Event): { workspaceId: string; subscriptionId: string } | null {
  switch (event.type) {
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return ofWorkspace(event.data.object.metadata, event.data.object.id)
    case 'checkout.session.completed':
      return ofWorkspace(event.data.object.metadata, idOf(event.data.object.subscription))
    default:
      return null
  }
}

/** Both the subscription and the Checkout Session carry the workspace's id (createCheckout). */
function ofWorkspace(metadata: Stripe.Metadata | null, subscriptionId: string | undefined) {
  const workspaceId = metadata?.workspaceId
  return workspaceId && subscriptionId ? { workspaceId, subscriptionId } : null
}

/* ------------------------------------------------------------------ */
/* /api/billing — the catalogue, for the pricing modal                 */
/* ------------------------------------------------------------------ */

export const billingRouter = express.Router()

routesOn(billingRouter, '/api/billing')('GET /api/billing/plans', signedIn, () => ({
  enabled: billingEnabled(),
  plans: PLANS,
  /* which intervals can actually be bought here */
  intervals: (Object.keys(PRICES) as BillingInterval[]).filter((k) => !!PRICES[k]),
}))
