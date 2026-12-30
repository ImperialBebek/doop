import { env } from '../../env.ts'
import { beginSignIn, takeSignIn } from './pendingSignIns.ts'
import { save } from './rows.ts'
import { describe, readIdToken } from './tokenAnswer.ts'

/**
 * Le Chat uses the ID token as the inference bearer and requires the organization and workspace in the request
 * headers.
 */

const MISTRAL_ISSUER = env.MISTRAL_OAUTH_ISSUER
export const MISTRAL_CLIENT_ID = env.MISTRAL_OAUTH_CLIENT_ID
const MISTRAL_REDIRECT_URI = env.MISTRAL_OAUTH_REDIRECT_URI
export const MISTRAL_API = env.MISTRAL_API_URL.replace(/\/+$/, '')

/** An empty client ID disables Le Chat connections. */
export function mistralSubConnectEnabled(): boolean {
  return Boolean(env.MISTRAL_OAUTH_CLIENT_ID)
}

interface OidcDiscovery {
  authorization_endpoint: string
  token_endpoint: string
}

let mistralDiscovery: OidcDiscovery | null | undefined

async function mistralOidc(): Promise<OidcDiscovery> {
  if (mistralDiscovery) return mistralDiscovery
  try {
    const res = await fetch(new URL('/.well-known/openid-configuration', MISTRAL_ISSUER), {
      signal: AbortSignal.timeout(5_000),
    })
    if (res.ok) {
      const doc = (await res.json()) as Partial<OidcDiscovery>
      if (doc.authorization_endpoint && doc.token_endpoint) {
        mistralDiscovery = { authorization_endpoint: doc.authorization_endpoint, token_endpoint: doc.token_endpoint }
        return mistralDiscovery
      }
    }
  } catch {
    /* fall through to the standard paths */
  }
  mistralDiscovery = {
    authorization_endpoint: new URL('/oauth2/auth', MISTRAL_ISSUER).toString(),
    token_endpoint: new URL('/oauth2/token', MISTRAL_ISSUER).toString(),
  }
  return mistralDiscovery
}

export async function beginMistralSubAuth(userId: string): Promise<{ url: string; state: string }> {
  if (!mistralSubConnectEnabled()) throw new Error('Le Chat connections need MISTRAL_OAUTH_CLIENT_ID on this server')
  const { state, challenge } = beginSignIn('mistral-sub', userId)
  const { authorization_endpoint } = await mistralOidc()
  const url = new URL(authorization_endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', MISTRAL_CLIENT_ID!)
  url.searchParams.set('redirect_uri', MISTRAL_REDIRECT_URI)
  url.searchParams.set('scope', 'openid profile email offline_access')
  url.searchParams.set('audience', 'https://api.mistral.ai')
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', state)
  return { url: url.toString(), state }
}

export interface MistralTokens {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

export async function mistralTokenRequest(form: Record<string, string>): Promise<MistralTokens> {
  const { token_endpoint } = await mistralOidc()
  const res = await fetch(token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(10_000),
  })
  const body = (await res.json().catch(() => ({}))) as MistralTokens
  if (!res.ok || body.error) {
    throw new MistralTokenError(
      res.status,
      String(body.error ?? ''),
      describe(body.error_description) || describe(body.error) || `Mistral rejected this (${res.status})`,
    )
  }
  return body
}

export class MistralTokenError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, description: string) {
    super(description)
    this.name = 'MistralTokenError'
    this.status = status
    this.code = code
  }
}

/** Resolve the tenant at sign-in for subsequent inference requests. */
async function discoverMistralTenant(idToken: string): Promise<{ organizationId: string; workspaceId: string }> {
  const wanted = env.MISTRAL_OAUTH_WORKSPACE_ID
  const res = await fetch(`${MISTRAL_API}/users/me/workspaces?limit=100`, {
    headers: { Authorization: `Bearer ${idToken}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
  })
  if (!res.ok) throw new Error(`Mistral's API answered ${res.status} listing your workspaces`)
  const page = (await res.json()) as { workspaces?: { id?: string; organization_id?: string }[] }
  const workspaces = page.workspaces ?? []
  const picked = wanted ? workspaces.find((w) => w.id === wanted) : workspaces[0]
  if (wanted && !picked)
    throw new Error('The configured Mistral workspace was not found. Check MISTRAL_OAUTH_WORKSPACE_ID.')
  if (!picked?.id || !picked.organization_id) {
    throw new Error('Could not find your Mistral organization and workspace — sign in again, or use an API key instead')
  }
  return { organizationId: picked.organization_id, workspaceId: picked.id }
}

/** Store the organization and workspace in accountId and plan for subsequent requests. */
export async function completeMistralSubAuth(userId: string, pastedInput: string): Promise<void> {
  if (!mistralSubConnectEnabled()) throw new Error('Le Chat connections need MISTRAL_OAUTH_CLIENT_ID on this server')
  const { code, verifier } = takeSignIn('mistral-sub', userId, pastedInput)
  const tokens = await mistralTokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: MISTRAL_REDIRECT_URI,
    client_id: MISTRAL_CLIENT_ID!,
    code_verifier: verifier,
  })
  if (!tokens.id_token || !tokens.refresh_token) throw new Error('Mistral did not return a usable token pair')
  const claims = readIdToken(tokens.id_token)
  const tenant = await discoverMistralTenant(tokens.id_token)
  await save({
    userId,
    kind: 'mistral-sub',
    accountId: tenant.organizationId,
    plan: tenant.workspaceId,
    ...(claims.email ? { email: claims.email } : {}),
    accessToken: tokens.id_token,
    refreshToken: tokens.refresh_token,
    expiresAt: claims.exp ? claims.exp * 1000 : Date.now() + (tokens.expires_in ?? 3600) * 1000,
  })
}
