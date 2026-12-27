import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import { ttf } from './fontFiles.ts'
import { changeSubscription, startStripe, type StripeStandIn } from './stripeStandIn.ts'
import { FREE_FONT_FAMILIES, FREE_UPLOAD_BYTES } from '../shared/billing.ts'

/**
 * What Pro lifts, against a server that sells plans: Free uploads stop at
 * 25 MB and a Free font library at two families, each refusal naming Pro;
 * a member of a paid workspace gets the bigger limits on their personal
 * canvases too. (Without billing nothing is limited: the font and asset
 * suites run on such a server.)
 */

let server: Server
let stripe: StripeStandIn
let owner: Client
let canvasId: string

beforeAll(async () => {
  stripe = await startStripe()
  server = await startServer(stripe.env)
  owner = await new Client(server).signUp('limits-owner@test.dev', 'Owner')
  canvasId = (await (await owner.post('/api/canvases', { name: 'Mine' })).json()).id
}, 70_000)

afterAll(async () => {
  await server?.stop()
  stripe?.stop()
})

function uploadFont(bytes: Buffer, fileName: string) {
  return owner.req('/api/fonts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(fileName) },
    body: new Uint8Array(bytes),
  })
}

/** A PNG-signed file of the given size: the type is sniffed from its first bytes. */
function png(bytes: number) {
  const buf = Buffer.alloc(bytes)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return owner.req(`/api/canvases/${canvasId}/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: new Uint8Array(buf),
  })
}

describe('the Free plan', () => {
  it('tells the app plans are on sale and the account is on Free', async () => {
    const me = await (await owner.get('/api/me')).json()
    expect(me).toMatchObject({ plan: 'free', billing: true })
    const plans = await (await owner.get('/api/billing/plans')).json()
    expect(plans.plans.map((p: { name: string }) => p.name)).toEqual(['Free', 'Pro', 'Enterprise'])
  })

  it('holds two font families, and more faces of either', async () => {
    expect(FREE_FONT_FAMILIES).toBe(2)
    const alpha = await uploadFont(ttf({ family: 'Alpha', typographic: 'false' }), 'Alpha.ttf')
    expect(alpha.status).toBe(200)
    const face = await alpha.json()
    expect(face.family).toBe('Alpha')

    const broken = await uploadFont(ttf({ family: 'false' }), 'Alpha.ttf')
    expect(broken.status).toBe(400)
    expect((await broken.json()).error).toMatch(/family name/)
    expect(await (await owner.get('/api/fonts')).json()).toEqual([face])

    expect((await uploadFont(ttf({ family: 'Beta' }), 'Beta.ttf')).status).toBe(200)
    expect((await uploadFont(ttf({ family: 'Alpha', weight: 700 }), 'Alpha-Bold.ttf')).status).toBe(200)

    const third = await uploadFont(ttf({ family: 'Gamma' }), 'Gamma.ttf')
    expect(third.status).toBe(402)
    const body = await third.json()
    expect(body.upgrade).toBe('fonts')
    expect(body.error).toMatch(/Pro/)
  })

  it('takes images up to 25 MB and says what Pro allows past that', async () => {
    expect(FREE_UPLOAD_BYTES).toBe(25 * 1024 * 1024)
    expect((await png(FREE_UPLOAD_BYTES)).status).toBe(200)
    const big = await png(FREE_UPLOAD_BYTES + 1)
    expect(big.status).toBe(400)
    expect((await big.json()).error).toContain('the limit is 25 MB on the Free plan; Pro uploads up to 100 MB')
  })
})

describe('on Pro', () => {
  beforeAll(async () => {
    const ws = await (await owner.post('/api/workspaces', { name: 'Pro Co' })).json()
    const paid = { workspaceId: ws.id, status: 'active', seats: 1 }
    const now = Math.floor(Date.now() / 1000)
    const res = await changeSubscription(stripe, server, 'evt_1', 'customer.subscription.created', now, paid)
    expect(res.status, await res.clone().text()).toBe(200)
    expect((await (await owner.get('/api/me')).json()).plan).toBe('team')
  })

  it('lifts the limits on the member’s personal canvases and library', async () => {
    expect((await png(FREE_UPLOAD_BYTES + 1024)).status).toBe(200)
    expect((await uploadFont(ttf({ family: 'Gamma' }), 'Gamma.ttf')).status).toBe(200)
  })
})
