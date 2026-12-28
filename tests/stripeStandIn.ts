import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import Stripe from 'stripe'
import type { Server } from './harness.ts'

const SECRET_KEY = 'sk_test_doop_fake'
const WEBHOOK_SECRET = 'whsec_test_doop'

/**
 * Stripe's API on this machine, for a server started with its `env`: the calls server/workspaces/billing.ts
 * makes, answered from the subscriptions a test puts in and the customers made here. A subscription it was not given is a 404, as Stripe answers one it does not know.
 */
export interface StripeStandIn {
  /** what makes a server sell plans through it */
  env: Record<string, string>
  subscriptions: Map<string, StandInSubscription>
  customers: { id: string; name: string; email: string }[]
  /** the Checkout Sessions opened, oldest first */
  checkouts: { id: string; status: 'open' | 'expired'; customer: string; quantity: number }[]
  /** while true, every call is refused the way a declined card is */
  refuses: boolean
  /** while true, no subscription can be cancelled */
  refusesCancelling: boolean
  /** Leaves calls unanswered until the function it returns is called; `held` counts them. */
  hold(): () => void
  held: number
  stop(): void
}

interface StandInSubscription {
  workspaceId: string
  status: string
  quantity: number
  customer?: string
  /** epoch seconds */
  created?: number
  periodEnd?: number
}

type Answer = [status: number, body: unknown]

const refusal = (status: number, error: Record<string, string>): Answer => [status, { error }]

