import { env } from '../env.ts'
import type { RunnerPick } from '../../shared/agentRunner.ts'
import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, asc, eq, getTableColumns, isNull, like, sql } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { capture } from '../ops/analytics.ts'
import { modelAccounts } from '../db/schema.ts'
import {
  DEEPSEEK_MODELS,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_LECHAT_MODEL,
  GEMINI_MODELS,
  KIMI_CODE_MODELS,
  KIMI_MODELS,
  LECHAT_MODELS,
  MISTRAL_MODELS,
  OPENROUTER_MODELS,
  isReasoningEffort,
  ACCOUNT_KIND_LABELS,
  type AccountKindName,
  type ModelOption,
} from '../../shared/modelMenu.ts'
import type { DeviceFlow, ModelAccountKind, ModelAccountStatus } from '../../shared/api/modelAccounts.ts'
import { CLAUDE_API_MODEL, GEMINI_API_MODEL, OPENAI_API_MODEL } from './modelCatalog.ts'
import { customProvidersEnabled } from './customProviderFetch.ts'
import {
  CUSTOM_PROVIDER_PREFIX,
  MAX_CUSTOM_PROVIDERS,
  isCustomProviderKind,
  parseCustomHeaders,
  parseCustomProviderConfig,
  drawsOnly,
  type CustomModel,
  type CustomProviderConfig,
  type CustomProviderKind,
} from '../../shared/customProvider.ts'
import { ModelConfigurationError, effortFor, modelFor } from './openaiAgent.ts'

/** Keep credentials server-side. The browser receives account status and model choices only. */

const ISSUER = env.CHATGPT_OAUTH_ISSUER
const CLIENT_ID = env.CHATGPT_OAUTH_CLIENT_ID
/* The registered callback is local to the browser. A remote user can paste the redirect URL. */
const REDIRECT_URI = env.CHATGPT_OAUTH_REDIRECT_URI
/* The sign-in endpoint may challenge requests with the default Node user agent. */
const AUTH_USER_AGENT = env.CHATGPT_AUTH_USER_AGENT

export interface ModelAccount {
  userId: string
  kind: ModelAccountKind
  accountId?: string
  email?: string
  plan?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  apiKey?: string
  /** Defaults to the server's model. */
  model?: string
  /** Defaults to the server's reasoning effort. */
  effort?: string
  /** Disabling an account preserves its credentials. */
  enabled: boolean
  connectedAt: number
  custom?: CustomProviderConfig
  headers?: Record<string, string>
}

function isBuiltinAccountKind(value: unknown): value is AccountKindName {
  return typeof value === 'string' && Object.hasOwn(ACCOUNT_KIND_LABELS, value)
}

export function isAccountKind(value: unknown): value is ModelAccountKind {
  return isBuiltinAccountKind(value) || isCustomProviderKind(value)
}

const EFFORT_KINDS: readonly string[] = ['chatgpt', 'openai-key', 'mistral-sub']

function isAccountEffort(kind: ModelAccountKind, value: unknown): value is string {
  return kind === 'mistral-sub'
    ? typeof value === 'string' && /^[a-z][a-z0-9_-]{0,19}$/.test(value)
    : isReasoningEffort(value)
}

export function takesReasoningEffort(kind: ModelAccountKind): boolean {
  return EFFORT_KINDS.includes(kind)
}

export function chatgptConnectEnabled(): boolean {
  return !env.CHATGPT_CONNECT_DISABLED
}

/** An empty client ID disables Le Chat connections. */
export function mistralSubConnectEnabled(): boolean {
  return Boolean(env.MISTRAL_OAUTH_CLIENT_ID)
}

/** Revalidate stored configuration and headers together because another build may have written them. */
function customOf(row: typeof modelAccounts.$inferSelect): Pick<ModelAccount, 'custom' | 'headers'> | null {
  if (!customProvidersEnabled()) return null
  const config = parseCustomProviderConfig(row.custom, { stored: true })
  if (!config.ok) {
    console.warn(`[doop-agent] ignoring custom provider ${row.kind} for user ${row.userId}: ${config.error}`)
    return null
  }
  let stored: unknown = {}
  try {
    stored = row.customHeaders ? JSON.parse(row.customHeaders) : {}
  } catch {
    stored = null
  }
  const headers = parseCustomHeaders(stored)
  if (!headers.ok) {
    console.warn(`[doop-agent] ignoring custom provider ${row.kind} for user ${row.userId}: unreadable headers`)
    return null
  }
  return { custom: config.value, ...(Object.keys(headers.value).length ? { headers: headers.value } : {}) }
}

function toAccount(row: typeof modelAccounts.$inferSelect): ModelAccount | null {
  if (isCustomProviderKind(row.kind)) {
    const custom = customOf(row)
    if (!custom) return null
    return { ...baseAccount(row, row.kind), ...custom }
  }
  if (!isBuiltinAccountKind(row.kind)) {
    /* Ignore unknown providers after a rollback to avoid routing credentials to the wrong service. */
    console.warn(`[doop-agent] ignoring model account with unknown kind "${row.kind}" for user ${row.userId}`)
    return null
  }
  return baseAccount(row, row.kind)
}

