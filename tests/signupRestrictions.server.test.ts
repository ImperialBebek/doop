import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

let server: Server
let client: Client

function signUp(email: string, name: string) {
  return client.req('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { Origin: server.base },
    body: JSON.stringify({ email, password: 'password12345', name }),
  })
}

beforeAll(async () => {
  server = await startServer({ SIGNUP_EMAIL_DOMAINS: 'jointhetroops.com, partner.test' })
  client = new Client(server)
}, 70_000)

afterAll(() => server?.stop())

describe('signup domain restrictions', () => {
  it('allows configured email domains', async () => {
    const res = await signUp('person@jointhetroops.com', 'Allowed Person')
    expect(res.status, await res.text()).toBe(200)
  })

  it('rejects other domains without creating an account', async () => {
    const email = 'outsider@example.com'
    const res = await signUp(email, 'Outsider')
    expect(res.status).toBe(400)
    expect((await res.json()).message).toContain('@jointhetroops.com')

    const exists = await client.post('/api/account-exists', { email })
    expect(await exists.json()).toEqual({ exists: false })
  })

  it('keeps a changed sign-in email inside the same domains', async () => {
    /* or a leaver could move their account off the company domain before
       the mailbox is closed (server/accounts/emailChange.ts) */
    const person = await (
      await new Client(server).signUp('mover@partner.test', 'Mover')
    ).verifyEmail('mover@partner.test')
    const outside = await person.post('/api/auth/change-email', {
      newEmail: 'mover@example.com',
      password: 'password12345',
    })
    expect(outside.status).toBe(400)
    expect(await outside.json()).toMatchObject({
      code: 'EMAIL_DOMAIN_RESTRICTED',
      domains: ['@jointhetroops.com', '@partner.test'],
    })

    /* not an address at all is a malformed one, not one on the wrong domain */
    const malformed = await person.post('/api/auth/change-email', { newEmail: 'mover', password: 'password12345' })
    expect(malformed.status).toBe(400)
    expect((await malformed.json()).code).not.toBe('EMAIL_DOMAIN_RESTRICTED')

    const inside = await person.post('/api/auth/change-email', {
      newEmail: 'mover@jointhetroops.com',
      password: 'password12345',
    })
    expect(inside.status, await inside.text()).toBe(200)
  })
})