export async function startStripe(): Promise<StripeStandIn> {
  /* what each idempotency key was first used for: Stripe gives a repeat the first answer, and
     refuses the key once it comes with other details */
  const keys = new Map<string, { form: string; answer: Answer }>()
  let released = Promise.resolve()

  function answer(route: string, form: URLSearchParams): Answer {
    if (stripe.refuses) return refusal(402, { type: 'card_error', message: 'Your card was declined.' })
    const [, kind = '', id = ''] = /^\w+ \/v1\/(\w+)\/?(.*)$/.exec(route) ?? []
    /* cs_<subscription> is the Checkout Session that subscription was bought in */
    const known = stripe.subscriptions.get(id.replace(/^(si|cs)_|^sessions\/cs_/, ''))
    if (route === 'POST /v1/customers') {
      const customer = {
        id: `cus_${stripe.customers.length + 1}`,
        name: form.get('name') ?? '',
        email: form.get('email') ?? '',
      }
      stripe.customers.push(customer)
      return [200, { object: 'customer', ...customer }]
    }
    if (route === 'POST /v1/checkout/sessions') {
      const id = `cs_opened_${stripe.checkouts.length + 1}`
      stripe.checkouts.push({
        id,
        status: 'open',
        customer: form.get('customer') ?? '',
        quantity: Number(form.get('line_items[0][quantity]')),
      })
      return [200, { id, object: 'checkout.session', url: 'https://checkout.example.test' }]
    }
    if (route === 'GET /v1/checkout/sessions') {
      if (!stripe.customers.some(({ id }) => id === form.get('customer')))
        return refusal(400, { type: 'invalid_request_error', code: 'resource_missing', message: 'No such customer' })
      const asked = stripe.checkouts.filter(
        ({ customer, status }) => customer === form.get('customer') && status === form.get('status'),
      )
      return [200, { object: 'list', has_more: false, data: asked }]
    }
    const closing = stripe.checkouts.find((checkout) => route === `POST /v1/checkout/sessions/${checkout.id}/expire`)
    if (closing) {
      closing.status = 'expired'
      return [200, { object: 'checkout.session', ...closing }]
    }
    if (route === 'POST /v1/billing_portal/sessions')
      return [200, { object: 'billing_portal.session', url: `https://portal.example.test/${form.get('customer')}` }]
    if (!known) return refusal(404, { type: 'invalid_request_error', code: 'resource_missing', message: `No ${id}` })
    if (kind === 'checkout') {
      const { workspaceId } = known
      const session = { id, object: 'checkout.session', subscription: id.replace('sessions/cs_', '') }
      return [200, { ...session, metadata: { workspaceId } }]
    }
    if (kind === 'subscription_items') {
      known.quantity = Number(form.get('quantity'))
      return [200, { id, object: 'subscription_item', quantity: known.quantity }]
    }
    if (route.startsWith('DELETE')) {
      if (stripe.refusesCancelling) return refusal(500, { type: 'api_error', message: 'Try again later.' })
      known.status = 'canceled'
    }
    return [200, subscriptionObject(id, known)]
  }

  const server = createServer((req, res) => {
    void readForm(req).then(async (form) => {
      stripe.held++
      await released
      stripe.held--
      const key = req.headers['idempotency-key']
      const used = typeof key === 'string' ? keys.get(key) : undefined
      if (used && used.form !== form.toString())
        return send(res, refusal(400, { type: 'idempotency_error', message: 'Keys can only be used once' }))
      const url = new URL(req.url ?? '/', 'http://stripe.test')
      const reply =
        used?.answer ?? answer(`${req.method} ${url.pathname}`, req.method === 'GET' ? url.searchParams : form)
      if (typeof key === 'string') keys.set(key, { form: form.toString(), answer: reply })
      send(res, reply)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const stripe: StripeStandIn = {
    env: {
      STRIPE_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      STRIPE_SECRET_KEY: SECRET_KEY,
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_PRICE_TEAM_MONTHLY: 'price_month',
      STRIPE_PRICE_TEAM_YEARLY: 'price_year',
    },
    subscriptions: new Map(),
    customers: [],
    checkouts: [],
    refuses: false,
    refusesCancelling: false,
    held: 0,
    hold() {
      let release = () => {}
      released = new Promise((resolve) => (release = resolve))
      return release
    },
    stop: () => void server.close(),
  }
  return stripe
}

export interface SubscriptionNews {
  workspaceId: string
  status: string
  seats?: number
  periodEnd?: number
  subId?: string
}

type EventArgs = [id: string, type: string, created: number, sub: SubscriptionNews]

/** Stripe changes a subscription, and sends the server the event that says so. */
export function changeSubscription(stripe: StripeStandIn, server: Server, ...event: EventArgs): Promise<Response> {
  const [, , created, { subId = 'sub_test_1', seats = 0, ...state }] = event
  const bought = stripe.subscriptions.get(subId)?.created ?? created
  stripe.subscriptions.set(subId, { ...state, quantity: seats, created: bought })
  return sendSubscriptionEvent(server, ...event)
}

/** The event on its own: one that arrives when the subscription has moved on. */
export function sendSubscriptionEvent(server: Server, ...[id, type, created, sub]: EventArgs): Promise<Response> {
  const object = subscriptionObject(sub.subId ?? 'sub_test_1', { ...sub, quantity: sub.seats ?? 0 })
  return sendEvent(server, { id, type, created, data: { object } })
}

/** Send the server's webhook an event, signed as Stripe signs it. */
function sendEvent(server: Server, event: Record<string, unknown>): Promise<Response> {
  const payload = JSON.stringify({ object: 'event', ...event })
  const signature = new Stripe(SECRET_KEY).webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET })
  return fetch(`${server.base}/stripe/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': signature },
    body: payload,
  })
}

/** A subscription as Stripe's API and its events carry one. */
function subscriptionObject(id: string, sub: StandInSubscription) {
  const item = {
    id: `si_${id}`,
    object: 'subscription_item',
    quantity: sub.quantity,
    current_period_end: sub.periodEnd,
    price: { id: 'price_month', object: 'price', recurring: { interval: 'month' } },
  }
  return {
    id,
    object: 'subscription',
    created: sub.created ?? 0,
    status: sub.status,
    customer: sub.customer ?? 'cus_test_1',
    cancel_at_period_end: false,
    metadata: { workspaceId: sub.workspaceId },
    items: { object: 'list', data: sub.quantity ? [item] : [] },
  }
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = ''
  for await (const chunk of req) body += String(chunk)
  return new URLSearchParams(body)
}

function send(res: ServerResponse, [status, body]: Answer) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}