function baseAccount(row: typeof modelAccounts.$inferSelect, kind: ModelAccountKind): ModelAccount {
  return {
    userId: row.userId,
    kind,
    ...(row.accountId ? { accountId: row.accountId } : {}),
    ...(row.email ? { email: row.email } : {}),
    ...(row.plan ? { plan: row.plan } : {}),
    ...(row.accessToken ? { accessToken: row.accessToken } : {}),
    ...(row.refreshToken ? { refreshToken: row.refreshToken } : {}),
    ...(row.expiresAt != null ? { expiresAt: row.expiresAt } : {}),
    ...(row.apiKey ? { apiKey: row.apiKey } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(isAccountEffort(kind, row.reasoningEffort) ? { effort: row.reasoningEffort } : {}),
    enabled: row.enabled,
    connectedAt: row.connectedAt,
  }
}

/** Includes disabled accounts, oldest first. */
export async function getAccounts(userId: string): Promise<ModelAccount[]> {
  const rows = await db
    .select()
    .from(modelAccounts)
    .where(eq(modelAccounts.userId, userId))
    .orderBy(asc(modelAccounts.connectedAt))
  return rows.map(toAccount).filter((account): account is ModelAccount => account !== null)
}

/** A disabled account is still connected. */
export async function getAccount(userId: string, kind: ModelAccountKind): Promise<ModelAccount | null> {
  const [row] = await db
    .select()
    .from(modelAccounts)
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  return row ? toAccount(row) : null
}

/** Missing subscription tokens require reconnection. */
export function isSignedOut(account: ModelAccount): boolean {
  return (account.kind === 'chatgpt' || account.kind === 'mistral-sub') && !account.refreshToken
}

export function statusOf(account: ModelAccount): ModelAccountStatus {
  return {
    kind: account.kind,
    enabled: account.enabled,
    ...(account.email ? { email: account.email } : {}),
    ...(account.plan ? { plan: account.plan } : {}),
    model: accountModelFor(account),
    ...(takesReasoningEffort(account.kind)
      ? { effort: account.kind === 'mistral-sub' ? lechatEffortFor(account) : effortFor(account) }
      : {}),
    connectedAt: account.connectedAt,
    ...(isSignedOut(account) ? { signedOut: true as const } : {}),
    ...(account.custom
      ? {
          custom: {
            ...account.custom,
            headerNames: Object.keys(account.headers ?? {}),
            hasKey: Boolean(account.apiKey),
          },
        }
      : {}),
  }
}

const DEFAULT_OPENROUTER = env.DOOP_AGENT_OPENROUTER_MODEL
const DEFAULT_GEMINI = env.DOOP_AGENT_GEMINI_MODEL
const DEFAULT_DEEPSEEK = env.DOOP_AGENT_DEEPSEEK_MODEL
const DEFAULT_KIMI = env.DOOP_AGENT_KIMI_MODEL
const DEFAULT_KIMI_CODE = env.DOOP_AGENT_KIMI_CODE_MODEL
const DEFAULT_MISTRAL = env.DOOP_AGENT_MISTRAL_MODEL

/* Restrict these providers to models with known vision support. Catalogs can include non-chat models. */
const ROSTERS: Partial<Record<AccountKindName, ModelOption[]>> = {
  'openrouter-key': OPENROUTER_MODELS,
  'deepseek-key': DEEPSEEK_MODELS,
  'kimi-key': KIMI_MODELS,
  'kimi-code': KIMI_CODE_MODELS,
  'mistral-key': MISTRAL_MODELS,
}

function rosterPolicy(roster: ModelOption[], fallback: string) {
  return {
    resolve: (model?: string) => model || fallback,
    isKnown: (model: string) => roster.some((option) => option.id === model),
  }
}

interface ModelPolicy {
  resolve(model?: string): string
  isKnown(model: string): boolean
}

const MODEL_POLICY: Record<AccountKindName, ModelPolicy> = {
  /* A catalog may lag a valid model ID. The provider makes the final check. */
  chatgpt: { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  'openai-key': { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  /* Older builds stored aliases that the Messages API cannot use. */
  'anthropic-key': {
    resolve: (model) => (model && CLAUDE_API_MODEL.test(model) ? model : DEFAULT_ANTHROPIC_MODEL),
    isKnown: (model) => CLAUDE_API_MODEL.test(model),
  },
  'openrouter-key': rosterPolicy(OPENROUTER_MODELS, DEFAULT_OPENROUTER),
  'gemini-key': {
    resolve: (model) => model || DEFAULT_GEMINI,
    isKnown: (model) => GEMINI_API_MODEL.test(model),
  },
  'deepseek-key': rosterPolicy(DEEPSEEK_MODELS, DEFAULT_DEEPSEEK),
  'kimi-key': rosterPolicy(KIMI_MODELS, DEFAULT_KIMI),
  'kimi-code': rosterPolicy(KIMI_CODE_MODELS, DEFAULT_KIMI_CODE),
  'mistral-key': rosterPolicy(MISTRAL_MODELS, DEFAULT_MISTRAL),
  'mistral-sub': rosterPolicy(LECHAT_MODELS, DEFAULT_LECHAT_MODEL),
}

/* Fall back to the first configured model if the saved choice was removed. */
function customPolicy(config: CustomProviderConfig): ModelPolicy {
  const isKnown = (model: string) => config.models.some((option) => option.id === model)
  return {
    resolve: (model) => (model && isKnown(model) ? model : (config.models[0]?.id ?? '')),
    isKnown,
  }
}

type PolicySubject = Pick<ModelAccount, 'kind' | 'custom' | 'userId'> &
  Partial<Pick<ModelAccount, 'accountId' | 'plan' | 'connectedAt'>>

function policyFor(account: PolicySubject): ModelPolicy {
  if (account.kind === 'mistral-sub') return mistralSubPolicy(account)
  if (isBuiltinAccountKind(account.kind)) return MODEL_POLICY[account.kind]
  if (!account.custom) throw new Error(`${account.kind} has no provider description`)
  return customPolicy(account.custom)
}

function mistralSubPolicy(account: PolicySubject): ModelPolicy {
  const menu = () => cachedLechatMenu(account) ?? LECHAT_MODELS
  const isKnown = (model: string) => LECHAT_MODELS.some((o) => o.id === model) || menu().some((o) => o.id === model)
  return {
    /* A saved choice outlives this process's catalog cache. An unavailable
       model must fail explicitly, never silently run a different one. */
    resolve: (model) => model || DEFAULT_LECHAT_MODEL,
    isKnown,
  }
}

export function accountModelFor(account: PolicySubject & Pick<ModelAccount, 'model'>): string {
  return policyFor(account).resolve(account.model)
}

function isKnownAccountModel(account: PolicySubject, model: string): boolean {
  return policyFor(account).isKnown(model)
}

export function runsAgent(account: Pick<ModelAccount, 'custom'>): boolean {
  return !account.custom || !drawsOnly(account.custom)
}

export function customModelFor(account: ModelAccount): CustomModel | undefined {
  const model = accountModelFor(account)
  return account.custom?.models.find((option) => option.id === model)
}

/** Apply the card's choices to this run only. */
export function accountWithPick(account: ModelAccount, pick: RunnerPick | undefined): ModelAccount {
  if (!pick || pick.provider !== account.kind) return account
  return {
    ...account,
    ...(pick.model && (account.kind === 'mistral-sub' || isKnownAccountModel(account, pick.model))
      ? { model: pick.model }
      : {}),
    ...(takesReasoningEffort(account.kind) && isAccountEffort(account.kind, pick.effort)
      ? { effort: pick.effort }
      : {}),
  }
}

/** For roster-based providers, assume unknown models cannot accept screenshots. */
export function accountVisionFor(account: PolicySubject & Pick<ModelAccount, 'model'>): boolean {
  const model = accountModelFor(account)
  if (account.kind === 'mistral-sub') return lechatModelFor(account)?.vision ?? false
  if (account.custom) return account.custom.models.find((option) => option.id === model)?.vision ?? false
  if (!isBuiltinAccountKind(account.kind)) return false
  const roster = ROSTERS[account.kind]
  const menu = roster ?? (account.kind === 'gemini-key' ? GEMINI_MODELS : null)
  if (!menu) return true
  const option = menu.find((entry) => entry.id === model)
  if (option) return option.vision
  return !roster
}

export async function setAccountModel(userId: string, kind: ModelAccountKind, model: string): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  if (kind === 'mistral-sub') await lechatMenu(account)
  if (!isKnownAccountModel(account, model)) throw new Error('unknown model')
  await savePick(account, { model })
}

export async function setAccountEffort(userId: string, kind: ModelAccountKind, effort: string): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  if (!takesReasoningEffort(account.kind)) throw new Error('only OpenAI and Le Chat accounts take a reasoning effort')
  if (!isAccountEffort(kind, effort)) throw new Error('unknown reasoning effort')
  if (kind === 'mistral-sub') {
    await lechatMenu(account)
    if (!lechatModelFor(account)?.efforts?.includes(effort)) throw new Error('unsupported reasoning effort')
  }
  await savePick(account, { reasoningEffort: effort })
}

export async function setAccountEnabled(userId: string, kind: ModelAccountKind, enabled: boolean): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  await savePick(account, { enabled })
}

