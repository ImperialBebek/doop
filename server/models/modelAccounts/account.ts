import { ACCOUNT_KIND_LABELS, isReasoningEffort, type AccountKindName } from '../../../shared/modelMenu.ts'
import type { ModelAccountKind } from '../../../shared/api/modelAccounts.ts'
import {
  drawsOnly,
  isCustomProviderKind,
  parseCustomHeaders,
  parseCustomProviderConfig,
  type CustomProviderConfig,
} from '../../../shared/customProvider.ts'
import type { modelAccounts } from '../../db/schema.ts'
import { customProvidersEnabled } from '../customProviderFetch.ts'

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

export function isBuiltinAccountKind(value: unknown): value is AccountKindName {
  return typeof value === 'string' && Object.hasOwn(ACCOUNT_KIND_LABELS, value)
}

export function isAccountKind(value: unknown): value is ModelAccountKind {
  return isBuiltinAccountKind(value) || isCustomProviderKind(value)
}

const EFFORT_KINDS: readonly string[] = ['chatgpt', 'openai-key', 'mistral-sub']

export function isAccountEffort(kind: ModelAccountKind, value: unknown): value is string {
  return kind === 'mistral-sub'
    ? typeof value === 'string' && /^[a-z][a-z0-9_-]{0,19}$/.test(value)
    : isReasoningEffort(value)
}

export function takesReasoningEffort(kind: ModelAccountKind): boolean {
  return EFFORT_KINDS.includes(kind)
}

/** Missing subscription tokens require reconnection. */
export function isSignedOut(account: ModelAccount): boolean {
  return (account.kind === 'chatgpt' || account.kind === 'mistral-sub') && !account.refreshToken
}

export function runsAgent(account: Pick<ModelAccount, 'custom'>): boolean {
  return !account.custom || !drawsOnly(account.custom)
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

export function toAccount(row: typeof modelAccounts.$inferSelect): ModelAccount | null {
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

export function baseAccount(row: typeof modelAccounts.$inferSelect, kind: ModelAccountKind): ModelAccount {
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
