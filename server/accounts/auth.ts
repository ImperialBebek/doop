import { env } from '../env.ts'
import { betterAuth } from 'better-auth'
import { APIError, getIP } from 'better-auth/api'
import { fromNodeHeaders } from 'better-auth/node'
import type { IncomingHttpHeaders } from 'node:http'
import type { GithubProfile } from 'better-auth/social-providers'
import { eq, inArray, or, isNull, ne, and, sql } from 'drizzle-orm'
import { admin, genericOAuth, oneTimeToken } from 'better-auth/plugins'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { db } from '../db/index.ts'
import * as authSchema from '../db/authSchema.ts'
import { store } from '../canvas/store.ts'
import * as demo from '../canvas/demo.ts'
import { mailerConfigured, sendMail } from '../ops/mailer.ts'
import { acceptInvites } from '../workspaces/workspaces.ts'
import { canvasesFor } from '../workspaces/access.ts'
import { joinDefaultWorkspace } from './instanceSettings.ts'
import { purgeUserData } from './accountDeletion.ts'
import { mcpOAuthPlugins, ssoRedirectUri } from './mcpOAuth.ts'
import { createHash } from 'node:crypto'
import type { LoginProviders } from '../../shared/instanceSettings.ts'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { revokeUserActorAccess } from '../canvas/actor/actorFrames.ts'
import { CANVAS_ACTORS, featureFlags } from './featureFlags.ts'
import {
  announceEmailChange,
  completedEmailChange,
  confirmationMail,
  emailChangeGuard,
  readEmailChange,
  verificationMail,
  withLanding,
} from './emailChange.ts'

const deletingReach = new Map<string, string[]>()

/** Bootstrap admins by email before user IDs exist. Removing an address never demotes an existing admin. */
const ADMIN_EMAILS = env.ADMIN_EMAILS.map((s) => s.toLowerCase())

/** An empty list allows signup from any domain. */
const SIGNUP_EMAIL_DOMAINS = env.SIGNUP_EMAIL_DOMAINS.map((s) => s.toLowerCase().replace(/^@/, '')).filter(Boolean)

/** Even when verification is optional for sign-in, send the link so admins can prove ownership. */
const REQUIRE_VERIFICATION = mailerConfigured && env.REQUIRE_EMAIL_VERIFICATION

/** An unverified signup can claim anyone's email. Trust it only in development without a mailer. */
function mayPromote(user: { email: string; emailVerified: boolean }): boolean {
  if (!ADMIN_EMAILS.includes(user.email.toLowerCase())) return false
  if (user.emailVerified) return true
  if (mailerConfigured) return false // verification is possible — wait for it
  return !env.isProduction
}

async function promote(userId: string, email: string): Promise<void> {
  await db.update(authSchema.user).set({ role: 'admin' }).where(eq(authSchema.user.id, userId))
  console.log(`⟡ admin             ${email}`)
}

export async function syncAdmins(): Promise<void> {
  if (!ADMIN_EMAILS.length) return
  if (!mailerConfigured && env.isProduction) {
    console.warn(
      '⚠ ADMIN_EMAILS is set but no SMTP is configured, so email ownership cannot be verified and nobody will be promoted. Configure SMTP_HOST, or set the admin role directly in the database.',
    )
    return
  }
  const candidates = await db
    .select({ id: authSchema.user.id, email: authSchema.user.email, emailVerified: authSchema.user.emailVerified })
    .from(authSchema.user)
    .where(
      and(
        inArray(sql`lower(${authSchema.user.email})`, ADMIN_EMAILS),
        /* Legacy users can have a null role, which the inequality alone would exclude. */
        or(isNull(authSchema.user.role), ne(authSchema.user.role, 'admin')),
      ),
    )
  for (const u of candidates) {
    if (mayPromote(u)) await promote(u.id, u.email)
    else console.warn(`⚠ ${u.email} is in ADMIN_EMAILS but its email is unverified — not promoted`)
  }
}

interface OidcConfig {
  issuer: string
  clientId: string
  clientSecret: string
  scopes: string[]
  providerName: string
}

export function loadOidcConfig(): OidcConfig | null {
  const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_SCOPES, OIDC_PROVIDER_NAME } = env
  const setCount = [OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET].filter(Boolean).length
  if (setCount === 0) return null
  if (setCount < 3) {
    throw new Error('OIDC_ISSUER, OIDC_CLIENT_ID, and OIDC_CLIENT_SECRET must all be set together to enable SSO')
  }
  return {
    issuer: OIDC_ISSUER!,
    clientId: OIDC_CLIENT_ID!,
    clientSecret: OIDC_CLIENT_SECRET!,
    scopes: (OIDC_SCOPES || 'openid email profile').split(/[,\s]+/).filter(Boolean),
    providerName: OIDC_PROVIDER_NAME || 'SSO',
  }
}