/** A reconnect can change the organization or workspace while a model choice is being validated. */
function mistralConnectionWhere(account: Pick<ModelAccount, 'connectedAt' | 'accountId' | 'plan'>) {
  return and(
    eq(modelAccounts.connectedAt, account.connectedAt),
    account.accountId ? eq(modelAccounts.accountId, account.accountId) : isNull(modelAccounts.accountId),
    account.plan ? eq(modelAccounts.plan, account.plan) : isNull(modelAccounts.plan),
  )
}

/** A whole-row update could overwrite a concurrent token refresh or another preference change. */
async function savePick(
  account: Pick<ModelAccount, 'userId' | 'kind' | 'connectedAt' | 'accountId' | 'plan'>,
  pick: { model: string } | { reasoningEffort: string } | { enabled: boolean },
): Promise<void> {
  const written = await db
    .update(modelAccounts)
    .set({ ...pick, updatedAt: Date.now() })
    .where(
      and(
        eq(modelAccounts.userId, account.userId),
        eq(modelAccounts.kind, account.kind),
        account.kind === 'mistral-sub' ? mistralConnectionWhere(account) : undefined,
      ),
    )
    .returning({ userId: modelAccounts.userId })
  if (!written.length) throw new Error('the connected account changed — pick again')
}

async function save(account: Omit<ModelAccount, 'connectedAt' | 'enabled'>): Promise<void> {
  const now = Date.now()
  const row = {
    userId: account.userId,
    kind: account.kind,
    accountId: account.accountId ?? null,
    email: account.email ?? null,
    plan: account.plan ?? null,
    accessToken: account.accessToken ?? null,
    refreshToken: account.refreshToken ?? null,
    expiresAt: account.expiresAt ?? null,
    apiKey: account.apiKey ?? null,
    model: account.model ?? null,
    reasoningEffort: account.effort ?? null,
    enabled: true,
    connectedAt: now,
    updatedAt: now,
  }
  await db
    .insert(modelAccounts)
    .values(row)
    .onConflictDoUpdate({
      target: [modelAccounts.userId, modelAccounts.kind],
      set: {
        enabled: true,
        /* Each sign-in needs its own catalog and token snapshots. */
        ...(account.kind === 'mistral-sub' ? { connectedAt: now } : {}),
        accountId: row.accountId,
        email: row.email,
        plan: row.plan,
        accessToken: row.accessToken,
        refreshToken: row.refreshToken,
        expiresAt: row.expiresAt,
        apiKey: row.apiKey,
        model: row.model,
        reasoningEffort: row.reasoningEffort,
        updatedAt: row.updatedAt,
      },
    })
  capture(row.userId, 'agent_connected', { kind: row.kind })
  if (account.kind === 'mistral-sub') clearLechatCatalog(account.userId)
}

export async function disconnect(userId: string, kind: ModelAccountKind): Promise<void> {
  await db.delete(modelAccounts).where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  if (kind === 'mistral-sub') clearLechatCatalog(userId)
}

interface RefreshedTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  accountId?: string
  plan?: string
}

/** Update only token columns on an existing row. An upsert could undo a disconnect or a concurrent model change. */
async function saveRefreshedTokens(
  userId: string,
  kind: ModelAccountKind,
  tokens: RefreshedTokens,
  source?: ModelAccount & { sealedRefreshToken: string | null },
): Promise<void> {
  const update = db
    .update(modelAccounts)
    .set({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
      ...(tokens.plan ? { plan: tokens.plan } : {}),
      updatedAt: Date.now(),
    })
    .where(
      and(
        eq(modelAccounts.userId, userId),
        eq(modelAccounts.kind, kind),
        source ? mistralConnectionWhere(source) : undefined,
        /* sealedText encrypts with a fresh IV on every write: compare the
           exact stored ciphertext, bypassing its parameter encoder. */
        source ? sql`${modelAccounts.refreshToken} = ${source.sealedRefreshToken}` : undefined,
      ),
    )
  if (source) {
    const written = await update.returning({ userId: modelAccounts.userId })
    if (!written.length) throw new ModelConfigurationError('Your Le Chat connection changed. Retry this task.')
  } else {
    await update
  }
}

interface PendingAuth {
  provider: 'chatgpt' | 'mistral-sub'
  userId: string
  verifier: string
  at: number
}

const pending = new Map<string, PendingAuth>()
const PENDING_TTL_MS = 15 * 60_000

function sweepPending() {
  const cutoff = Date.now() - PENDING_TTL_MS
  for (const [state, entry] of pending) if (entry.at < cutoff) pending.delete(state)
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function beginChatgptAuth(userId: string): { url: string; state: string } {
  sweepPending()
  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(24))
  pending.set(state, { provider: 'chatgpt', userId, verifier, at: Date.now() })
  const url = new URL('/oauth/authorize', ISSUER)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', CLIENT_ID)
  url.searchParams.set('redirect_uri', REDIRECT_URI)
  url.searchParams.set('scope', 'openid profile email offline_access')
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('id_token_add_organizations', 'true')
  url.searchParams.set('codex_cli_simplified_flow', 'true')
  url.searchParams.set('state', state)
  return { url: url.toString(), state }
}

