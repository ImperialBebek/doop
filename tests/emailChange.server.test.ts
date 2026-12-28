import { SignJWT } from 'jose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, mailTo, newestMail, startServer, type Server } from './harness.ts'

/* Changing the sign-in email (server/accounts/emailChange.ts) against better-auth's
   real endpoints. No SMTP, so every mail is read back from the test outbox
   (GET /test/mail) and its link opened the way a mail client would. */

const PASSWORD = 'password12345'
/* set here rather than inherited, so a token this file signs is one the server accepts */
const SECRET = 'email-change-test-secret'
const CONFIRMED = '/settings?pane=account&email-change=confirmed'
const DONE = '/settings?pane=account&email-change=done'

let server: Server
beforeAll(async () => {
  server = await startServer({ BETTER_AUTH_SECRET: SECRET, ADMIN_EMAILS: 'boss@admin.test' })
}, 70_000)
afterAll(() => server?.stop())

async function sessionUser(client: Client): Promise<{ id: string; email: string; emailVerified: boolean } | null> {
  const body = (await (await client.get('/api/auth/get-session')).json()) as {
    user: { id: string; email: string; emailVerified: boolean }
  } | null
  return body?.user ?? null
}

function signedUp(email: string): Promise<Client> {
  return new Client(server).signUp(email, 'Ada Lovelace')
}

/** An account whose current address is proven, as every one that may change it is. */
async function verifiedAccount(email: string): Promise<Client> {
  const client = await (await signedUp(email)).verifyEmail(email)
  expect(await sessionUser(client)).toMatchObject({ email, emailVerified: true })
  return client
}

function changeEmail(client: Client, body: { newEmail: string; password?: string }) {
  return client.post('/api/auth/change-email', body)
}

async function refusalCode(res: Response): Promise<string> {
  expect(res.status).toBe(400)
  return ((await res.json()) as { code: string }).code
}

function signIn(client: Client, email: string) {
  return client.post('/api/auth/sign-in/email', { email, password: PASSWORD })
}

/** The path a signed-out link was sent to sign in for, from its redirect. */
function heldForSignIn(res: Response): string {
  expect(res.status).toBe(302)
  const location = res.headers.get('location') ?? ''
  expect(location).toMatch(/^\/auth\?redirect_to=/)
  return decodeURIComponent(location.slice('/auth?redirect_to='.length))
}

/** Asks for the change and approves it from the account: what is left is the new address's link. */
async function confirmedChange(client: Client, from: string, to: string): Promise<string> {
  const asked = await changeEmail(client, { newEmail: to, password: PASSWORD })
  expect(asked.status, await asked.text()).toBe(200)
  expect((await client.get((await newestMail(server, from)).link)).headers.get('location')).toBe(CONFIRMED)
  return (await newestMail(server, to)).link
}

