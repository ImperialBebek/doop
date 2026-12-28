import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { jwtVerify } from 'jose'
import { env } from '../env.ts'
import { mailerConfigured, sendMail } from '../ops/mailer.ts'
import { captureDurable } from '../ops/analytics.ts'
import { SIGN_IN_PATH } from '../../shared/signInPath.ts'
import {
  EMAIL_CHANGE_REFUSALS,
  VERIFY_EMAIL_PATH,
  emailChangeLanding,
  type EmailChangeStep,
} from '../../shared/emailChange.ts'

/**
 * Changing an account's sign-in email, on better-auth's own two-link flow
 * (`user.changeEmail` in server/accounts/auth.ts), with what that flow leaves open
 * closed here:
 *
 * - `POST /api/auth/change-email` takes the account's password beside the
 *   session, so a stolen cookie cannot start a change. Only an account with a
 *   password can make one: a Google or SSO sign-in's address is the
 *   provider's. The current address must be verified: an unproven one could
 *   be a typo or a stranger's, so it can neither approve a change nor be told
 *   of one. The new address must pass SIGNUP_EMAIL_DOMAINS, or a leaver could
 *   move their account off the company domain before the mailbox goes, and
 *   must not belong to another account (`/api/account-exists` already tells
 *   anyone that much).
 * - The current address approves first: better-auth mails it a link, and only
 *   opening that one mails the new address its link, which makes the change.
 * - Both links act only in a browser signed in to that account. Mail scanners
 *   open links on arrival, so a session-less link would approve a change
 *   nobody read. And better-auth would sign in whoever opens the second link,
 *   so someone could ask to move their own account onto a stranger's address
 *   and have the stranger, opening what reads like any "verify your email"
 *   mail, land in the requester's account, which then takes the invites sent
 *   to the stranger. Signed out, a link goes to the sign-in page and resumes
 *   after it. An admin viewing as someone never completes one.
 * - Once it is changed, the old address is told, and the PostHog person gets
 *   the new address.
 */

/* better-auth's email-verification tokens (HS256 JWTs under the auth secret)
   carry `updateTo` and one of these when they belong to an email change */
const CONFIRM_REQUEST = 'change-email-confirmation'
const VERIFY_REQUEST = 'change-email-verification'

interface EmailChange {
  from: string
  to: string
  /** `confirm`: the current address's link; `verify`: the new address's link;
   *  `legacy`: better-auth's old one-link change, which signs in whoever opens
   *  it and never verifies the new address. Nothing here mints it. */
  step: 'confirm' | 'verify' | 'legacy'
}

interface Person {
  name?: string | null
  email: string
}

/** Whether a change can be made here at all: its links need a mailbox to
 *  reach, or, in development, a developer reading them in the server log. */
export function emailChangeAvailable(): boolean {
  return mailerConfigured || !env.isProduction
}

/** The change a verification token carries: null for any other token (a
 *  sign-up's) and for one that is forged or expired. */
export async function readEmailChange(token: unknown, secret: string): Promise<EmailChange | null> {
  if (typeof token !== 'string' || !token) return null
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ['HS256'] })
    const { email, updateTo, requestType } = payload
    if (typeof email !== 'string' || typeof updateTo !== 'string') return null
    const step = requestType === CONFIRM_REQUEST ? 'confirm' : requestType === VERIFY_REQUEST ? 'verify' : 'legacy'
    return { from: email, to: updateTo, step }
  } catch {
    return null
  }
}

/** The change a successful `GET /verify-email` just made, if it made one. */
export async function completedEmailChange(request: Request | undefined): Promise<EmailChange | null> {
  if (!request) return null
  const change = await readEmailChange(new URL(request.url).searchParams.get('token'), env.BETTER_AUTH_SECRET)
  return change?.step === 'verify' ? change : null
}

/** better-auth's link with its landing set here rather than by the browser
 *  that asked, so each step lands where Settings can say what happened. */
export function withLanding(url: string, step: EmailChangeStep): string {
  const link = new URL(url)
  link.searchParams.set('callbackURL', emailChangeLanding(step))
  return link.toString()
}

function greeting(person: Person): string {
  return `Hi ${person.name || 'there'},`
}

/** To the current address: approve the change. */
export function confirmationMail(person: Person, newEmail: string, url: string) {
  return {
    to: person.email,
    subject: 'Confirm your new doop sign-in email',
    text: `${greeting(person)}\n\nSomeone signed in to your doop account asked to change its sign-in email from ${person.email} to ${newEmail}. If that was you, open this link (valid for 1 hour). You will be asked to sign in first if you are not already:\n\n${url}\n\nWe then send a link to ${newEmail}; the change is made once you open that one too.\n\nIf it wasn't you, ignore this email and nothing changes. Whoever asked knew your password, so change it in Settings → Your account.`,
  }
}

/** To the new address: finish the change, signed in to the account. */
export function verificationMail(person: Person, change: EmailChange, url: string) {
  return {
    to: change.to,
    subject: 'Verify your new doop sign-in email',
    text: `${greeting(person)}\n\nThe doop account ${change.from} asked to use ${change.to} as its sign-in email. To finish, open this link (valid for 1 hour). You will be asked to sign in to that account first if you are not already:\n\n${url}\n\nIf ${change.from} is not your account, ignore this email: this address is not added to anyone's account.`,
  }
}