/** Remote users can paste the full redirect URL or just the code. */
export function parseAuthCode(input: string, provider = 'OpenAI'): { code: string; state?: string } {
  const raw = input.trim()
  if (!raw) throw new Error('Paste the URL you were redirected to (or the code from it)')
  if (raw.includes('://') || raw.startsWith('localhost')) {
    let url: URL
    try {
      url = new URL(raw.includes('://') ? raw : `http://${raw}`)
    } catch {
      throw new Error("That doesn't look like the redirect URL — copy the whole address bar")
    }
    const error = url.searchParams.get('error')
    if (error)
      throw new Error(`${provider} refused the connection: ${url.searchParams.get('error_description') || error}`)
    const code = url.searchParams.get('code')
    if (!code) throw new Error('That URL has no ?code= in it — copy the address you were redirected to')
    return { code, ...(url.searchParams.get('state') ? { state: url.searchParams.get('state')! } : {}) }
  }
  return { code: raw }
}

function equalState(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  error?: unknown
  error_description?: string
}

class TokenRequestError extends Error {
  readonly status: number
  readonly code: string | undefined
  constructor(message: string, status: number, code: string | undefined) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(new URL('/oauth/token', ISSUER), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': AUTH_USER_AGENT,
    },
    body: new URLSearchParams(form).toString(),
  })
  const text = await res.text()
  let body: TokenResponse
  try {
    body = JSON.parse(text) as TokenResponse
  } catch {
    throw new Error(`OpenAI returned an unreadable token response (${res.status})`)
  }
  if (!res.ok || body.error) {
    /* The provider can return an error string or an object. */
    throw new TokenRequestError(
      describe(body.error_description) || describe(body.error) || `OpenAI rejected this (${res.status})`,
      res.status,
      errorCode(body.error),
    )
  }
  return body
}

function errorCode(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const code = record.code ?? record.type
  return typeof code === 'string' ? code : undefined
}

function describe(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['message', 'error_description', 'error', 'detail']) {
      if (typeof record[key] === 'string') return record[key]
    }
    return JSON.stringify(value).slice(0, 200)
  }
  return ''
}

interface IdTokenClaims {
  email?: string
  'https://api.openai.com/auth'?: {
    chatgpt_account_id?: string
    chatgpt_plan_type?: string
  }
}

/**
 * Decode only tokens received directly from the token endpoint. Reading claims here does not authenticate a
 * caller.
 */
function readIdToken(idToken: string | undefined): IdTokenClaims {
  if (!idToken) return {}
  const payload = idToken.split('.')[1]
  if (!payload) return {}
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as IdTokenClaims
  } catch {
    return {}
  }
}

export async function completeChatgptAuth(userId: string, pastedInput: string): Promise<void> {
  sweepPending()
  const { code, state } = parseAuthCode(pastedInput)
  /* A bare code has no state. Use only this user's latest pending attempt. */
  let entry: PendingAuth | undefined
  let entryState: string | undefined
  if (state) {
    for (const [candidate, value] of pending) {
      if (value.provider === 'chatgpt' && equalState(candidate, state)) {
        entry = value
        entryState = candidate
        break
      }
    }
    if (entry && entry.userId !== userId) entry = undefined
  } else {
    for (const [candidate, value] of pending) {
      if (value.userId !== userId || value.provider !== 'chatgpt') continue
      if (!entry || value.at > entry.at) {
        entry = value
        entryState = candidate
      }
    }
  }
  if (!entry || !entryState) throw new Error('That sign-in expired — start the connection again')
  pending.delete(entryState)
  return exchangeAndSave(userId, code, entry.verifier)
}

async function exchangeAndSave(
  userId: string,
  code: string,
  verifier: string,
  redirectUri: string = REDIRECT_URI,
): Promise<void> {
  const tokens = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: CLIENT_ID,
    code_verifier: verifier,
  })
  if (!tokens.access_token || !tokens.refresh_token) throw new Error('OpenAI did not return a usable token pair')
  const claims = readIdToken(tokens.id_token)
  const auth = claims['https://api.openai.com/auth'] ?? {}
  if (!auth.chatgpt_account_id) {
    throw new Error('That OpenAI account has no ChatGPT subscription attached — connect an API key instead')
  }
  await save({
    userId,
    kind: 'chatgpt',
    accountId: auth.chatgpt_account_id,
    ...(claims.email ? { email: claims.email } : {}),
    ...(auth.chatgpt_plan_type ? { plan: auth.chatgpt_plan_type } : {}),
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
  })
}

const DEVICE_VERIFICATION_URL = env.CHATGPT_DEVICE_URL ?? `${ISSUER}/codex/device`
/* Device codes are issued for a different redirect URI than the browser flow. */
const DEVICE_API = '/api/accounts'
const DEVICE_REDIRECT_URI = `${ISSUER}/deviceauth/callback`
const DEVICE_TTL_MS = 15 * 60_000

interface DeviceState extends DeviceFlow {
  at: number
  cancelled?: boolean
}

const deviceFlows = new Map<string, DeviceState>()

function sweepDeviceFlows() {
  const cutoff = Date.now() - DEVICE_TTL_MS
  for (const [userId, flow] of deviceFlows) if (flow.at < cutoff) deviceFlows.delete(userId)
}

async function deviceRequest(path: string, body: Record<string, string>): Promise<Response> {
  return fetch(new URL(`${DEVICE_API}${path}`, ISSUER), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': AUTH_USER_AGENT },
    body: JSON.stringify(body),
  })
}

export async function beginDeviceAuth(userId: string): Promise<DeviceFlow> {
  sweepDeviceFlows()
  cancelDeviceAuth(userId)
  const res = await deviceRequest('/deviceauth/usercode', { client_id: CLIENT_ID })
  const text = await res.text()
  if (!res.ok) {
    /* A blocked request can look like a disabled device flow. Report it separately. */
    if (text.includes('Just a moment') || text.includes('challenges.cloudflare.com')) {
      throw new Error('OpenAI blocked this server from starting a device sign-in. Use the browser sign-in instead.')
    }
    throw new Error(
      res.status === 403 || res.status === 401
        ? 'OpenAI refused to issue a device code. Turn on "device code authorization" in ChatGPT → Settings → Security (workspace members need an admin to allow it), then try again.'
        : `OpenAI could not start a device sign-in (${res.status}). ${describe(text) || ''}`.trim(),
    )
  }
  let parsed: { device_auth_id?: string; user_code?: string; usercode?: string; interval?: number }
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('OpenAI returned an unreadable device-code response')
  }
  const deviceAuthId = parsed.device_auth_id
  const userCode = parsed.user_code || parsed.usercode
  if (!deviceAuthId || !userCode) throw new Error('OpenAI did not return a device code')

  const flow: DeviceState = {
    userCode,
    verificationUrl: DEVICE_VERIFICATION_URL,
    status: 'pending',
    at: Date.now(),
  }
  deviceFlows.set(userId, flow)
  void pollDeviceAuth(userId, flow, deviceAuthId, userCode, Math.max(1, Number(parsed.interval) || 5) * 1000)
  return { userCode: flow.userCode, verificationUrl: flow.verificationUrl, status: 'pending' }
}