describe('changing the sign-in email', () => {
  it('moves the account once the current address approves and the new one verifies, both signed in', async () => {
    const ada = await verifiedAccount('ada@old.test')
    const asked = await changeEmail(ada, { newEmail: 'ada@new.test', password: PASSWORD })
    expect(asked.status, await asked.text()).toBe(200)

    /* the current address is asked first; the new one hears nothing yet */
    const confirmation = await newestMail(server, 'ada@old.test')
    expect(confirmation.subject).toBe('Confirm your new doop sign-in email')
    expect(confirmation.text).toContain('ada@new.test')
    expect(await mailTo(server, 'ada@new.test')).toEqual([])

    /* a mail scanner opening the link on arrival has no session: it approves nothing */
    const scanner = new Client(server)
    heldForSignIn(await scanner.get(confirmation.link))
    expect(await sessionUser(scanner)).toBeNull()
    expect(await mailTo(server, 'ada@new.test')).toEqual([])

    const approved = await ada.get(confirmation.link)
    expect(approved.headers.get('location')).toBe(CONFIRMED)
    expect((await sessionUser(ada))?.email).toBe('ada@old.test')
    const verification = await newestMail(server, 'ada@new.test')
    expect(verification.subject).toBe('Verify your new doop sign-in email')
    expect(verification.text).toContain('ada@old.test')

    /* opened signed out, the link waits for a sign-in and changes nothing */
    const elsewhere = new Client(server)
    const resume = heldForSignIn(await elsewhere.get(verification.link))
    expect(resume).toMatch(/^\/api\/auth\/verify-email\?token=/)
    expect(await sessionUser(elsewhere)).toBeNull()
    expect((await sessionUser(ada))?.email).toBe('ada@old.test')

    /* signed in to the account, the held link makes the change */
    expect((await signIn(elsewhere, 'ada@old.test')).status).toBe(200)
    const finished = await elsewhere.get(resume)
    expect(finished.status).toBe(302)
    expect(finished.headers.get('location')).toBe(DONE)
    expect(await sessionUser(elsewhere)).toMatchObject({ email: 'ada@new.test', emailVerified: true })
    expect(await sessionUser(ada)).toMatchObject({ email: 'ada@new.test', emailVerified: true })

    /* the old address is told, and no longer signs in */
    const notice = (await mailTo(server, 'ada@old.test')).at(-1)
    expect(notice?.subject).toBe('Your doop sign-in email changed')
    expect(notice?.text).toContain('ada@new.test')
    expect((await signIn(new Client(server), 'ada@new.test')).status).toBe(200)
    expect((await signIn(new Client(server), 'ada@old.test')).status).toBe(401)

    /* the link has done its work */
    expect((await elsewhere.get(resume)).headers.get('location')).toBe(`${DONE}&error=INVALID_TOKEN`)
  })

  it('asks for the password, and changes nothing without the right one', async () => {
    const grace = await verifiedAccount('grace@old.test')
    const before = (await mailTo(server, 'grace@old.test')).length
    for (const password of [undefined, 'not-the-password']) {
      expect(await refusalCode(await changeEmail(grace, { newEmail: 'grace@new.test', password }))).toBe(
        'INVALID_PASSWORD',
      )
    }
    expect(await mailTo(server, 'grace@old.test')).toHaveLength(before)
    expect(await mailTo(server, 'grace@new.test')).toEqual([])
  })

  it('needs a session', async () => {
    const res = await changeEmail(new Client(server), { newEmail: 'nobody@new.test', password: PASSWORD })
    expect(res.status).toBe(401)
  })

  it('verifies the current address first: an unproven one may be a typo or a stranger’s', async () => {
    const unproven = await signedUp('margaret@exmaple.test')
    const res = await changeEmail(unproven, { newEmail: 'margaret@example.test', password: PASSWORD })
    expect(await refusalCode(res)).toBe('EMAIL_NOT_VERIFIED')
    expect(await mailTo(server, 'margaret@exmaple.test')).toEqual([])
    expect(await mailTo(server, 'margaret@example.test')).toEqual([])
  })

  it('refuses its own address and one another account signs in with', async () => {
    const linus = await verifiedAccount('linus@old.test')
    expect(await refusalCode(await changeEmail(linus, { newEmail: 'LINUS@old.test', password: PASSWORD }))).toBe(
      'EMAIL_IS_SAME',
    )
    await signedUp('taken@new.test')
    expect(await refusalCode(await changeEmail(linus, { newEmail: 'TAKEN@new.test', password: PASSWORD }))).toBe(
      'EMAIL_IN_USE',
    )
    expect(await mailTo(server, 'linus@old.test')).toHaveLength(1) // its own verification only
  })

  it('finishes only for the account that asked: a stranger signed in to their own is refused', async () => {
    /* the attack: move your own account onto someone else's address and get
       them to open the "verify" mail, landing them in your account */
    const requester = await verifiedAccount('requester@old.test')
    const link = await confirmedChange(requester, 'requester@old.test', 'stranger@new.test')
    const stranger = await signedUp('stranger-own@new.test')
    const opened = await stranger.get(link)
    expect(opened.headers.get('location')).toBe(`${DONE}&error=INVALID_USER`)
    expect((await sessionUser(requester))?.email).toBe('requester@old.test')
    expect((await sessionUser(stranger))?.email).toBe('stranger-own@new.test')
  })

  it('refuses when the new address was taken after the change was asked for', async () => {
    const barbara = await verifiedAccount('barbara@old.test')
    const link = await confirmedChange(barbara, 'barbara@old.test', 'barbara@new.test')
    await signedUp('barbara@new.test')
    expect((await barbara.get(link)).headers.get('location')).toBe(`${DONE}&error=EMAIL_IN_USE`)
    expect((await sessionUser(barbara))?.email).toBe('barbara@old.test')
  })

  it('never completes in an admin’s view-as session', async () => {
    const hedy = await verifiedAccount('hedy@old.test')
    const link = await confirmedChange(hedy, 'hedy@old.test', 'hedy@new.test')
    const admin = await signedUp('boss@admin.test')
    const viewed = await admin.post('/api/auth/admin/impersonate-user', { userId: (await sessionUser(hedy))?.id })
    expect(viewed.status, await viewed.text()).toBe(200)
    expect((await sessionUser(admin))?.email).toBe('hedy@old.test')

    expect((await admin.get(link)).headers.get('location')).toBe(`${DONE}&error=VIEWING_AS`)
    expect((await sessionUser(hedy))?.email).toBe('hedy@old.test')
  })

  it("never takes better-auth's one-link change, which would skip verifying the new address", async () => {
    const katherine = await verifiedAccount('katherine@old.test')
    /* the shape better-auth mints for it */
    const token = await new SignJWT({ email: 'katherine@old.test', updateTo: 'katherine@new.test' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET))
    const opened = await katherine.get(`/api/auth/verify-email?token=${token}&callbackURL=%2F`)
    expect(opened.headers.get('location')).toBe(`${DONE}&error=INVALID_TOKEN`)
    expect((await sessionUser(katherine))?.email).toBe('katherine@old.test')
  })

  it('says so on /api/me, where the account pane reads whether a change is possible', async () => {
    const me = (await (await (await signedUp('me@old.test')).get('/api/me')).json()) as { emailChange: boolean }
    expect(me.emailChange).toBe(true) // no SMTP, but not production: the links are in the log
  })
})
