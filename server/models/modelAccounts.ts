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
  type ModelOption,
} from '../../shared/modelMenu.ts'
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

/**
 * "Bring your own model": a user connects their ChatGPT subscription (or an
 * OpenAI API key) so the Doop Agent keeps working once their free tasks are
 * spent. One row per user and provider kind, so several can be connected at
 * once; each can be switched off without losing its credential, and
 * `agentDefaults.ts` says which one runs work nobody picked a connection for.
 * The tokens live only here and are never sent to a browser.
 *
 * The ChatGPT path uses the same OAuth clients the Codex CLI does, against
 * auth.openai.com, with inference through ChatGPT's Codex backend. OpenAI
 * registers no redirect URI for a hosted app, so the browser flow can only
 * redirect to a loopback URL — which gives three ways in, cheapest first:
 *
 *  - Doop and the browser on the same machine (local dev, self-host, desktop):
 *    we listen on 127.0.0.1:1455 ourselves and catch the redirect. Nothing to
 *    copy, and no account setting to turn on.
 *  - Doop hosted elsewhere: the device flow (`codex login --device-auth`),
 *    which has no redirect at all — the user types a short code at
 *    auth.openai.com and this process polls until they approve. Needs "device
 *    code authorization" enabled on their ChatGPT account.
 *  - Fallback when device codes are disallowed: the browser flow anyway, with
 *    the user pasting the dead loopback page's URL back to us.
 *
 * All three end at the same PKCE code exchange, server-side: we never see the
 * user's OpenAI password, and disconnecting deletes the row.
 *
 * Worth knowing before you ship this: driving a ChatGPT subscription from a
 * third-party server is not something OpenAI's terms sanction, and heavy use
 * can get an account rate-limited or suspended. The API-key path is the
 * boring, fully supported alternative and shares everything downstream.
 */

const ISSUER = env.CHATGPT_OAUTH_ISSUER
/* the Codex CLI's public client; overridable if OpenAI ever issues our own */
const CLIENT_ID = env.CHATGPT_OAUTH_CLIENT_ID
/* fixed by the client registration above — the browser will fail to load it,
   which is fine: the authorization code is in the URL by then */
const REDIRECT_URI = env.CHATGPT_OAUTH_REDIRECT_URI
/* auth.openai.com sits behind a bot filter that challenges a default Node
   fetch — an ordinary product User-Agent passes where no header at all does */
const AUTH_USER_AGENT = env.CHATGPT_AUTH_USER_AGENT

/** The providers Doop knows by name. */
export type BuiltinAccountKind =
  | 'chatgpt'
  | 'openai-key'
  | 'anthropic-key'
  | 'openrouter-key'
  | 'gemini-key'
  | 'deepseek-key'
  | 'kimi-key'
  | 'kimi-code'
  | 'mistral-key'
  | 'mistral-sub'

/** A built-in provider, or one a person connected by URL (`custom:<id>`). */
export type AccountKind = BuiltinAccountKind | CustomProviderKind

const ACCOUNT_KINDS: readonly string[] = [
  'chatgpt',
  'openai-key',
  'anthropic-key',
  'openrouter-key',
  'gemini-key',
  'deepseek-key',
  'kimi-key',
  'kimi-code',
  'mistral-key',
  'mistral-sub',
] satisfies BuiltinAccountKind[]

export interface ModelAccount {
  userId: string
  kind: AccountKind
  accountId?: string
  email?: string
  plan?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  apiKey?: string
  /** model tier the user picked; unset = the server default */
  model?: string
  /** Provider reasoning effort the user picked; unset = the server default */
  effort?: string
  /** off keeps the credential but takes the account out of use */
  enabled: boolean
  connectedAt: number
  /** a custom provider's description; set exactly when the kind is custom */
  custom?: CustomProviderConfig
  /** a custom provider's extra request headers */
  headers?: Record<string, string>
}

/** A custom provider as Settings shows it: the description, which headers
 *  are set and whether there is a key, never their values. */
interface CustomProviderStatus extends CustomProviderConfig {
  headerNames: string[]
  hasKey: boolean
}