async function pollDeviceAuth(
  userId: string,
  own: DeviceState,
  deviceAuthId: string,
  userCode: string,
  intervalMs: number,
) {
  const deadline = Date.now() + DEVICE_TTL_MS
  /* A restarted sign-in replaces the flow. Ignore results from the earlier poller. */
  const live = () => (!own.cancelled && deviceFlows.get(userId) === own ? own : null)
  const fail = (message: string) => {
    const flow = live()
    if (flow) Object.assign(flow, { status: 'error', error: message })
  }
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
    if (!live()) return
    let res: Response
    try {
      res = await deviceRequest('/deviceauth/token', { device_auth_id: deviceAuthId, user_code: userCode })
    } catch {
      continue // transient network trouble: keep waiting rather than giving up
    }
    /* Both statuses can mean approval is still pending. */
    if (res.status === 403 || res.status === 404) continue
    if (!res.ok) {
      fail(`OpenAI rejected the device sign-in (${res.status})`)
      return
    }
    let granted: { authorization_code?: string; code_verifier?: string }
    try {
      granted = (await res.json()) as typeof granted
    } catch {
      fail('OpenAI returned an unreadable approval')
      return
    }
    if (!granted.authorization_code || !granted.code_verifier) {
      fail('OpenAI approved the sign-in but returned no authorization code')
      return
    }
    try {
      await exchangeAndSave(userId, granted.authorization_code, granted.code_verifier, DEVICE_REDIRECT_URI)
      const done = live()
      if (done) done.status = 'connected'
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Could not finish connecting that account')
    }
    return
  }
  fail('That code expired before it was approved — start again.')
}

export function deviceAuthStatus(userId: string): DeviceFlow | null {
  sweepDeviceFlows()
  const flow = deviceFlows.get(userId)
  if (!flow) return null
  return {
    userCode: flow.userCode,
    verificationUrl: flow.verificationUrl,
    status: flow.status,
    ...(flow.error ? { error: flow.error } : {}),
  }
}

export function cancelDeviceAuth(userId: string) {
  const flow = deviceFlows.get(userId)
  if (flow) flow.cancelled = true
  deviceFlows.delete(userId)
}

/**
 * Le Chat uses the ID token as the inference bearer and requires the organization and workspace in the request
 * headers.
 */

const MISTRAL_ISSUER = env.MISTRAL_OAUTH_ISSUER
const MISTRAL_CLIENT_ID = env.MISTRAL_OAUTH_CLIENT_ID
const MISTRAL_REDIRECT_URI = env.MISTRAL_OAUTH_REDIRECT_URI
const MISTRAL_API = env.MISTRAL_API_URL.replace(/\/+$/, '')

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
  sweepPending()
  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(24))
  pending.set(state, { provider: 'mistral-sub', userId, verifier, at: Date.now() })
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

interface MistralTokens {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

async function mistralTokenRequest(form: Record<string, string>): Promise<MistralTokens> {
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

class MistralTokenError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, description: string) {
    super(description)
    this.name = 'MistralTokenError'
    this.status = status
    this.code = code
  }
}

interface IdTokenClaims {
  sub?: string
  email?: string
  exp?: number
}

