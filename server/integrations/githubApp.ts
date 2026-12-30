import { env } from '../env.ts'
import { withDefaultHeaders } from '../lib/defaultHeaders.ts'
import type { InstallationRepo } from '../../shared/api/github.ts'
import { createHmac, createSign, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * An installation ID is guessable and its token can see more repositories than the user. Bind the handoff to the
 * canvas and authorize against the user's repository grants at both selection and connection time.
 */

function privateKey(): string | undefined {
  const raw = env.GITHUB_APP_PRIVATE_KEY
  if (!raw) return undefined
  if (raw.includes('BEGIN')) return raw
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8')
    return decoded.includes('BEGIN') ? decoded : undefined
  } catch {
    return undefined
  }
}

export function appEnabled(): boolean {
  return !!(
    env.GITHUB_APP_ID &&
    env.GITHUB_APP_SLUG &&
    env.GITHUB_APP_CLIENT_ID &&
    env.GITHUB_APP_CLIENT_SECRET &&
    privateKey()
  )
}

export function appSlug(): string {
  return env.GITHUB_APP_SLUG ?? ''
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

export function appJwt(now = Date.now()): string {
  const key = privateKey()
  if (!key) throw new Error('GitHub App is not configured')
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const iat = Math.floor(now / 1000) - 30
  const payload = b64url(JSON.stringify({ iat, exp: iat + 8 * 60, iss: env.GITHUB_APP_ID }))
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(key)
  return `${header}.${payload}.${b64url(signature)}`
}

async function appFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(env.GITHUB_API_URL + path, {
    ...init,
    headers: withDefaultHeaders(
      {
        Authorization: `Bearer ${appJwt()}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'doop-import',
      },
      init.headers,
    ),
  })
}

/** Installation tokens last an hour; cache until shortly before expiry so a
 *  40-screen import doesn't mint 40 of them. */
const tokenCache = new Map<string, { token: string; expiresAt: number }>()

export async function installationToken(installationId: string): Promise<string> {
  const cached = tokenCache.get(installationId)
  if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token
  const res = await appFetch(`/app/installations/${encodeURIComponent(installationId)}/access_tokens`, {
    method: 'POST',
  })
  if (res.status === 404) throw new Error('the GitHub App installation no longer exists — reconnect the repository')
  if (!res.ok) throw new Error(`GitHub App token error ${res.status}`)
  const body = (await res.json()) as { token: string; expires_at: string }
  tokenCache.set(installationId, { token: body.token, expiresAt: Date.parse(body.expires_at) })
  return body.token
}

function ghHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'doop-import',
  }
}

const MAX_PAGES = 5 // 500 repos/installations — beyond that, narrow the install
/** A pass names at most this many installations — the picker's fan-out stays bounded. */
const MAX_PASS_INSTALLATIONS = 10

/** One installation and the repos GitHub's user may reach through it. */
export interface InstallationGrant {
  installationId: string
  repos: InstallationRepo[]
}

/** Every repo across a pass's grants (a personal account and an org can
 *  each hold one), first installation first, each repo listed once. */
export function listReposAcross(grants: InstallationGrant[]): InstallationRepo[] {
  const seen = new Set<string>()
  return grants
    .flatMap((g) => g.repos)
    .filter((r) => {
      const key = r.fullName.toLowerCase()
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

/** The installation among `grants` through which the user may reach `repo`,
 *  or undefined — app mode binds exactly what GitHub lets this user see. */
export function installationForRepo(grants: InstallationGrant[], repo: string): string | undefined {
  const wanted = repo.toLowerCase()
  return grants.find((g) => g.repos.some((r) => r.fullName.toLowerCase() === wanted))?.installationId
}

/** The OAuth code's user token, or undefined when GitHub would not identify
 *  the user. Used once and discarded. */
async function userToken(code: string): Promise<string | undefined> {
  if (!code) return undefined
  const res = await fetch(env.GITHUB_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'doop-import' },
    body: JSON.stringify({
      client_id: env.GITHUB_APP_CLIENT_ID,
      client_secret: env.GITHUB_APP_CLIENT_SECRET,
      code,
    }),
  })
  if (!res.ok) return undefined
  const { access_token } = (await res.json()) as { access_token?: string }
  return access_token || undefined
}

/** Pages of a GitHub list the user token may read, undefined on any refusal. */
async function userPages<T>(token: string, path: string, pick: (body: unknown) => T[]): Promise<T[] | undefined> {
  const items: T[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const sep = path.includes('?') ? '&' : '?'
    const r = await fetch(`${env.GITHUB_API_URL}${path}${sep}per_page=100&page=${page}`, { headers: ghHeaders(token) })
    if (!r.ok) return undefined
    const batch = pick(await r.json())
    items.push(...batch)
    if (batch.length < 100) break
  }
  return items
}

async function installationIdsOf(token: string): Promise<string[] | undefined> {
  return userPages(token, '/user/installations', (body) =>
    (body as { installations: { id: number }[] }).installations.map((i) => String(i.id)),
  )
}

async function userReposIn(token: string, installationId: string): Promise<InstallationRepo[] | undefined> {
  return userPages(token, `/user/installations/${encodeURIComponent(installationId)}/repositories`, (body) =>
    (body as { repositories: { full_name: string; private: boolean }[] }).repositories.map((r) => ({
      fullName: r.full_name,
      private: r.private,
    })),
  )
}

/** Installations of this app the OAuth code's user can access, or undefined
 *  when GitHub would not identify the user. */
export async function userInstallationIds(code: string): Promise<string[] | undefined> {
  const token = await userToken(code)
  return token ? installationIdsOf(token) : undefined
}

/**
 * Undefined means verification failed. An empty list means no matching installations. Never grant access from an
 * unverified listing.
 */
export async function userAccess(code: string, only?: string[]): Promise<InstallationGrant[] | undefined> {
  const token = await userToken(code)
  if (!token) return undefined
  const ids = await installationIdsOf(token)
  if (!ids) return undefined
  const chosen = (only ? ids.filter((id) => only.includes(id)) : ids).slice(0, MAX_PASS_INSTALLATIONS)
  const listed = await Promise.allSettled(chosen.map((id) => userReposIn(token, id)))
  const grants = chosen.flatMap((installationId, i) => {
    const r = listed[i]
    return r?.status === 'fulfilled' && r.value ? [{ installationId, repos: r.value }] : []
  })
  return chosen.length && !grants.length ? undefined : grants
}

const STATE_TTL_MS = 15 * 60_000

function secret(): string {
  return env.BETTER_AUTH_SECRET
}

function sign(payload: string): string {
  return createHmac('sha256', secret()).update(payload).digest('base64url')
}

function pack(kind: string, fields: string[], exp: number): string {
  const payload = [kind, ...fields, String(exp)].join('.')
  return `${payload}.${sign(payload)}`
}

function unpack(kind: string, value: string, fieldCount: number): string[] | undefined {
  const parts = value.split('.')
  if (parts.length !== fieldCount + 3 || parts[0] !== kind) return undefined
  const mac = parts.pop()!
  const payload = parts.join('.')
  const expected = sign(payload)
  const a = Buffer.from(mac)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined
  if (Number(parts[parts.length - 1]) < Date.now()) return undefined
  return parts.slice(1, -1)
}

/** Bind the install round trip to both the initiating canvas and user. */
export function signInstallState(canvasId: string, userId: string, now = Date.now()): string {
  if (/[.]/.test(canvasId + userId)) throw new Error('invalid id')
  return pack('gh-state', [canvasId, userId], now + STATE_TTL_MS)
}

export function verifyInstallState(state: string): { canvasId: string; userId: string } | undefined {
  const fields = unpack('gh-state', state, 2)
  return fields ? { canvasId: fields[0]!, userId: fields[1]! } : undefined
}

/** Store grants by nonce to keep repository lists out of URLs. Restarting expires outstanding passes. */
const passGrants = new Map<string, { canvasId: string; grants: InstallationGrant[]; expiresAt: number }>()

/** Only issue a pass after verifying the installation under the user's identity. */
export function issueInstallPass(canvasId: string, grants: InstallationGrant[], now = Date.now()): string {
  const kept = grants.slice(0, MAX_PASS_INSTALLATIONS)
  if (!kept.length || /[.]/.test(canvasId) || !kept.every((g) => /^\d+$/.test(g.installationId)))
    throw new Error('invalid id')
  for (const [nonce, entry] of passGrants) if (entry.expiresAt < now) passGrants.delete(nonce)
  const nonce = randomBytes(16).toString('base64url')
  const expiresAt = now + STATE_TTL_MS
  passGrants.set(nonce, { canvasId, grants: kept, expiresAt })
  return pack('gh-pass', [canvasId, nonce], expiresAt)
}

/** The grants a pass stands for, or undefined when it is forged, expired,
 *  for another canvas, or issued before the server last started. */
export function redeemInstallPass(pass: string, canvasId: string): InstallationGrant[] | undefined {
  const fields = unpack('gh-pass', pass, 2)
  if (!fields || fields[0] !== canvasId) return undefined
  const entry = passGrants.get(fields[1]!)
  if (!entry || entry.canvasId !== canvasId || entry.expiresAt < Date.now()) return undefined
  return entry.grants
}

/** Check for existing installations first because the settings screen may not redirect back. */
export function signFindState(canvasId: string, userId: string, now = Date.now()): string {
  if (/[.]/.test(canvasId + userId)) throw new Error('invalid id')
  return pack('gh-find', [canvasId, userId], now + STATE_TTL_MS)
}

export function verifyFindState(state: string): { canvasId: string; userId: string } | undefined {
  const fields = unpack('gh-find', state, 2)
  return fields ? { canvasId: fields[0]!, userId: fields[1]! } : undefined
}

export function installUrl(state: string): string {
  return `https://github.com/apps/${appSlug()}/installations/new?state=${encodeURIComponent(state)}`
}

/** An existing install can return without a code. Obtain one through OAuth before verifying access. */
export function signOauthState(canvasId: string, installationId: string, now = Date.now()): string {
  if (/[.]/.test(canvasId + installationId)) throw new Error('invalid id')
  return pack('gh-oauth', [canvasId, installationId], now + STATE_TTL_MS)
}

export function verifyOauthState(state: string): { canvasId: string; installationId: string } | undefined {
  const fields = unpack('gh-oauth', state, 2)
  return fields ? { canvasId: fields[0]!, installationId: fields[1]! } : undefined
}

export function oauthBounceUrl(oauthState: string): string {
  const params = new URLSearchParams({
    client_id: env.GITHUB_APP_CLIENT_ID ?? '',
    redirect_uri: `${env.BETTER_AUTH_URL}/api/github/app/setup`,
    state: oauthState,
  })
  return `https://github.com/login/oauth/authorize?${params}`
}