/** To the old address, once the change is made. */
function changedNotice(person: Person, oldEmail: string) {
  return {
    to: oldEmail,
    subject: 'Your doop sign-in email changed',
    text: `${greeting(person)}\n\nYour doop account now signs in with ${person.email}, so ${oldEmail} no longer does.\n\nIf you didn't make this change, ${env.FEEDBACK_EMAIL ? 'reply to this email' : 'tell whoever runs this doop'} right away.`,
    replyTo: env.FEEDBACK_EMAIL,
  }
}

/** After the account moved to its new address (afterEmailVerification). Never
 *  throws: the change is already made, and must not fail on its afterthoughts. */
export function announceEmailChange(user: Person & { id: string }, oldEmail: string): void {
  sendMail(changedNotice(user, oldEmail)).catch((error: unknown) =>
    console.error('[email change] the notice to the old address failed', error),
  )
  void captureDurable(user.id, 'account_email_changed', { $set: { email: user.email } })
}

function refusal(code: string, message: string, details: Record<string, unknown> = {}): APIError {
  return new APIError('BAD_REQUEST', { code, message, ...details })
}

function jsonField(body: unknown, field: string): string | undefined {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[field] : undefined
  return typeof value === 'string' ? value : undefined
}

/** better-auth's before hooks on the two endpoints of a change. `allowedDomains`
 *  is SIGNUP_EMAIL_DOMAINS, lowercased; empty allows every domain. */
export function emailChangeGuard({ allowedDomains }: { allowedDomains: string[] }) {
  return {
    id: 'doop-email-change',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === '/change-email',
          handler: createAuthMiddleware(async (ctx) => {
            const session = await getSessionFromCtx(ctx)
            if (!session) return // the endpoint's own session check answers
            if (!emailChangeAvailable())
              throw refusal(EMAIL_CHANGE_REFUSALS.unavailable, 'This doop has no email set up to send the links.')
            const accounts = await ctx.context.internalAdapter.findAccounts(session.user.id)
            const hash = accounts.find((account) => account.providerId === 'credential' && account.password)?.password
            if (!hash)
              throw refusal(
                EMAIL_CHANGE_REFUSALS.passwordRequired,
                'This account signs in through a provider, which keeps its email address.',
              )
            if (!session.user.emailVerified)
              throw refusal(EMAIL_CHANGE_REFUSALS.notVerified, 'Verify your current email before changing it.')
            const password = jsonField(ctx.body, 'password')
            if (!password || !(await ctx.context.password.verify({ hash, password })))
              throw refusal(EMAIL_CHANGE_REFUSALS.invalidPassword, 'Invalid password')
            const newEmail = jsonField(ctx.body, 'newEmail')?.trim().toLowerCase()
            /* not an address at all: the endpoint's own validation answers */
            if (!newEmail?.includes('@')) return
            if (newEmail === session.user.email.toLowerCase())
              throw refusal(EMAIL_CHANGE_REFUSALS.sameEmail, 'That is already your sign-in email.')
            const domain = newEmail.slice(newEmail.lastIndexOf('@') + 1)
            if (allowedDomains.length && !allowedDomains.includes(domain)) {
              const domains = allowedDomains.map((allowed) => `@${allowed}`)
              throw refusal(
                EMAIL_CHANGE_REFUSALS.domainRestricted,
                `Sign-in emails here are ${domains.join(', ')} addresses.`,
                { domains },
              )
            }
            if (await ctx.context.internalAdapter.findUserByEmail(newEmail))
              throw refusal(EMAIL_CHANGE_REFUSALS.inUse, 'That email already belongs to another doop account.')
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/verify-email',
          handler: createAuthMiddleware(async (ctx) => {
            const query = (ctx.query ?? {}) as Record<string, unknown>
            const change = await readEmailChange(query.token, ctx.context.secret)
            if (!change) return // a sign-up's link, or one better-auth refuses itself
            /* the landing is ours, never the query's: an error sent to an
               address the request named would be an open redirect */
            const landing = emailChangeLanding(change.step === 'confirm' ? 'confirmed' : 'done')
            const failed = (code: string) => ctx.redirect(`${landing}&error=${code}`)
            if (change.step === 'legacy') throw failed('INVALID_TOKEN')
            const session = await getSessionFromCtx(ctx)
            if (!session) {
              const resume = `${VERIFY_EMAIL_PATH}?${new URLSearchParams({ token: query.token as string, callbackURL: landing })}`
              throw ctx.redirect(`${SIGN_IN_PATH}?redirect_to=${encodeURIComponent(resume)}`)
            }
            if ((session.session as { impersonatedBy?: string | null }).impersonatedBy)
              throw failed(EMAIL_CHANGE_REFUSALS.viewingAs)
            /* another account's session (INVALID_USER), or an account that is
               gone or deleted (USER_NOT_FOUND) or changed already (INVALID_TOKEN): better-auth says so */
            if (session.user.email !== change.from) return
            /* taken since the change was asked for: the update would fail on the unique email */
            if (await ctx.context.internalAdapter.findUserByEmail(change.to)) throw failed(EMAIL_CHANGE_REFUSALS.inUse)
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}