function readMistralIdToken(idToken: string | undefined): IdTokenClaims {
  if (!idToken) return {}
  const payload = idToken.split('.')[1]
  if (!payload) return {}
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as IdTokenClaims
  } catch {
    return {}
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

interface CatalogEntry {
  id?: string
  label?: string
  description?: string | null
  publisher?: string | null
  recommended?: boolean
  capabilities?: { completion_chat?: boolean; function_calling?: boolean; vision?: boolean }
  parameters?: { reasoning?: unknown }
}

const lechatCatalogCache = new Map<string, { userId: string; at: number; menu: ModelOption[] }>()
const LECHAT_CATALOG_TTL_MS = 30 * 60_000

function lechatAccountKey(account: PolicySubject): string {
  return JSON.stringify([account.userId, account.accountId, account.plan, account.connectedAt])
}

function clearLechatCatalog(userId: string): void {
  for (const [key, entry] of lechatCatalogCache) if (entry.userId === userId) lechatCatalogCache.delete(key)
}

function cachedLechatMenu(account: PolicySubject): ModelOption[] | undefined {
  const hit = lechatCatalogCache.get(lechatAccountKey(account))
  return hit && Date.now() - hit.at < LECHAT_CATALOG_TTL_MS ? hit.menu : undefined
}

/** Catalogs are account-specific. Only chat models with tool support can run the agent. */
export async function lechatMenu(account: ModelAccount): Promise<ModelOption[]> {
  if (isSignedOut(account)) return LECHAT_MODELS
  const cached = cachedLechatMenu(account)
  if (cached) return cached
  try {
    const live = await withFreshToken(account)
    if (!live.accessToken || !live.accountId || !live.plan) return LECHAT_MODELS
    const res = await fetch(`${MISTRAL_API}/model-catalog?surface=vibe-code`, {
      headers: {
        Authorization: `Bearer ${live.accessToken}`,
        'x-external-organization-id': live.accountId,
        'x-external-workspace-id': live.plan,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return LECHAT_MODELS
    const body = (await res.json()) as { models?: CatalogEntry[] }
    const menu = (body.models ?? [])
      .filter((m) => m.id && m.label && m.capabilities?.completion_chat && m.capabilities?.function_calling)
      .map((m) => ({
        id: m.id!,
        name: m.label!,
        blurb:
          m.description ??
          (m.publisher && m.publisher !== 'mistral'
            ? `${m.publisher} model hosted on Mistral`
            : 'On your Le Chat subscription'),
        vision: Boolean(m.capabilities?.vision),
        ...(m.recommended ? { recommended: true } : {}),
        ...(Array.isArray(m.parameters?.reasoning)
          ? { efforts: m.parameters.reasoning.filter((r): r is string => isAccountEffort('mistral-sub', r)) }
          : { efforts: [] }),
      }))
    if (menu.length === 0) return LECHAT_MODELS
    lechatCatalogCache.set(lechatAccountKey(account), { userId: account.userId, at: Date.now(), menu })
    return menu
  } catch {
    return LECHAT_MODELS
  }
}

export function lechatModelFor(account: PolicySubject & Pick<ModelAccount, 'model'>): ModelOption | undefined {
  const menu = cachedLechatMenu(account) ?? LECHAT_MODELS
  return menu.find((option) => option.id === accountModelFor(account))
}

/** A saved effort may be unavailable on the newly selected model. */
export function lechatEffortFor(account: ModelAccount): string | undefined {
  const supported = lechatModelFor(account)?.efforts
  if (!supported?.length) return undefined
  const want = effortFor(account)
  if (supported.includes(want)) return want
  return supported.includes('high') ? 'high' : supported.at(-1)
}

/** Store the organization and workspace in accountId and plan for subsequent requests. */
export async function completeMistralSubAuth(userId: string, pastedInput: string): Promise<void> {
  if (!mistralSubConnectEnabled()) throw new Error('Le Chat connections need MISTRAL_OAUTH_CLIENT_ID on this server')
  sweepPending()
  const { code, state } = parseAuthCode(pastedInput, 'Mistral')
  let entry: PendingAuth | undefined
  let entryState: string | undefined
  if (state) {
    for (const [candidate, value] of pending) {
      if (value.provider === 'mistral-sub' && equalState(candidate, state)) {
        if (value.userId === userId) {
          entry = value
          entryState = candidate
        }
        break
      }
    }
  } else {
    for (const [candidate, value] of pending) {
      if (value.userId !== userId || value.provider !== 'mistral-sub') continue
      if (!entry || value.at > entry.at) {
        entry = value
        entryState = candidate
      }
    }
  }
  if (!entry || !entryState) throw new Error('That sign-in expired — start the connection again')
  pending.delete(entryState)
  const tokens = await mistralTokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: MISTRAL_REDIRECT_URI,
    client_id: MISTRAL_CLIENT_ID!,
    code_verifier: entry.verifier,
  })
  if (!tokens.id_token || !tokens.refresh_token) throw new Error('Mistral did not return a usable token pair')
  const claims = readMistralIdToken(tokens.id_token)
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

const CALLBACK_PORT = env.CHATGPT_OAUTH_CALLBACK_PORT
const CATCHER_TTL_MS = PENDING_TTL_MS

let catcher: http.Server | null = null
let catcherTimer: NodeJS.Timeout | null = null

/* Provider errors can contain untrusted text. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="margin:0;display:grid;place-items:center;height:100vh;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#faf9f7;color:#121217"><div style="max-width:26rem;padding:2rem;text-align:center"><h1 style="font-size:1.35rem;margin:0 0 .5rem">${escapeHtml(title)}</h1><p style="margin:0;color:#5b5b63">${escapeHtml(body)}</p></div>`
}

function stopCatcher() {
  if (catcherTimer) clearTimeout(catcherTimer)
  catcherTimer = null
  catcher?.close()
  catcher = null
}

function userIdForState(state: string, provider: PendingAuth['provider']): string | undefined {
  for (const [candidate, value] of pending)
    if (value.provider === provider && equalState(candidate, state)) return value.userId
  return undefined
}

/** Bind only to loopback. If another sign-in owns the port, fall back to pasting the redirect URL. */
export function startCallbackCatcher(): Promise<boolean> {
  if (catcher) return Promise.resolve(true)
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${CALLBACK_PORT}`)
      const state = url.searchParams.get('state')
      const finish = (status: number, title: string, body: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(page(title, body))
      }
      if (!state || !url.searchParams.get('code')) {
        const error = url.searchParams.get('error')
        return finish(
          400,
          error ? 'Connection refused' : 'Nothing to do here',
          error
            ? `OpenAI reported: ${url.searchParams.get('error_description') || error}. You can close this tab and try again in Doop.`
            : 'This page only handles the ChatGPT sign-in redirect.',
        )
      }
      const userId = userIdForState(state, 'chatgpt')
      if (!userId) return finish(400, 'That sign-in expired', 'Start the connection again from Doop.')
      completeChatgptAuth(userId, url.toString()).then(
        () => {
          finish(200, 'ChatGPT connected', 'You can close this tab — Doop already knows. Back to designing.')
          stopCatcher()
        },
        (err: unknown) => {
          finish(400, "That didn't work", err instanceof Error ? err.message : 'Try connecting again from Doop.')
        },
      )
    })
    server.on('error', () => resolve(false))
    server.listen(CALLBACK_PORT, '127.0.0.1', () => {
      catcher = server
      catcherTimer = setTimeout(stopCatcher, CATCHER_TTL_MS)
      catcherTimer.unref?.()
      resolve(true)
    })
  })
}

const MISTRAL_CATCHER_PORT = env.MISTRAL_OAUTH_CALLBACK_PORT
let mistralCatcher: http.Server | null = null
let mistralCatcherTimer: NodeJS.Timeout | null = null

function stopMistralCatcher() {
  if (mistralCatcherTimer) clearTimeout(mistralCatcherTimer)
  mistralCatcherTimer = null
  mistralCatcher?.close()
  mistralCatcher = null
}

/** Le Chat has its own registered loopback port. */
export function startMistralCallbackCatcher(): Promise<boolean> {
  if (mistralCatcher) return Promise.resolve(true)
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${MISTRAL_CATCHER_PORT}`)
      const state = url.searchParams.get('state')
      const finish = (status: number, title: string, body: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(page(title, body))
      }
      if (!state || !url.searchParams.get('code')) {
        const error = url.searchParams.get('error')
        return finish(
          400,
          error ? 'Connection refused' : 'Nothing to do here',
          error
            ? `Mistral reported: ${url.searchParams.get('error_description') || error}. You can close this tab and try again in Doop.`
            : 'This page only handles the Le Chat sign-in redirect.',
        )
      }
      const userId = userIdForState(state, 'mistral-sub')
      if (!userId) return finish(400, 'That sign-in expired', 'Start the connection again from Doop.')
      completeMistralSubAuth(userId, url.toString()).then(
        () => {
          finish(200, 'Le Chat connected', 'You can close this tab — Doop already knows. Back to designing.')
          stopMistralCatcher()
        },
        (err: unknown) => {
          finish(400, "That didn't work", err instanceof Error ? err.message : 'Try connecting again from Doop.')
        },
      )
    })
    server.on('error', () => resolve(false))
    server.listen(MISTRAL_CATCHER_PORT, '127.0.0.1', () => {
      mistralCatcher = server
      mistralCatcherTimer = setTimeout(stopMistralCatcher, CATCHER_TTL_MS)
      mistralCatcherTimer.unref?.()
      resolve(true)
    })
  })
}

