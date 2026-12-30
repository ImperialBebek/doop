import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { jwt } from 'better-auth/plugins'
import { oauthProvider, verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { and, eq, gt, isNull } from 'drizzle-orm'
import { env } from '../env.ts'
import { db } from '../db/index.ts'
import { oauthAccessToken, oauthClient, session } from '../db/authSchema.ts'
import { MCP_REFRESH_TOKEN_TTL_S } from './mcpTokens.ts'
import { SIGN_IN_PATH } from '../../shared/signInPath.ts'

/* Keep the legacy OAuth endpoints working for clients that cached discovery URLs before the provider migration. */

const CONSENT_PATH = '/oauth/consent'

/** Clients must request offline_access to receive a refresh token. */
export const MCP_SCOPES = ['openid', 'profile', 'email', 'offline_access']

/** Register JWT signing before the OAuth provider. */
export function mcpOAuthPlugins() {
  return [
    /* Discovery uses the public origin as issuer. Keep the session token out of response headers. */
    jwt({ jwt: { issuer: env.BETTER_AUTH_URL }, disableSettingJwtHeader: true }),
    oauthProvider({
      loginPage: SIGN_IN_PATH,
      consentPage: CONSENT_PATH,
      scopes: MCP_SCOPES,
      grantTypes: ['authorization_code', 'refresh_token'],
      refreshTokenExpiresIn: MCP_REFRESH_TOKEN_TTL_S,
      /* Concurrent refreshes or a lost response must not revoke the entire grant. */
      refreshTokenReuseInterval: 30,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      /* A loopback or custom scheme redirect identifies a native app even if the client says otherwise. */
      clientRegistrationDefaultApplicationType: 'infer',
      /* Allow non-loopback HTTP callbacks on HTTP installations for compatibility with local networks. */
      allowInsecureRedirectUri: () => env.BETTER_AUTH_URL.startsWith('http://'),
    }),
  ]
}

/** Keep the digest format in sync with migration 0074. */
export function storedToken(token: string): string {
  return createHash('sha256').update(token).digest('base64url')
}

export interface McpGrant {
  id: string
  userId: string
  clientId: string
}

/** Look up opaque tokens on each call so disconnecting a client takes effect immediately. */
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

/**
 * Derive the client from the signed query. Verify it with the auth context's secret, which may be generated in
 * development.
 */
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

const AUTH = '/api/auth'

const OLD_SSO_START = `${AUTH}/sign-in/oauth2`
const SSO_START = `${AUTH}/sign-in/social`

const MOVED: Record<string, string> = {
  [`${AUTH}/mcp/authorize`]: `${AUTH}/oauth2/authorize`,
  [`${AUTH}/mcp/token`]: `${AUTH}/oauth2/token`,
  [`${AUTH}/mcp/register`]: `${AUTH}/oauth2/register`,
  [`${AUTH}/mcp/userinfo`]: `${AUTH}/oauth2/userinfo`,
  [`${AUTH}/mcp/jwks`]: `${AUTH}/jwks`,
  [OLD_SSO_START]: SSO_START,
}

const OLD_SSO_CALLBACK = new RegExp(`^${AUTH}/oauth2/callback/([^/]+)$`)

/** Preserve the callback URI already registered with identity providers. Rewrite it only on receipt. */
export function ssoRedirectUri(providerId: string): string {
  return `${env.BETTER_AUTH_URL}${AUTH}/oauth2/callback/${providerId}`
}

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
const MAX_BODY_BYTES = 64 * 1024

export class OAuthRequestError extends Error {}

interface NodeRequest extends IncomingMessage {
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

/**
 * Older clients can send credentials in either location. Normalize to the registered method and let the provider
 * verify the secret.
 */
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

/** Ignore unsupported scopes and response types that legacy clients could register but never use. */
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
 * Omit resource so the provider issues opaque access tokens that can be revoked immediately. Normalize legacy
 * requests before the provider consumes the body.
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
