import type { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { beforeEach, expect, it, vi } from 'vitest'
import { readBillings, reportMissingKey } from '../server/workspaces/workspaceBilling.ts'

const database = vi.hoisted(() => ({ client: undefined as unknown as PGlite }))
const reportError = vi.hoisted(() => vi.fn())
vi.mock('../server/ops/errorReports.ts', () => ({ reportError }))
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  database.client = await migratedPglite()
  return { db: drizzle(database.client, { schema }) }
})

const sql = (text: string) => database.client.exec(text)

beforeEach(() => sql('truncate workspaces, stripe_customers, stripe_subscriptions, workspace_subscriptions'))

it('reads what the workspace rows said once migration 0091 has copied them', async () => {
  const paid = `'team', 'year', 5, 4, 900, true`
  await sql(`insert into workspaces (id, status, stripe_customer_id, stripe_subscription_id,
      plan, interval, seats, seats_bought, current_period_end, cancel_at_period_end, name, owner_id, created_at, updated_at)
    select *, 'Acme', 'ada', 1, 50 from (values
      ('live', 'active', 'cus_1', 'sub_1', ${paid}),
      ('late', 'past_due', 'cus_2', 'sub_2', ${paid}),
      ('ended', 'canceled', 'cus_3', 'sub_3', ${paid}),
      ('unpaid', 'inactive', 'cus_4', 'sub_4', ${paid}),
      ('opened-checkout', 'inactive', 'cus_5', null, null, null, 0, 1, null, false),
      ('free', 'inactive', null, null, null, null, 0, 1, null, false),
      ('by-hand', 'active', null, null, 'team', null, 0, 1, null, false)) old`)
  const migration = readFileSync(new URL('../server/db/migrations/0091_stripe_tables.sql', import.meta.url), 'utf8')
  for (const statement of migration.split('--> statement-breakpoint'))
    if (/^INSERT/m.test(statement)) await sql(statement)

  const before = { memberCount: 0, interval: 'year', seats: 5, seatsBought: 4, currentPeriodEnd: 900 }
  const paying = { ...before, plan: 'team', cancelAtPeriodEnd: true }
  const nothing = { memberCount: 0, plan: null, interval: null, seats: 0, seatsBought: 1, currentPeriodEnd: null }
  const free = { ...nothing, status: 'inactive', stripeSubscriptionId: null, cancelAtPeriodEnd: false }
  const ids = ['live', 'late', 'ended', 'unpaid', 'opened-checkout', 'free', 'by-hand', 'gone']
  expect(Object.fromEntries(await readBillings(ids))).toEqual({
    live: { ...paying, status: 'active', stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' },
    late: { ...paying, status: 'past_due', stripeCustomerId: 'cus_2', stripeSubscriptionId: 'sub_2' },
    ended: { ...paying, status: 'canceled', stripeCustomerId: 'cus_3', stripeSubscriptionId: 'sub_3' },
    unpaid: { ...paying, status: 'inactive', stripeCustomerId: 'cus_4', stripeSubscriptionId: 'sub_4' },
    'opened-checkout': { ...free, stripeCustomerId: 'cus_5' },
    free: { ...free, stripeCustomerId: null },
    'by-hand': { ...free, plan: 'team', status: 'active', stripeCustomerId: null },
  })
})

it('goes by the live plan of several, and by one on Stripe before one given by hand', async () => {
  await sql(`insert into workspaces (id, name, owner_id, created_at, updated_at) values ('w', 'Acme', 'ada', 1, 1)`)
  const onStripe = (id: string, status: string, at: number) =>
    sql(`insert into stripe_subscriptions (id, status, quantity) values ('${id}', '${status}', 1);
      insert into workspace_subscriptions (workspace_id, plan, stripe_subscription_id, created_at)
      values ('w', 'team', '${id}', ${at})`)
  const now = async () => {
    const { status, stripeSubscriptionId } = (await readBillings(['w'])).get('w')!
    return [status, stripeSubscriptionId]
  }
  await onStripe('sub_ended', 'canceled', 2)
  await onStripe('sub_ended_first', 'canceled', 1)
  expect(await now()).toEqual(['canceled', 'sub_ended'])
  await sql(`insert into workspace_subscriptions (workspace_id, plan, created_at) values ('w', 'team', 0)`)
  expect(await now()).toEqual(['active', null])
  await onStripe('sub_live', 'unpaid', 0)
  expect(await now()).toEqual(['past_due', 'sub_live'])
})

it('reports a server without a Stripe key only while somebody pays through Stripe', async () => {
  await reportMissingKey()
  await sql(`insert into stripe_subscriptions (id, status, quantity) values ('sub_1', 'canceled', 1)`)
  await reportMissingKey()
  expect(reportError).not.toHaveBeenCalled()
  await sql(`update stripe_subscriptions set status = 'active'`)
  await reportMissingKey()
  expect(reportError).toHaveBeenCalledOnce()
})