/* Check only the key's shape here. The first request establishes whether the provider accepts it. */
const KEY_SHAPES: Partial<Record<AccountKindName, { test(key: string): boolean; hint: string }>> = {
  'openai-key': {
    test: (key) => key.startsWith('sk-'),
    hint: 'That does not look like an OpenAI API key (they start with "sk-")',
  },
  'anthropic-key': {
    test: (key) => key.startsWith('sk-ant-') && !/\s/.test(key),
    hint: 'That does not look like an Anthropic API key (they start with "sk-ant-")',
  },
  'openrouter-key': {
    test: (key) => key.startsWith('sk-or-') && !/\s/.test(key),
    hint: 'That does not look like an OpenRouter API key (they start with "sk-or-")',
  },
  'gemini-key': {
    /* Avoid requiring a provider-specific prefix that may change. */
    test: (key) => key.length >= 30 && !/\s/.test(key),
    hint: 'That does not look like a Gemini API key (a long single token, usually starting with "AIza")',
  },
  'deepseek-key': {
    test: (key) => key.startsWith('sk-') && key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a DeepSeek API key (they start with "sk-")',
  },
  'kimi-key': {
    test: (key) => key.startsWith('sk-') && key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Kimi API key (they start with "sk-")',
  },
  'kimi-code': {
    test: (key) => key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Kimi Code key (copy it from the Kimi Code console)',
  },
  'mistral-key': {
    test: (key) => key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Mistral API key (copy it from the Mistral console, La Plateforme)',
  },
}

async function connectKey(userId: string, kind: AccountKindName, apiKey: string): Promise<void> {
  const key = apiKey.trim()
  const shape = KEY_SHAPES[kind]
  if (!shape) throw new Error(`${kind} accounts do not connect with an API key`)
  if (!shape.test(key)) throw new Error(shape.hint)
  const previous = await getAccount(userId, kind)
  await save({
    userId,
    kind,
    apiKey: key,
    /* Preserve the model and effort when rotating a key. */
    ...(previous ? { model: previous.model, effort: previous.effort } : {}),
  })
}

export function connectApiKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'openai-key', apiKey)
}

export function connectAnthropicKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'anthropic-key', apiKey)
}

export function connectOpenRouterKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'openrouter-key', apiKey)
}

export function connectGeminiKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'gemini-key', apiKey)
}

export function connectDeepSeekKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'deepseek-key', apiKey)
}

export function connectKimiKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'kimi-key', apiKey)
}

export function connectKimiCodeKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'kimi-code', apiKey)
}

export function connectMistralKey(userId: string, apiKey: string): Promise<void> {
  return connectKey(userId, 'mistral-key', apiKey)
}

/** Undefined keeps the stored value. */
export interface CustomProviderSecrets {
  apiKey?: string
  headers?: Record<string, string>
}

function newCustomKind(): CustomProviderKind {
  return `${CUSTOM_PROVIDER_PREFIX}${randomBytes(9).toString('hex')}`
}