/** What the browser is allowed to know about one account: never a token. */
export interface AccountStatus {
  kind: AccountKind
  enabled: boolean
  email?: string
  plan?: string
  /** the model tier in effect, resolved (never null in a status) */
  model?: string
  /** the reasoning effort in effect, resolved; only the OpenAI kinds have one */
  effort?: string
  connectedAt: number
  /** The subscription sign-in was refused; it runs nothing until reconnected. */
  signedOut?: true
  custom?: CustomProviderStatus
}

function isBuiltinAccountKind(value: unknown): value is BuiltinAccountKind {
  return typeof value === 'string' && ACCOUNT_KINDS.includes(value)
}

export function isAccountKind(value: unknown): value is AccountKind {
  return isBuiltinAccountKind(value) || isCustomProviderKind(value)
}

/* Le Chat takes the effort too: it rides the request as Mistral's
   `reasoning_effort` wire value (low/medium/high/xhigh/… map straight over) */
const EFFORT_KINDS: readonly string[] = ['chatgpt', 'openai-key', 'mistral-sub']

function isAccountEffort(kind: AccountKind, value: unknown): value is string {
  return kind === 'mistral-sub'
    ? typeof value === 'string' && /^[a-z][a-z0-9_-]{0,19}$/.test(value)
    : isReasoningEffort(value)
}

export function takesReasoningEffort(kind: AccountKind): boolean {
  return EFFORT_KINDS.includes(kind)
}

export function chatgptConnectEnabled(): boolean {
  return !env.CHATGPT_CONNECT_DISABLED
}

/** Le Chat subscriptions need an OIDC client id; empty switches the
 *  connection off on this server. */
export function mistralSubConnectEnabled(): boolean {
  return Boolean(env.MISTRAL_OAUTH_CLIENT_ID)
}

/* ---------------------------------------------------------------- */
/* storage                                                          */
/* ---------------------------------------------------------------- */

/** A stored custom provider's description and headers, re-checked on the
 *  way out so a row written by another build can never run half-valid. */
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
    /* switched off by the operator, or unreadable: as if not connected */
    const custom = customOf(row)
    if (!custom) return null
    return { ...baseAccount(row, row.kind), ...custom }
  }
  if (!isBuiltinAccountKind(row.kind)) {
    /* a kind this build doesn't know (a rollback after an upgrade, say) —
       treating it as disconnected beats running it as the wrong provider */
    console.warn(`[doop-agent] ignoring model account with unknown kind "${row.kind}" for user ${row.userId}`)
    return null
  }
  return baseAccount(row, row.kind)
}