export function oidcPublicConfig(): { enabled: boolean; displayName?: string } {
  const config = loadOidcConfig()
  return config ? { enabled: true, displayName: config.providerName } : { enabled: false }
}

interface OAuthClient {
  clientId: string
  clientSecret: string
}

/** Reject partial credentials so a misconfigured sign-in option cannot silently disappear. */
function loadOAuthClient(prefix: 'GOOGLE' | 'MICROSOFT' | 'APPLE' | 'GITHUB', label: string): OAuthClient | null {
  const clientId = env[`${prefix}_CLIENT_ID`]
  const clientSecret = env[`${prefix}_CLIENT_SECRET`]
  const setCount = [clientId, clientSecret].filter(Boolean).length
  if (setCount === 0) return null
  if (setCount < 2) {
    throw new Error(`${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET must both be set to enable ${label} sign-in`)
  }
  return { clientId: clientId!, clientSecret: clientSecret! }
}

export function loadGoogleConfig(): OAuthClient | null {
  return loadOAuthClient('GOOGLE', 'Google')
}

interface MicrosoftConfig extends OAuthClient {
  tenantId: string
}

export function loadMicrosoftConfig(): MicrosoftConfig | null {
  const client = loadOAuthClient('MICROSOFT', 'Microsoft')
  return client && { ...client, tenantId: env.MICROSOFT_TENANT_ID }
}

/** GitHub sign-in credentials are independent of the GitHub App used for imports. */
export function loadGithubConfig(): OAuthClient | null {
  return loadOAuthClient('GITHUB', 'GitHub')
}

interface GithubIdentity {
  id: string
  name: string
  email: string | null
  emailVerified: boolean
  image: string | undefined
  profile: Record<string, unknown>
}

interface GithubEmail {
  email: string
  primary: boolean
  verified: boolean
}

/* Never send a github.com sign-in token to the configurable repository import API. */
const GITHUB_SIGN_IN_API = 'https://api.github.com'
const GITHUB_SIGN_IN_TIMEOUT_MS = 10_000

