import { env } from '../../env.ts'
import { beginSignIn, takeSignIn } from './pendingSignIns.ts'
import { save } from './rows.ts'
import { describe, readIdToken } from './tokenAnswer.ts'

export const ISSUER = env.CHATGPT_OAUTH_ISSUER
export const CLIENT_ID = env.CHATGPT_OAUTH_CLIENT_ID

/* The registered callback is local to the browser. A remote user can paste the redirect URL. */
const REDIRECT_URI = env.CHATGPT_OAUTH_REDIRECT_URI

/* The sign-in endpoint may challenge requests with the default Node user agent. */
export const AUTH_USER_AGENT = env.CHATGPT_AUTH_USER_AGENT

export function chatgptConnectEnabled(): boolean {
  return !env.CHATGPT_CONNECT_DISABLED
}

export function beginChatgptAuth(userId: string): { url: string; state: string } {
  const { state, challenge } = beginSignIn('chatgpt', userId)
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

export interface TokenResponse {
  access_token?: string
  refresh_token?: string
  id_token?: string
  expires_in?: number
  error?: unknown
  error_description?: string
}

export class TokenRequestError extends Error {
  readonly status: number
  readonly code: string | undefined
  constructor(message: string, status: number, code: string | undefined) {
    super(message)
    this.status = status
    this.code = code
  }
}

export async function tokenRequest(form: Record<string, string>): Promise<TokenResponse> {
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

export async function completeChatgptAuth(userId: string, pastedInput: string): Promise<void> {
  const { code, verifier } = takeSignIn('chatgpt', userId, pastedInput)
  return exchangeAndSave(userId, code, verifier)
}

export async function exchangeAndSave(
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
