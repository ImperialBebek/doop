import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { jwt } from 'better-auth/plugins'
import { oauthProvider, verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { env } from '../env.ts'
import { db } from '../db/index.ts'
import { oauthAccessToken, oauthClient, session } from '../db/auth-schema.ts'
import { MCP_REFRESH_TOKEN_TTL_S } from './mcpTokens.ts'
import { SIGN_IN_PATH } from '../../shared/signInPath.ts'

/* The OAuth provider MCP clients sign in through: agents connect to /mcp with a bearer token
   their human approved in the browser.

   Up to better-auth 1.6 this was its `mcp()` plugin, served under /api/auth/mcp/*. 1.7 moved the
   provider to `@better-auth/oauth-provider`, served under /api/auth/oauth2/*, with other tables
   (server/db/auth-schema.ts; migration 0074 carries the old rows over). Clients hold the old
   endpoint URLs and the old tokens for as long as they stay connected, so this file also keeps
   what the old endpoints accepted working (`legacyOAuthRequest`).

   What the provider itself now does, which server/mcpConsent.ts used to add around the old one:
   a person approves each client once for the scopes it asks (an `oauth_client_consent` row), a
   code is issued only after that, and a sign-in made partway through an authorize is answered
   with where to go next. */

const CONSENT_PATH = '/oauth/consent'

/** The scopes a client may ask for, which the protected-resource document advertises (ChatGPT
 *  requests exactly these). `offline_access` is what gets a client a refresh token. */
export const MCP_SCOPES = ['openid', 'profile', 'email', 'offline_access']

/** better-auth plugins, in the order they must be listed. */
export function mcpOAuthPlugins() {
  return [
    /* signs id tokens (the old plugin signed them with a key it threw away). The issuer stays
       the public origin, as discovery always named it, not better-auth's /api/auth base. The
       plugin's own session-token header and endpoint are not Doop's: the header is off here and
       GET /api/auth/token is refused in server/accounts/routes/auth.ts. */
    jwt({ jwt: { issuer: env.BETTER_AUTH_URL }, disableSettingJwtHeader: true }),
    oauthProvider({
      loginPage: SIGN_IN_PATH,
      consentPage: CONSENT_PATH,
      scopes: MCP_SCOPES,
      grantTypes: ['authorization_code', 'refresh_token'],
      refreshTokenExpiresIn: MCP_REFRESH_TOKEN_TTL_S,
      /* A refresh now retires the refresh token it used. A client that asks twice at once (two
         processes of one agent sharing a token file), or that lost the answer, gets the same
         answer again within this window instead of having every token of the grant revoked. */
      refreshTokenReuseInterval: 30,
      /* MCP clients register themselves, signed out, as they did */
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      /* a client naming a loopback or private-scheme redirect is a native app, whatever it says */
      clientRegistrationDefaultApplicationType: 'infer',
      /* The provider wants https for a redirect that is not to the client's own machine. On an
         instance that is itself served over plain http (a self-host on a LAN) its clients are
         too, and were accepted; on an https one the rule stands. */
      allowInsecureRedirectUri: () => env.BETTER_AUTH_URL.startsWith('http://'),
    }),
  ]
}

/** How the provider stores a token or a client secret: unpadded base64url of its SHA-256.
 *  Migration 0074 computes the same in SQL. */
export function storedToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

export interface McpGrant {
  /** the access token's row */
  id: string
  userId: string
  clientId: string
}

/** The grant behind a bearer token presented at /mcp, or null when it is unknown, expired,
 *  revoked, its client disabled, or the browser session it is bound to has ended. Tokens are
 *  opaque (no `resource` is ever bound, see `legacyOAuthRequest`), so each call reads the row
 *  and a disconnect takes effect at once. */
export async function mcpGrant(bearer: string, now = new Date()): Promise<McpGrant | null> {
  if (!bearer) return null
  const [row] = await db
    .select({
      id: oauthAccessToken.id,
      userId: oauthAccessToken.userId,
      clientId: oauthAccessToken.clientId,
      disabled: oauthClient.disabled,
      sessionId: oauthAccessToken.sessionId,
      sessionExpiresAt: session.expiresAt,
    })
    .from(oauthAccessToken)
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthAccessToken.clientId))
    .leftJoin(session, eq(session.id, oauthAccessToken.sessionId))
    .where(
      and(
        eq(oauthAccessToken.token, storedToken(bearer)),
        gt(oauthAccessToken.expiresAt, now),
        isNull(oauthAccessToken.revoked),
      ),
    )
  if (!row?.userId || row.disabled) return null
  if (row.sessionId && (!row.sessionExpiresAt || row.sessionExpiresAt < now)) return null
  return { id: row.id, userId: row.userId, clientId: row.clientId }
}