function baseAccount(row: typeof modelAccounts.$inferSelect, kind: AccountKind): ModelAccount {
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

/** Every account this person connected, switched on or off, oldest first. */
export async function getAccounts(userId: string): Promise<ModelAccount[]> {
  const rows = await db
    .select()
    .from(modelAccounts)
    .where(eq(modelAccounts.userId, userId))
    .orderBy(asc(modelAccounts.connectedAt))
  return rows.map(toAccount).filter((account): account is ModelAccount => account !== null)
}

/** One provider's account, switched on or off, or null when not connected. */
export async function getAccount(userId: string, kind: AccountKind): Promise<ModelAccount | null> {
  const [row] = await db
    .select()
    .from(modelAccounts)
    .where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  return row ? toAccount(row) : null
}

/** A subscription connection whose sign-in was refused: its dead tokens were
 *  dropped, and only connecting again brings it back. */
export function isSignedOut(account: ModelAccount): boolean {
  return (account.kind === 'chatgpt' || account.kind === 'mistral-sub') && !account.refreshToken
}

export function statusOf(account: ModelAccount): AccountStatus {
  return {
    kind: account.kind,
    enabled: account.enabled,
    ...(account.email ? { email: account.email } : {}),
    ...(account.plan ? { plan: account.plan } : {}),
    /* resolved, so the UI shows what will actually run rather than "default" */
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

/* the kinds whose menu is a hand-checked roster and nothing else: the roster's
   vision flags are all the run-time check knows about their models */
const ROSTERS: Partial<Record<BuiltinAccountKind, ModelOption[]>> = {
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

/* per-kind model policy: how a stored (possibly unset or stale) model id
   resolves to the one that will run, and which ids the picker may set */
const MODEL_POLICY: Record<BuiltinAccountKind, ModelPolicy> = {
  /* the catalog-backed kinds take any id shaped like their provider's: the
     picker offers what the provider's catalog lists (server/models/modelCatalog.ts)
     and the run is the final check, as it always was */
  chatgpt: { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  'openai-key': { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  /* any Claude id the catalog offered (or the user typed) runs as is; an
     unset model, or a Claude Code alias saved by an older build, falls back
     to the curated default — the Messages API takes full ids only */
  'anthropic-key': {
    resolve: (model) => (model && CLAUDE_API_MODEL.test(model) ? model : DEFAULT_ANTHROPIC_MODEL),
    isKnown: (model) => CLAUDE_API_MODEL.test(model),
  },
  /* OpenRouter keeps its curated roster: the roster's vision flags are what
     the run-time check knows, and its catalog mixes in text-only models */
  'openrouter-key': rosterPolicy(OPENROUTER_MODELS, DEFAULT_OPENROUTER),
  'gemini-key': {
    resolve: (model) => model || DEFAULT_GEMINI,
    isKnown: (model) => GEMINI_API_MODEL.test(model),
  },
  /* DeepSeek and Kimi too: their catalogs list ids without saying which see images */
  'deepseek-key': rosterPolicy(DEEPSEEK_MODELS, DEFAULT_DEEPSEEK),
  'kimi-key': rosterPolicy(KIMI_MODELS, DEFAULT_KIMI),
  'kimi-code': rosterPolicy(KIMI_CODE_MODELS, DEFAULT_KIMI_CODE),
  /* Mistral too: its catalog lists embeddings, audio and OCR models alongside
     the chat ones, so the curated roster stays the whole menu */
  'mistral-key': rosterPolicy(MISTRAL_MODELS, DEFAULT_MISTRAL),
  /* The subscription uses its account-specific catalog in policyFor. */
  'mistral-sub': rosterPolicy(LECHAT_MODELS, DEFAULT_LECHAT_MODEL),
}

/* a custom provider runs the models its person listed, and only those: an
   unset or delisted pick runs on the first of them */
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
  /* a Le Chat subscription's roster is whatever the account's /model-catalog
     currently serves (cached below); the curated lineup is the fallback */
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

/** Whether the picker may set this id on this account. */
function isKnownAccountModel(account: PolicySubject, model: string): boolean {
  return policyFor(account).isKnown(model)
}

/** Whether this account can run the agent: every one but a custom provider
 *  that only draws images. */
export function runsAgent(account: Pick<ModelAccount, 'custom'>): boolean {
  return !account.custom || !drawsOnly(account.custom)
}

/** The custom provider model this account resolves to, with its flags. */
export function customModelFor(account: ModelAccount): CustomModel | undefined {
  const model = accountModelFor(account)
  return account.custom?.models.find((option) => option.id === model)
}

/** The account as one card asked to run it: the pick's model where the kind
 *  knows it, its effort where the kind has the dial, the account's own
 *  otherwise. The row is untouched; this is for one run. */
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

/** Whether the model this account resolves to can see images. An id off the
 *  curated menu (a server env override) is trusted to have vision except on
 *  the roster kinds, whose rosters mix text-only models — there the
 *  conservative answer is a degraded run rather than a 400 on the first
 *  screenshot. */
export function accountVisionFor(account: PolicySubject & Pick<ModelAccount, 'model'>): boolean {
  const model = accountModelFor(account)
  if (account.kind === 'mistral-sub') return lechatModelFor(account)?.vision ?? false
  /* a custom provider's models say for themselves, as their person set them */
  if (account.custom) return account.custom.models.find((option) => option.id === model)?.vision ?? false
  if (!isBuiltinAccountKind(account.kind)) return false
  const roster = ROSTERS[account.kind]
  const menu = roster ?? (account.kind === 'gemini-key' ? GEMINI_MODELS : null)
  if (!menu) return true
  const option = menu.find((entry) => entry.id === model)
  if (option) return option.vision
  return !roster
}

/** Change which model tier one account runs on. */
export async function setAccountModel(userId: string, kind: AccountKind, model: string): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  if (kind === 'mistral-sub') await lechatMenu(account)
  if (!isKnownAccountModel(account, model)) throw new Error('unknown model')
  await savePick(account, { model })
}

/** Change how hard a connected OpenAI model thinks per turn. */
export async function setAccountEffort(userId: string, kind: AccountKind, effort: string): Promise<void> {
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

/** Switch one account on or off, keeping its credential. */
export async function setAccountEnabled(userId: string, kind: AccountKind, enabled: boolean): Promise<void> {
  const account = await getAccount(userId, kind)
  if (!account) throw new Error('that account is not connected')
  await savePick(account, { enabled })
}

/** Write ONLY the picked column, and only onto the account the pick was
 *  checked against. A whole-row upsert here would carry the tokens read
 *  moments ago back over a refresh that landed in between (the refresh token
 *  is single-use, so that forces a reconnect), and two picks made at once
 *  would undo each other; matching the kind keeps a pick validated for one
 *  provider off an account that switched to another meanwhile. */
function mistralConnectionWhere(account: Pick<ModelAccount, 'connectedAt' | 'accountId' | 'plan'>) {
  return and(
    eq(modelAccounts.connectedAt, account.connectedAt),
    account.accountId ? eq(modelAccounts.accountId, account.accountId) : isNull(modelAccounts.accountId),
    account.plan ? eq(modelAccounts.plan, account.plan) : isNull(modelAccounts.plan),
  )
}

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
    /* a connection, or a reconnection, is meant to be used */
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
        /* Le Chat snapshots and caches are tied to this sign-in generation. */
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

export async function disconnect(userId: string, kind: AccountKind): Promise<void> {
  await db.delete(modelAccounts).where(and(eq(modelAccounts.userId, userId), eq(modelAccounts.kind, kind)))
  if (kind === 'mistral-sub') clearLechatCatalog(userId)
}

/** What a ChatGPT token refresh changes on the account. */
interface RefreshedTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
  accountId?: string
  plan?: string
}

/**
 * Write ONLY the refreshed token columns, and only if the row still exists.
 * A full upsert here would race the user: disconnecting mid-refresh would see
 * the row re-created, and changing the model mid-refresh would see it reverted
 * to whatever this refresh started with.
 */
async function saveRefreshedTokens(
  userId: string,
  kind: AccountKind,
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

/* ---------------------------------------------------------------- */
/* ChatGPT OAuth (PKCE)                                             */
/* ---------------------------------------------------------------- */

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

/** Begin the flow: returns the OpenAI authorize URL to open in a new tab. */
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

/** Accepts either the bare `code` or the whole failed-redirect URL pasted
 *  out of the browser's address bar. */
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
  /* a string most of the time, an object some of the time */
  error?: unknown
  error_description?: string
}

/** OpenAI's token endpoint refused a request: its status, and OpenAI's own
 *  name for why (`invalid_grant`, `invalid_client`, …) when it gave one. */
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
    /* OpenAI returns error/error_description as a string most of the time and
       as an object some of the time; either way the user needs words */
    throw new TokenRequestError(
      describe(body.error_description) || describe(body.error) || `OpenAI rejected this (${res.status})`,
      res.status,
      errorCode(body.error),
    )
  }
  return body
}

/** The string itself, or an error object's `code` (else its `type`). */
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

/** Read the id_token's payload. It arrived over TLS straight from the token
 *  endpoint, so this is a field read, not a trust decision — we never accept
 *  an id_token from anywhere else. */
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

/** Finish the flow: exchange the pasted code and store the account. */
export async function completeChatgptAuth(userId: string, pastedInput: string): Promise<void> {
  sweepPending()
  const { code, state } = parseAuthCode(pastedInput)
  /* the verifier is looked up by the state we minted; without a state we fall
     back to this user's most recent pending attempt */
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

/** Trade a PKCE authorization code for tokens and store the account. Shared by
 *  the browser flow and the device flow — only the way the code is obtained
 *  differs between them. */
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

/* ---------------------------------------------------------------- */
/* Device code: the flow that works when Doop is hosted elsewhere   */
/* ---------------------------------------------------------------- */

/**
 * OAuth device authorization, the same one `codex login --device-auth` uses.
 * No redirect URI is involved, so it works identically whether Doop runs on
 * the user's machine or on a server: we get a short code, they type it at
 * auth.openai.com, and this process polls until they approve.
 *
 * Requires "device code authorization" to be on in the user's ChatGPT
 * security settings (workspace members need an admin to allow it) — the one
 * bit of setup the loopback flow avoids, which is why that stays the default
 * when Doop and the browser share a machine.
 */

const DEVICE_VERIFICATION_URL = env.CHATGPT_DEVICE_URL ?? `${ISSUER}/codex/device`
/* the device endpoints sit under /api/accounts, and the code they hand back was
   minted against this redirect — not the loopback one the browser flow uses */
const DEVICE_API = '/api/accounts'
const DEVICE_REDIRECT_URI = `${ISSUER}/deviceauth/callback`
const DEVICE_TTL_MS = 15 * 60_000

export interface DeviceFlow {
  userCode: string
  verificationUrl: string
  /** 'pending' until the user approves; then 'connected', or 'error' */
  status: 'pending' | 'connected' | 'error'
  error?: string
}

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

/** Ask OpenAI for a one-time code and start polling for approval. */
export async function beginDeviceAuth(userId: string): Promise<DeviceFlow> {
  sweepDeviceFlows()
  cancelDeviceAuth(userId)
  const res = await deviceRequest('/deviceauth/usercode', { client_id: CLIENT_ID })
  const text = await res.text()
  if (!res.ok) {
    /* auth.openai.com answers a blocked request with a Cloudflare interstitial;
       saying "enable the setting" there would send people to the wrong place */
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
  /* the poller is handed the flow object it owns, so a restart's poller can
     never write its outcome into the replacement flow */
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
  /* this poller only ever owns the flow it was started for — if the user
     restarted, `own` is no longer the live entry and its result is stale */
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
    /* not approved yet — OpenAI answers 403/404 until the user types the code */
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
      /* the device flow hands back a normal PKCE pair; the exchange and the
         account write are exactly the browser flow's */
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

/** Where a device sign-in has got to; the browser polls this. */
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

/* ---------------------------------------------------------------- */
/* Le Chat subscription: Mistral OIDC, the id token as the bearer    */
/* ---------------------------------------------------------------- */

/**
 * A Le Chat subscription connects by signing in with a Mistral account —
 * the same OIDC browser flow the Mistral Vibe CLI's "Launch browser" runs:
 * PKCE against Mistral's Hydra issuer with the CLI's public client, audience
 * `https://api.mistral.ai`. api.mistral.ai's Chat Completions then
 * authenticates the resulting ID TOKEN (not the access token), with the
 * caller's organization and workspace in `x-external-*` headers; the tenant
 * is discovered once, here, at sign-in. Model ids are the plain ones the Vibe
 * CLI sends (mistral-large-4-0, mistral-vibe-cli-latest).
 * No API key is involved, and the workspace's Le Chat plan is what pays.
 *
 * As with the ChatGPT path, driving a subscription from a third-party server
 * is not something Mistral's terms address; the key path (mistral-key) is
 * the fully supported alternative and shares everything downstream.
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

/** The issuer's endpoint metadata, once; Hydra's standard paths as fallback. */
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

/** Begin the flow: the Mistral authorize URL to open in a new tab. */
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

/** An issuer error with enough context to distinguish a rejected grant
 *  from a rate limit, outage, or client configuration problem. */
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

/** The caller's organization and workspace, discovered once at sign-in: the
 *  chat endpoint wants them in x-external-* headers. This is the endpoint the
 *  Vibe CLI itself reads — GET /v1/users/me/workspaces with the id token and
 *  no tenant headers — first workspace wins unless MISTRAL_OAUTH_WORKSPACE_ID
 *  names one. */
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

/* ---------------------------------------------------------------- */
/* Le Chat model catalog                                            */
/* ---------------------------------------------------------------- */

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

/** The lineup fetched most recently for this user, while still fresh. */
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

/** A subscription's model lineup: the same /model-catalog the Mistral Vibe
 *  CLI reads, which is what carries the hosted third-party models (GLM,
 *  DeepSeek, …) alongside Mistral's own. Only chat models with tool calling
 *  can run the agent. Cached per account; the curated roster is the fallback
 *  when the fetch fails or lists nothing usable. */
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

/** Capabilities of the selected model in this sign-in's catalog. */
export function lechatModelFor(account: PolicySubject & Pick<ModelAccount, 'model'>): ModelOption | undefined {
  const menu = cachedLechatMenu(account) ?? LECHAT_MODELS
  return menu.find((option) => option.id === accountModelFor(account))
}

/** Use the selected model's supported effort, or omit the parameter when
 *  it has none. Older saved preferences are clamped to this model's choices. */
export function lechatEffortFor(account: ModelAccount): string | undefined {
  const supported = lechatModelFor(account)?.efforts
  if (!supported?.length) return undefined
  const want = effortFor(account)
  if (supported.includes(want)) return want
  return supported.includes('high') ? 'high' : supported.at(-1)
}

/** Finish the flow: exchange the pasted code and store the account. The
 *  id token is stored as the access token because it is the bearer the chat
 *  endpoint authenticates; the organization and workspace ride along in
 *  accountId/plan, which is where opaque ids already live. */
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
    /* the id token is the inference bearer; its exp is the session's life */
    accessToken: tokens.id_token,
    refreshToken: tokens.refresh_token,
    expiresAt: claims.exp ? claims.exp * 1000 : Date.now() + (tokens.expires_in ?? 3600) * 1000,
  })
}

/* ---------------------------------------------------------------- */
/* Loopback catcher: same-machine flows need no copying             */
/* ---------------------------------------------------------------- */

const CALLBACK_PORT = env.CHATGPT_OAUTH_CALLBACK_PORT
const CATCHER_TTL_MS = PENDING_TTL_MS

let catcher: http.Server | null = null
let catcherTimer: NodeJS.Timeout | null = null

/* the message can carry text OpenAI chose, so it is escaped, not trusted */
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

/** Which user a pending state belongs to. */
function userIdForState(state: string, provider: PendingAuth['provider']): string | undefined {
  for (const [candidate, value] of pending)
    if (value.provider === provider && equalState(candidate, state)) return value.userId
  return undefined
}

/**
 * Listen on the loopback callback port for the duration of one connect flow,
 * so the browser's redirect completes the exchange by itself.
 *
 * Only ever bound to 127.0.0.1: the port is meaningful exactly when the
 * browser is on this machine, and binding it publicly would be an unauthenticated
 * endpoint that hands tokens to whoever reaches it first. Returns false when
 * the port is taken (a Codex login in flight, say) — the caller then falls back
 * to the paste flow rather than fighting over it.
 */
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
          /* one flow per listener: the code is spent and the port goes back */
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

/* ---------------------------------------------------------------- */
/* Loopback catcher for the Le Chat sign-in (its own registered port) */
/* ---------------------------------------------------------------- */

const MISTRAL_CATCHER_PORT = env.MISTRAL_OAUTH_CALLBACK_PORT
let mistralCatcher: http.Server | null = null
let mistralCatcherTimer: NodeJS.Timeout | null = null

function stopMistralCatcher() {
  if (mistralCatcherTimer) clearTimeout(mistralCatcherTimer)
  mistralCatcherTimer = null
  mistralCatcher?.close()
  mistralCatcher = null
}

/** Same loopback catch as the ChatGPT flow's, on the port the Mistral client
 *  has registered; bound to 127.0.0.1 only, for the same reason. */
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

/* what a plausible key looks like, per provider — a shape check only, never a
   live call; the first run surfaces a bad key as ModelAuthError anyway */
const KEY_SHAPES: Partial<Record<BuiltinAccountKind, { test(key: string): boolean; hint: string }>> = {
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
    /* Google issues "AIza…" keys today, but the prefix is not contractual —
       accept any single long token rather than rejecting a future format */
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
    /* the Kimi Code console's format is not documented: one long token */
    test: (key) => key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Kimi Code key (copy it from the Kimi Code console)',
  },
  'mistral-key': {
    /* La Plateforme issues keys with no documented prefix: one long token */
    test: (key) => key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Mistral API key (copy it from the Mistral console, La Plateforme)',
  },
}

async function connectKey(userId: string, kind: BuiltinAccountKind, apiKey: string): Promise<void> {
  const key = apiKey.trim()
  const shape = KEY_SHAPES[kind]
  if (!shape) throw new Error(`${kind} accounts do not connect with an API key`)
  if (!shape.test(key)) throw new Error(shape.hint)
  const previous = await getAccount(userId, kind)
  await save({
    userId,
    kind,
    apiKey: key,
    /* a rotation keeps the chosen model and effort */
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

/* ---------------------------------------------------------------- */
/* custom providers                                                 */
/* ---------------------------------------------------------------- */

/** What a custom provider's key or headers become on an edit: a new value,
 *  or (undefined) the stored one kept. */
export interface CustomProviderSecrets {
  apiKey?: string
  headers?: Record<string, string>
}

function newCustomKind(): CustomProviderKind {
  return `${CUSTOM_PROVIDER_PREFIX}${randomBytes(9).toString('hex')}`
}

/** Connect a custom provider beside everything else; its kind is minted
 *  here, never taken from the request. */
export async function connectCustomProvider(
  userId: string,
  config: CustomProviderConfig,
  secrets: CustomProviderSecrets,
): Promise<CustomProviderKind> {
  const kind = newCustomKind()
  const now = Date.now()
  /* count and insert under a per-person lock, so two adds racing at nine
     cannot both see room for a tenth */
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

/** Change a custom provider's description, and its key or headers where
 *  new ones are given. Its on/off state, default mark and picked model stay
 *  (a model no longer listed runs on the first one listed). */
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

/* refreshes are per-account serialized: two runs starting together must not both
   spend the single-use refresh token */
const refreshing = new Map<string, Promise<RefreshedTokens>>()
const REFRESH_MARGIN_MS = 120_000
const DAY_MS = 86_400_000

/** What the card says once OpenAI will not refresh the sign-in any more. */
const CHATGPT_SIGNED_OUT = 'Your ChatGPT sign-in has expired. Reconnect ChatGPT in Settings → Doop Agent, then retry.'
const LECHAT_SIGNED_OUT =
  'Your Le Chat sign-in has expired. Reconnect your Le Chat account in Settings → Doop Agent, then retry.'

/* token errors about our client, not the person's sign-in: fixed on our side,
   they must not have signed anyone out meanwhile */
const CLIENT_ERRORS = new Set(['invalid_client', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope'])

/** A subscription account with a live access token, refreshing it if it is
 *  close to expiry. A refused sign-in requires reconnecting the account. */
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
  /* callers racing one refresh share only the new credentials: each keeps its
     own model and effort, since two tasks may run different picks */
  return { ...account, ...(await refreshedTokens(account.userId)) }
}

function isLive(account: ModelAccount): account is ModelAccount & { accessToken: string; expiresAt: number } {
  return !!account.accessToken && (account.expiresAt ?? 0) - REFRESH_MARGIN_MS > Date.now()
}

/** One refresh per user at a time; its credentials, nothing else. */
function refreshedTokens(userId: string): Promise<RefreshedTokens> {
  const inFlight = refreshing.get(userId)
  if (inFlight) return inFlight
  const task = (async (): Promise<RefreshedTokens> => {
    /* the caller's account is a snapshot, often read when its run started: a
       refresh since (an earlier turn of the run) has spent its refresh token,
       and OpenAI refuses a spent one a few minutes on. The row has the
       current pair, often with an access token still live. */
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
      /* OpenAI refusing the grant (expired, revoked, spent) is final; its own
         trouble, the network and our client's config may pass on a retry */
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
      /* rotation is optional — keep the current token when none comes back */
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

/** One Le Chat refresh per account at a time; ChatGPT keeps its own lock. */
function refreshedMistralTokens(account: ModelAccount): Promise<RefreshedTokens> {
  const key = `mistral:${lechatAccountKey(account)}`
  const inFlight = refreshing.get(key)
  if (inFlight) return inFlight
  const task = (async (): Promise<RefreshedTokens> => {
    /* Re-read under the lock so a stale caller cannot reuse a rotated token. */
    /* Read the decrypted token and its stored ciphertext together, so a
       conditional write can match the exact credential we are spending. */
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

/** Drop the dead tokens of a refused subscription sign-in: a row without
 *  them is what signed out means (isSignedOut). Only while the row still
 *  holds the refused pair, so a reconnect in between keeps its new one. */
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