/** Generate the provider ID here so the caller cannot choose which account to replace. */
export async function connectCustomProvider(
  userId: string,
  config: CustomProviderConfig,
  secrets: CustomProviderSecrets,
): Promise<CustomProviderKind> {
  const kind = newCustomKind()
  const now = Date.now()
  /* Serialize the count and insert so concurrent connections cannot exceed the per-user limit. */
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`custom-providers:${userId}`}))`)
    const existing = await tx
      .select({ kind: modelAccounts.kind })
      .from(modelAccounts)
      .where(and(eq(modelAccounts.userId, userId), like(modelAccounts.kind, `${CUSTOM_PROVIDER_PREFIX}%`)))
    if (existing.length >= MAX_CUSTOM_PROVIDERS) {
      throw new Error(`You can connect at most ${MAX_CUSTOM_PROVIDERS} custom providers`)
    }
    await tx.insert(modelAccounts).values({
      userId,
      kind,
      apiKey: secrets.apiKey || null,
      custom: config,
      customHeaders: secrets.headers && Object.keys(secrets.headers).length ? JSON.stringify(secrets.headers) : null,
      model: config.models[0]?.id ?? null,
      enabled: true,
      connectedAt: now,
      updatedAt: now,
    })
  })
  return kind
}

export async function updateCustomProvider(
  userId: string,
  kind: CustomProviderKind,
  config: CustomProviderConfig,
  secrets: CustomProviderSecrets,
): Promise<void> {
  const written = await db
    .update(modelAccounts)
    .set({
      custom: config,
      ...(secrets.apiKey !== undefined ? { apiKey: secrets.apiKey || null } : {}),
      ...(secrets.headers !== undefined
        ? { customHeaders: Object.keys(secrets.headers).length ? JSON.stringify(secrets.headers) : null }
        : {}),
      updatedAt: Date.now(),
    })
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
    .returning({ userId: modelAccounts.userId })
  if (!written.length) throw new Error('that provider is not connected')
}

/* Concurrent runs must share one refresh because the token can be single-use. */
const refreshing = new Map<string, Promise<RefreshedTokens>>()
const REFRESH_MARGIN_MS = 120_000
const DAY_MS = 86_400_000

const CHATGPT_SIGNED_OUT = 'Your ChatGPT sign-in has expired. Reconnect ChatGPT in Settings → Doop Agent, then retry.'
const LECHAT_SIGNED_OUT =
  'Your Le Chat sign-in has expired. Reconnect your Le Chat account in Settings → Doop Agent, then retry.'

/* A client configuration error must never sign the user out. */
const CLIENT_ERRORS = new Set(['invalid_client', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope'])

export async function withFreshToken(account: ModelAccount): Promise<ModelAccount> {
  if (account.kind === 'mistral-sub') {
    if (!account.refreshToken) {
      throw new ModelConfigurationError(LECHAT_SIGNED_OUT)
    }
    return { ...account, ...(await refreshedMistralTokens(account)) }
  }
  if (account.kind !== 'chatgpt') return account
  if (!account.refreshToken) throw new ModelConfigurationError(CHATGPT_SIGNED_OUT)
  if (isLive(account)) return account
  /* Share only credentials across runs. Each run keeps its model and effort. */
  return { ...account, ...(await refreshedTokens(account.userId)) }
}

function isLive(account: ModelAccount): account is ModelAccount & { accessToken: string; expiresAt: number } {
  return !!account.accessToken && (account.expiresAt ?? 0) - REFRESH_MARGIN_MS > Date.now()
}

function refreshedTokens(userId: string): Promise<RefreshedTokens> {
  const inFlight = refreshing.get(userId)
  if (inFlight) return inFlight
  const task = (async (): Promise<RefreshedTokens> => {
    /* A previous turn may already have spent the refresh token in the caller's snapshot. */
    const stored = await getAccount(userId, 'chatgpt')
    if (!stored?.refreshToken) throw new ModelConfigurationError(CHATGPT_SIGNED_OUT)
    if (isLive(stored)) {
      return {
        accessToken: stored.accessToken,
        refreshToken: stored.refreshToken,
        expiresAt: stored.expiresAt,
        ...(stored.accountId ? { accountId: stored.accountId } : {}),
        ...(stored.plan ? { plan: stored.plan } : {}),
      }
    }
    let tokens: TokenResponse
    try {
      tokens = await tokenRequest({
        grant_type: 'refresh_token',
        client_id: CLIENT_ID,
        refresh_token: stored.refreshToken,
        scope: 'openid profile email',
      })
    } catch (err) {
      /* Sign out only on a rejected grant. Network, provider and client failures may be temporary. */
      const refused =
        err instanceof TokenRequestError &&
        (err.status === 400 || err.status === 401) &&
        !(err.code && CLIENT_ERRORS.has(err.code))
      if (!refused) throw err
      await signOut(stored)
      const days = (from: number | undefined) =>
        from == null ? '?' : Math.max(0, Math.floor((Date.now() - from) / DAY_MS))
      console.warn(
        `[model-accounts] OpenAI refused the ChatGPT sign-in of user=${userId} status=${err.status} code=${err.code ?? '-'} connectedDays=${days(stored.connectedAt)} pastExpiryDays=${days(stored.expiresAt)}: ${err.message}`,
      )
      throw new ModelConfigurationError(CHATGPT_SIGNED_OUT, { cause: err })
    }
    if (!tokens.access_token) throw new Error('OpenAI did not return a refreshed access token')
    const claims = readIdToken(tokens.id_token)
    const auth = claims['https://api.openai.com/auth'] ?? {}
    const fresh: RefreshedTokens = {
      accessToken: tokens.access_token,
      /* Keep the current refresh token when the provider omits a replacement. */
      refreshToken: tokens.refresh_token || stored.refreshToken,
      expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
      ...(auth.chatgpt_account_id ? { accountId: auth.chatgpt_account_id } : {}),
      ...(auth.chatgpt_plan_type ? { plan: auth.chatgpt_plan_type } : {}),
    }
    await saveRefreshedTokens(userId, 'chatgpt', fresh)
    return fresh
  })().finally(() => refreshing.delete(userId))
  refreshing.set(userId, task)
  return task
}

function refreshedMistralTokens(account: ModelAccount): Promise<RefreshedTokens> {
  const key = `mistral:${lechatAccountKey(account)}`
  const inFlight = refreshing.get(key)
  if (inFlight) return inFlight
  const task = (async (): Promise<RefreshedTokens> => {
    /* Read both forms together so the conditional write matches the exact credential being refreshed. */
    const [row] = await db
      .select({
        ...getTableColumns(modelAccounts),
        sealedRefreshToken: sql<string | null>`${modelAccounts.refreshToken}`,
      })
      .from(modelAccounts)
      .where(and(eq(modelAccounts.userId, account.userId), eq(modelAccounts.kind, account.kind)))
    const stored = row ? { ...baseAccount(row, 'mistral-sub'), sealedRefreshToken: row.sealedRefreshToken } : null
    if (!stored || lechatAccountKey(stored) !== lechatAccountKey(account)) {
      throw new ModelConfigurationError('Your Le Chat connection changed. Retry this task.')
    }
    if (!stored.refreshToken) throw new ModelConfigurationError(LECHAT_SIGNED_OUT)
    if (isLive(stored)) {
      return {
        accessToken: stored.accessToken,
        refreshToken: stored.refreshToken,
        expiresAt: stored.expiresAt,
      }
    }
    const refreshToken = stored.refreshToken
    let tokens: MistralTokens
    try {
      tokens = await mistralTokenRequest({
        grant_type: 'refresh_token',
        client_id: MISTRAL_CLIENT_ID!,
        refresh_token: refreshToken,
      })
    } catch (err) {
      if (
        err instanceof MistralTokenError &&
        (err.status === 400 || err.status === 401) &&
        err.code === 'invalid_grant'
      ) {
        await signOut(stored, stored.sealedRefreshToken)
        throw new ModelConfigurationError(LECHAT_SIGNED_OUT, { cause: err })
      }
      throw err
    }
    if (!tokens.id_token) throw new Error('Mistral did not return a refreshed id token')
    const claims = readMistralIdToken(tokens.id_token)
    const fresh: RefreshedTokens = {
      accessToken: tokens.id_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresAt: claims.exp ? claims.exp * 1000 : Date.now() + (tokens.expires_in ?? 3600) * 1000,
    }
    await saveRefreshedTokens(account.userId, account.kind, fresh, stored)
    return fresh
  })().finally(() => refreshing.delete(key))
  refreshing.set(key, task)
  return task
}

/** Clear only the rejected credentials. A concurrent reconnect must keep its new tokens. */
async function signOut(refused: ModelAccount, sealedRefreshToken?: string | null): Promise<void> {
  await db
    .update(modelAccounts)
    .set({ accessToken: null, refreshToken: null, expiresAt: null, updatedAt: Date.now() })
    .where(
      and(
        eq(modelAccounts.userId, refused.userId),
        eq(modelAccounts.kind, refused.kind),
        refused.kind === 'mistral-sub'
          ? and(mistralConnectionWhere(refused), sql`${modelAccounts.refreshToken} = ${sealedRefreshToken}`)
          : refused.expiresAt == null
            ? isNull(modelAccounts.expiresAt)
            : eq(modelAccounts.expiresAt, refused.expiresAt),
      ),
    )
  if (refused.kind === 'mistral-sub') lechatCatalogCache.delete(lechatAccountKey(refused))
}