/** The client a consent page was opened for, read from the signed authorize request in the
 *  page's own query string and never from a name or id the page supplies. `secret` is the one
 *  better-auth signs with (its context's, which is not always BETTER_AUTH_SECRET: unset in
 *  development, better-auth has its own). Null when the signature is not ours, the request
 *  has expired, or the client is gone or disabled. */
export async function consentClient(oauthQuery: string, secret: string): Promise<{ name: string } | null> {
  const query = oauthQuery.replace(/^\?/, '')
  if (!query || !(await verifyOAuthQueryParams(query, secret))) return null
  const clientId = new URLSearchParams(query).get('client_id')
  if (!clientId) return null
  const [client] = await db
    .select({ name: oauthClient.name, disabled: oauthClient.disabled })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
  return client && !client.disabled ? { name: client.name ?? 'An agent' } : null
}

/* ---- the old endpoints ---- */

const AUTH = '/api/auth'

const OLD_SSO_START = `${AUTH}/sign-in/oauth2`
const SSO_START = `${AUTH}/sign-in/social`

/** Where each endpoint of the old provider lives now. `/mcp/userinfo` and `/mcp/jwks` were
 *  named in the old discovery document and never served; they answer now. */
const MOVED: Record<string, string> = {
  [`${AUTH}/mcp/authorize`]: `${AUTH}/oauth2/authorize`,
  [`${AUTH}/mcp/token`]: `${AUTH}/oauth2/token`,
  [`${AUTH}/mcp/register`]: `${AUTH}/oauth2/register`,
  [`${AUTH}/mcp/userinfo`]: `${AUTH}/oauth2/userinfo`,
  [`${AUTH}/mcp/jwks`]: `${AUTH}/jwks`,
  /* how the sign-in page started SSO up to 1.6; a tab still open on an older bundle calls it */
  [OLD_SSO_START]: SSO_START,
}

/** The callback of a generic OAuth (SSO) provider up to better-auth 1.6, which identity
 *  providers have registered as the redirect URI. 1.7 serves every provider's callback at
 *  /api/auth/callback/<id>. */
const OLD_SSO_CALLBACK = new RegExp(`^${AUTH}/oauth2/callback/([^/]+)$`)

/** The redirect URI Doop sends an SSO provider: the old one, so no identity provider has to be
 *  reconfigured. `currentAuthPath` routes what comes back to it. */
export function ssoRedirectUri(providerId: string): string {
  return `${env.BETTER_AUTH_URL}${AUTH}/oauth2/callback/${providerId}`
}

/** The path better-auth 1.7 serves `path` at: itself, unless it is one of the old ones. */
export function currentAuthPath(path: string): string {
  const moved = MOVED[path]
  if (moved) return moved
  const callback = OLD_SSO_CALLBACK.exec(path)
  return callback ? `${AUTH}/callback/${callback[1]}` : path
}

const TOKEN_PATH = `${AUTH}/oauth2/token`
const AUTHORIZE_PATH = `${AUTH}/oauth2/authorize`
const REGISTER_PATH = `${AUTH}/oauth2/register`
const FORM = 'application/x-www-form-urlencoded'
/** A token or registration request is a few short fields; the provider's own limit is far above this. */
const MAX_BODY_BYTES = 64 * 1024

/** A token or registration request's body cannot be read: not JSON where JSON is due, or too large. */
export class OAuthRequestError extends Error {}

interface NodeRequest extends IncomingMessage {
  /** what the request adapter sends on once the stream has been read */
  body?: unknown
}

async function rawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new OAuthRequestError('request too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** A token request's fields, from the form the provider takes or the JSON the old endpoint
 *  also took. */
export function tokenFields(body: string, contentType: string): URLSearchParams {
  if (!contentType.toLowerCase().startsWith('application/json')) return new URLSearchParams(body)
  let parsed: unknown
  try {
    parsed = JSON.parse(body || '{}')
  } catch {
    throw new OAuthRequestError('token request is not valid JSON')
  }
  const fields = new URLSearchParams()
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fields
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') fields.append(key, value)
    else if (typeof value === 'number' || typeof value === 'boolean') fields.append(key, String(value))
  }
  return fields
}

function basicCredentials(header: string | undefined): { id: string; secret: string } | null {
  const encoded = /^Basic +(.+)$/i.exec(header ?? '')?.[1]
  if (!encoded) return null
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon === -1) return null
  try {
    return { id: decodeURIComponent(decoded.slice(0, colon)), secret: decodeURIComponent(decoded.slice(colon + 1)) }
  } catch {
    return null
  }
}