async function githubJson(url: string, accessToken: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'doop',
    },
    signal: AbortSignal.timeout(GITHUB_SIGN_IN_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${new URL(url).pathname}`)
  return res.json()
}

/**
 * GitHub's public profile omits verification. Read the address and its verification flag together from
 * /user/emails. If either request fails, return no identity.
 */
export async function fetchGithubIdentity(
  accessToken: string,
  apiUrl = GITHUB_SIGN_IN_API,
): Promise<GithubIdentity | null> {
  let profile: Record<string, unknown>
  let emails: GithubEmail[]
  try {
    const [user, listed] = await Promise.all([
      githubJson(`${apiUrl}/user`, accessToken),
      githubJson(`${apiUrl}/user/emails?per_page=100`, accessToken),
    ])
    if (typeof user !== 'object' || user === null || !Array.isArray(listed)) return null
    profile = user as Record<string, unknown>
    emails = listed as GithubEmail[]
  } catch (error) {
    console.error('GitHub sign-in could not read the profile:', error)
    return null
  }
  if (typeof profile.id !== 'number' && typeof profile.id !== 'string') return null

  const chosen = emails.find((entry) => entry.primary) ?? emails.find((entry) => entry.verified)
  const login = typeof profile.login === 'string' ? profile.login : ''
  return {
    id: String(profile.id),
    name: (typeof profile.name === 'string' && profile.name) || login,
    email: chosen?.email ?? null,
    emailVerified: chosen?.verified === true,
    image: typeof profile.avatar_url === 'string' ? profile.avatar_url : undefined,
    profile,
  }
}

export interface AppleConfig {
  /** Null on native-only installations. */
  web: OAuthClient | null
  /** Native identity tokens use the bundle ID as their audience. */
  appBundleIdentifier: string | null
}

export function loadAppleConfig(): AppleConfig | null {
  const web = loadOAuthClient('APPLE', 'Apple')
  const appBundleIdentifier = env.APPLE_APP_BUNDLE_IDENTIFIER ?? null
  if (!web && !appBundleIdentifier) return null
  return { web, appBundleIdentifier }
}

const APPLE_ISSUER = 'https://appleid.apple.com'

/** Accept the raw or hashed nonce. If either side supplies a nonce, require a match. */
function appleIdentityTokenVerifier(
  audience: string,
  jwksUrl = env.APPLE_JWKS_URL,
): (token: string, nonce: string | undefined) => Promise<boolean> {
  const keys = createRemoteJWKSet(new URL(jwksUrl))
  return async (token, nonce) => {
    try {
      const { payload } = await jwtVerify(token, keys, { issuer: APPLE_ISSUER, audience, maxTokenAge: '1h' })
      const claimed = typeof payload.nonce === 'string' ? payload.nonce : undefined
      if (claimed === undefined && nonce === undefined) return true
      if (claimed === undefined || nonce === undefined) return false
      return claimed === nonce || claimed === createHash('sha256').update(nonce).digest('hex')
    } catch {
      return false
    }
  }
}

export function loginProvidersConfig(): LoginProviders {
  const apple = loadAppleConfig()
  return {
    ...oidcPublicConfig(),
    google: loadGoogleConfig() !== null,
    microsoft: loadMicrosoftConfig() !== null,
    github: loadGithubConfig() !== null,
    apple: apple?.web != null,
    appleNative: apple?.appBundleIdentifier != null,
  }
}

/**
 * Better Auth checks local verification before linking. An identity provider can prove ownership for a local
 * account that could never receive verification mail. Linking can still fail after this hook, so never grant
 * admin here.
 */
async function linkVerifiedProviderEmail(profile: {
  email?: unknown
  email_verified?: unknown
  verified_primary_email?: unknown
}): Promise<Record<string, never>> {
  const email = typeof profile.email === 'string' ? profile.email.toLowerCase() : undefined
  const verifiedPrimary = Array.isArray(profile.verified_primary_email) ? profile.verified_primary_email : []
  /* Apple can send a string or a boolean. */
  const verified =
    profile.email_verified === true ||
    profile.email_verified === 'true' ||
    verifiedPrimary.some((candidate) => typeof candidate === 'string' && candidate.toLowerCase() === email)
  if (email && verified) {
    const [existing] = await db
      .select({ id: authSchema.user.id })
      .from(authSchema.user)
      .where(and(eq(sql`lower(${authSchema.user.email})`, email), eq(authSchema.user.emailVerified, false)))
    if (existing) {
      /*
       * Someone else may have registered a password for this address. Remove it before verification could
       * activate it. Where verification is optional, the password can already be in use by the owner.
       */
      if (REQUIRE_VERIFICATION) {
        await db
          .delete(authSchema.account)
          .where(and(eq(authSchema.account.userId, existing.id), eq(authSchema.account.providerId, 'credential')))
      }
      await db.update(authSchema.user).set({ emailVerified: true }).where(eq(authSchema.user.id, existing.id))
    }
  }
  return {}
}

/**
 * Check at user creation so provider signups follow the same policy. OAuth callbacks need the error code to
 * relay the message to the sign-in page.
 */
function assertSignupDomainAllowed(email: string): void {
  if (!SIGNUP_EMAIL_DOMAINS.length) return
  const lowered = email.toLowerCase()
  const domain = lowered.slice(lowered.lastIndexOf('@') + 1)
  if (SIGNUP_EMAIL_DOMAINS.includes(domain)) return
  throw new APIError('BAD_REQUEST', {
    code: 'SIGNUP_RESTRICTED',
    message: `Sign up is restricted to ${SIGNUP_EMAIL_DOMAINS.map((d) => `@${d}`).join(', ')} email addresses.`,
  })
}

/* Header lookup on plain objects is case-sensitive. Use the same keys as the rate limiter. */
export function loadIpAddressConfig() {
  const ipAddressHeaders = env.AUTH_IP_HEADERS.map((h) => h.toLowerCase())
  const trustedProxies = env.AUTH_TRUSTED_PROXIES
  if (ipAddressHeaders.length === 0 && trustedProxies.length === 0) return null
  return {
    ...(ipAddressHeaders.length > 0 && { ipAddressHeaders }),
    ...(trustedProxies.length > 0 && { trustedProxies }),
  }
}

function buildAuth() {
  const oidc = loadOidcConfig()
  const google = loadGoogleConfig()
  const microsoft = loadMicrosoftConfig()
  const github = loadGithubConfig()
  const apple = loadAppleConfig()
  const ipAddressConfig = loadIpAddressConfig()
  const prod = env.isProduction
  return betterAuth({
    /* Discovery URLs use the public origin, including the web proxy port in development. */
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    account: { encryptOAuthTokens: true },
    ...(ipAddressConfig && { advanced: { ipAddress: ipAddressConfig } }),
    /* Apple's web callback posts a form from its own origin. */
    trustedOrigins: prod
      ? [env.BETTER_AUTH_URL, ...env.TRUSTED_ORIGINS, ...(apple?.web ? ['https://appleid.apple.com'] : [])]
      : (request) => {
          const origin = request?.headers.get('origin')
          return origin ? [origin] : []
        },
    database: drizzleAdapter(db, { provider: 'pg', schema: authSchema }),
    socialProviders: {
      ...(google && {
        google: {
          clientId: google.clientId,
          clientSecret: google.clientSecret,
          mapProfileToUser: linkVerifiedProviderEmail,
        },
      }),
      ...(microsoft && {
        microsoft: {
          clientId: microsoft.clientId,
          clientSecret: microsoft.clientSecret,
          tenantId: microsoft.tenantId,
          mapProfileToUser: linkVerifiedProviderEmail,
        },
      }),
      ...(github && {
        github: {
          clientId: github.clientId,
          clientSecret: github.clientSecret,
          getUserInfo: async (token) => {
            if (!token.accessToken) return null
            const identity = await fetchGithubIdentity(token.accessToken)
            if (!identity) return null
            const { profile, id, ...user } = identity
            await linkVerifiedProviderEmail({ email: user.email, email_verified: user.emailVerified })
            /*
             * Preserve the GitHub account ID as a string on the raw profile so returning users match existing
             * accounts.
             */
            return { user, data: { ...profile, id } as unknown as GithubProfile }
          },
        },
      }),
      ...(apple && {
        apple: {
          clientId: apple.web?.clientId ?? apple.appBundleIdentifier!,
          clientSecret: apple.web?.clientSecret ?? '',
          /* Never accept a native token without a configured bundle ID to check its audience. */
          disableIdTokenSignIn: !apple.appBundleIdentifier,
          ...(apple.appBundleIdentifier && {
            appBundleIdentifier: apple.appBundleIdentifier,
            verifyIdToken: appleIdentityTokenVerifier(apple.appBundleIdentifier),
          }),
          mapProfileToUser: linkVerifiedProviderEmail,
        },
      }),
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: REQUIRE_VERIFICATION,
      sendResetPassword: async ({ user, url }) => {
        await sendMail({
          to: user.email,
          subject: 'Reset your doop password',
          text: `Hi ${user.name || 'there'},\n\nSomeone asked to reset the password for this doop account. If that was you, open this link (valid for 1 hour):\n\n${url}\n\nIf it wasn't you, ignore this email — nothing changes.`,
        })
      },
    },
    emailVerification: {
      sendOnSignUp: mailerConfigured,
      autoSignInAfterVerification: true,
      afterEmailVerification: async (user, request) => {
        const changed = await completedEmailChange(request)
        if (changed) announceEmailChange(user, changed.from)
        if (mayPromote({ email: user.email, emailVerified: true })) await promote(user.id, user.email)
        await acceptInvites(user.id, user.email)
        await joinDefaultWorkspace(user.id)
      },
      sendVerificationEmail: async ({ user, url, token }) => {
        const change = await readEmailChange(token, env.BETTER_AUTH_SECRET)
        if (change) return sendMail(verificationMail(user, change, withLanding(url, 'done')))
        await sendMail({
          to: user.email,
          subject: 'Verify your doop email',
          text: `Hi ${user.name || 'there'},\n\nConfirm this email address to activate your doop account:\n\n${url}\n\nIf you didn't sign up for doop, ignore this email.`,
        })
      },
    },
    user: {
      /* The current address must approve the change and the new address must verify it. */
      changeEmail: {
        enabled: true,
        sendChangeEmailConfirmation: async ({ user, newEmail, url }) => {
          await sendMail(confirmationMail(user, newEmail, withLanding(url, 'confirmed')))
        },
      },
      deleteUser: {
        enabled: true,
        beforeDelete: async (user) => {
          /* Capture reachable canvases before purging memberships so the delete hook can revoke open sockets. */
          deletingReach.set(
            user.id,
            (await canvasesFor(user.id)).map((canvas) => canvas.id),
          )
          await purgeUserData(user.id)
        },
      },
    },
    databaseHooks: {
      user: {
        /* Actor sockets can outlive a ban or deletion. Revoke them explicitly. */
        update: {
          after: async (user) => {
            if ((user as { banned?: boolean | null }).banned)
              await revokeUserActorAccess(
                user.id,
                (await canvasesFor(user.id)).map((canvas) => canvas.id),
              )
          },
        },
        delete: {
          after: async (user) => {
            await revokeUserActorAccess(user.id, deletingReach.get(user.id) ?? [])
            deletingReach.delete(user.id)
          },
        },
        create: {
          before: async (user) => {
            assertSignupDomainAllowed(user.email)
          },
          after: async (user) => {
            const canvasActors = await joinCanvasActors(user.id)
            const first = (user.name || 'Your').split(/\s+/)[0]
            /* Signup must survive failure to provision the first canvas. */
            const canvas = await store
              .createStoredCanvas(`${first}'s first canvas`, user.id)
              .catch((error: unknown) => console.error(`[auth] no first canvas for ${user.id}`, error))
            if (canvas) demo.markPending(canvas.id)
            if (mayPromote(user)) await promote(user.id, user.email)
            /* Only development without a mailer can accept email invitations on an unverified address. */
            if (!mailerConfigured && !env.isProduction) await acceptInvites(user.id, user.email)
            /* With a mailer configured, unverified signups join the default workspace after verification. */
            if (!mailerConfigured || user.emailVerified) await joinDefaultWorkspace(user.id)
            /* The webhook integrations import auth.ts while registering their routes. */
            const { extensions } = await import('../extensions.ts')
            const { id, name, email } = user
            for (const extension of extensions) {
              if (!extension.onAccountCreated) continue
              // A slow notification must not delay signup or the other extensions.
              void Promise.resolve()
                .then(() => extension.onAccountCreated?.({ id, name, email }, canvasActors))
                .catch((error: unknown) => console.error(`[auth] ${extension.id} account notification failed`, error))
            }
          },
        },
      },
    },
    plugins: [
      ...mcpOAuthPlugins(),
      emailChangeGuard({ allowedDomains: SIGNUP_EMAIL_DOMAINS }),
      /* Keep impersonation short. Expiry signs the operator out entirely. */
      admin({ impersonationSessionDuration: 15 * 60 }),
      /*
       * Desktop sign-in passes through a URL that may enter browser history. Keep the token short-lived and
       * single-use.
       */
      oneTimeToken({ storeToken: 'hashed', expiresIn: 2 }),
      ...(oidc
        ? [
            genericOAuth({
              config: [
                {
                  providerId: 'oidc',
                  clientId: oidc.clientId,
                  clientSecret: oidc.clientSecret,
                  discoveryUrl: `${oidc.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
                  scopes: oidc.scopes,
                  pkce: true,
                  redirectURI: ssoRedirectUri('oidc'),
                  /* Preserve the subject used for existing accounts even if provider discovery changes. */
                  accountSubject: ({ profile }) => String(profile.id ?? profile.sub ?? ''),
                  mapProfileToUser: linkVerifiedProviderEmail,
                },
              ],
            }),
          ]
        : []),
    ],
  })
}

export let auth: ReturnType<typeof buildAuth>

/** Must run after initDb() — the drizzle adapter captures the live db. */
export function initAuth() {
  auth = buildAuth()
}

/** Use the same address as the auth rate limiter. A reverse proxy can give every visitor the same req.ip. */
export function clientAddress(req: { headers: IncomingHttpHeaders }): string | null {
  return getIP(fromNodeHeaders(req.headers), auth.options)
}

const userNames = new Map<string, { name: string; at: number }>()
const NAME_TTL_MS = 60_000

export async function getUserName(userId: string): Promise<string | undefined> {
  const cached = userNames.get(userId)
  if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.name
  const [row] = await db
    .select({ name: authSchema.user.name })
    .from(authSchema.user)
    .where(eq(authSchema.user.id, userId))
  if (row?.name) userNames.set(userId, { name: row.name, at: Date.now() })
  return row?.name
}

/* Bans must also stop MCP calls made with unexpired OAuth tokens. */
const banStates = new Map<string, { banned: boolean; at: number }>()

export async function isBanned(userId: string): Promise<boolean> {
  const cached = banStates.get(userId)
  if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.banned
  const [row] = await db
    .select({ banned: authSchema.user.banned })
    .from(authSchema.user)
    .where(eq(authSchema.user.id, userId))
  /* Deny tokens whose owner no longer exists. */
  const banned = row ? !!row.banned : true
  banStates.set(userId, { banned, at: Date.now() })
  return banned
}

/** Failure to enroll an account in canvas actors must never block signup. */
async function joinCanvasActors(userId: string): Promise<boolean> {
  if (!env.DURABLE_ACTORS_CONTROL_PLANE_URL) return false
  try {
    return await featureFlags.enableWhileUnder(CANVAS_ACTORS, userId, env.CANVAS_ACTORS_SIGNUP_CAP)
  } catch (error) {
    console.error('[feature flags] signup enrolment failed', error)
    return false
  }
}
