import { expect, it, vi } from 'vitest'
import { createCheckout, ensureCustomer } from '../server/workspaces/billing.ts'

const create = vi.hoisted(() => vi.fn(async () => ({ url: 'https://checkout.example.test' })))
const createCustomer = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ id: 'cus_new' })))
vi.mock('../server/env.ts', () => ({
  env: {
    STRIPE_SECRET_KEY: 'test',
    STRIPE_API_URL: 'https://stripe.example.test',
    STRIPE_PRICE_TEAM_MONTHLY: 'price_month',
    BETTER_AUTH_URL: 'https://app.example.test',
  },
}))
vi.mock('stripe', () => ({
  default: class {
    checkout = { sessions: { create } }
    customers = { create: createCustomer }
  },
}))

it('collects invoice details and saves the address and name on the workspace customer', async () => {
  const workspace = { id: 'ws', name: 'Team', stripeCustomerId: 'cus_team', stripeSubscriptionId: null }
  await createCheckout(workspace, 'month', 3)
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      customer: 'cus_team',
      billing_address_collection: 'required',
      tax_id_collection: { enabled: true },
      customer_update: { address: 'auto', name: 'auto' },
    }),
  )
})

it('asks Stripe for the same customer until a detail changes, and only without one on file', async () => {
  const workspace = { id: 'ws', name: 'Équipe 设计', stripeCustomerId: null, stripeSubscriptionId: null }
  const keyFor = async (ws: typeof workspace, email: string) => {
    expect(await ensureCustomer(ws, email)).toBe('cus_new')
    const [details, options] = createCustomer.mock.lastCall as [unknown, { idempotencyKey: string }]
    expect(details).toEqual({ email, name: ws.name, metadata: { workspaceId: ws.id } })
    return options.idempotencyKey
  }
  const key = await keyFor(workspace, 'owner@test.dev')
  /* it goes in a header, of at most 255 characters */
  expect(key).toMatch(/^[\w-]{1,255}$/)
  expect(await keyFor(workspace, 'owner@test.dev')).toBe(key)
  const others = [
    await keyFor({ ...workspace, id: 'ws2' }, 'owner@test.dev'),
    await keyFor({ ...workspace, name: 'Renamed' }, 'owner@test.dev'),
    await keyFor(workspace, 'new-address@test.dev'),
  ]
  expect(new Set([key, ...others]).size).toBe(4)

  createCustomer.mockClear()
  expect(await ensureCustomer({ ...workspace, stripeCustomerId: 'cus_held' }, 'owner@test.dev')).toBe('cus_held')
  expect(createCustomer).not.toHaveBeenCalled()
})