function basicHeader(id: string, secret: string): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`
}

/** A token request's client credentials, presented the way its client is registered for.
 *  The old endpoint took a confidential client's secret in the Basic header or in the body
 *  alike, and ignored one a public client sent; the provider refuses a method other than the
 *  registered one, and any secret from a public client. The secret itself is still checked
 *  by the provider. Returns the Authorization header to send (undefined for none). */
export function presentClientCredentials(
  fields: URLSearchParams,
  authorization: string | undefined,
  registeredMethod: string | null | undefined,
): string | undefined {
  const basic = basicCredentials(authorization)
  if (authorization && !basic) return authorization
  const id = basic?.id ?? fields.get('client_id')
  const secret = basic?.secret ?? fields.get('client_secret')
  if (!id || registeredMethod === undefined) return authorization
  if (registeredMethod === 'none') {
    fields.set('client_id', id)
    fields.delete('client_secret')
    return undefined
  }
  if (!secret) return authorization
  if (registeredMethod === 'client_secret_post') {
    fields.set('client_id', id)
    fields.set('client_secret', secret)
    return undefined
  }
  if (registeredMethod === 'client_secret_basic' || registeredMethod === null) {
    fields.delete('client_secret')
    return basicHeader(id, secret)
  }
  return authorization
}

async function registeredAuthMethod(clientId: string | null): Promise<string | null | undefined> {
  if (!clientId) return undefined
  const [client] = await db
    .select({ method: oauthClient.tokenEndpointAuthMethod })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
  return client ? client.method : undefined
}

/** A registration as the provider accepts it. The old endpoint stored nothing of the `scope`
 *  or `response_types` a client registered with and so took any; the provider refuses a
 *  registration naming a scope Doop does not offer (some clients name their own, such as `mcp`)
 *  or a response type other than `code`, so those are dropped here. What a client can then do
 *  is unchanged: the code flow, for Doop's scopes. Anything that is not a JSON object goes to
 *  the provider as it came, to be refused there. */
export function registrationBody(body: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body
  const registration = { ...(parsed as Record<string, unknown>) }
  if (typeof registration.scope === 'string') {
    const offered = registration.scope.split(/\s+/).filter((scope) => MCP_SCOPES.includes(scope))
    if (offered.length) registration.scope = offered.join(' ')
    else delete registration.scope
  }
  if (Array.isArray(registration.response_types) && registration.response_types.includes('code'))
    registration.response_types = ['code']
  return JSON.stringify(registration)
}

/** The old SSO start's body (`providerId`) as the social sign-in reads it (`provider`). */
export function ssoStartBody(body: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body
  const { providerId, ...rest } = parsed as Record<string, unknown>
  return JSON.stringify(providerId === undefined ? rest : { provider: providerId, ...rest })
}

function sendOn(req: NodeRequest, body: string, contentType: string): void {
  req.headers['content-type'] = contentType
  req.headers['content-length'] = String(Buffer.byteLength(body))
  delete req.headers['transfer-encoding']
  req.body = body
}

function withoutResource(search: string): string {
  const params = new URLSearchParams(search)
  if (!params.has('resource')) return search
  params.delete('resource')
  const rest = params.toString()
  return rest ? `?${rest}` : ''
}

/**
 * Makes a request to an endpoint of the old provider one the new provider answers the same
 * way, in place, before better-auth's handler reads it:
 *
 * - an old path becomes the current one (`currentAuthPath`);
 * - the `resource` parameter (RFC 8707) is dropped from authorize and token requests. The old
 *   provider ignored it. The new one would refuse any value it has no record of, which is
 *   whichever origin a client reached Doop by, and would answer a known one with a signed JWT
 *   access token, which a disconnect could not take back before it expired;
 * - a token request sent as JSON becomes the form the provider reads, with its client
 *   credentials presented the way the client is registered (`presentClientCredentials`);
 * - a registration loses the scopes Doop does not offer (`registrationBody`);
 * - the old SSO start names its provider the way the social sign-in does (`ssoStartBody`).
 *
 * Throws `OAuthRequestError` for a token or registration request it cannot read.
 */
export async function legacyOAuthRequest(req: NodeRequest): Promise<void> {
  const url = req.url ?? ''
  const at = url.indexOf('?')
  const asked = at === -1 ? url : url.slice(0, at)
  const path = currentAuthPath(asked)
  let search = at === -1 ? '' : url.slice(at)
  if (path === AUTHORIZE_PATH || path === TOKEN_PATH) search = withoutResource(search)
  req.url = path + search
  if (req.method !== 'POST') return
  if (asked === OLD_SSO_START) return sendOn(req, ssoStartBody(await rawBody(req)), 'application/json')
  if (path === REGISTER_PATH) return sendOn(req, registrationBody(await rawBody(req)), 'application/json')
  if (path !== TOKEN_PATH) return

  const contentType = String(req.headers['content-type'] ?? '')
  const fields = tokenFields(await rawBody(req), contentType)
  fields.delete('resource')
  const clientId = basicCredentials(req.headers.authorization)?.id ?? fields.get('client_id')
  const authorization = presentClientCredentials(
    fields,
    req.headers.authorization,
    await registeredAuthMethod(clientId),
  )
  if (authorization) req.headers.authorization = authorization
  else delete req.headers.authorization
  sendOn(req, fields.toString(), FORM)
}
