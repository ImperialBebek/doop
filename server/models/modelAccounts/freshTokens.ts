import { ModelConfigurationError } from '../openaiAgent.ts'
import type { ModelAccount } from './account.ts'
import { CLIENT_ID, TokenRequestError, tokenRequest, type TokenResponse } from './chatgptSignIn.ts'
import { lechatAccountKey } from './lechatCatalog.ts'
import { MISTRAL_CLIENT_ID, MistralTokenError, mistralTokenRequest, type MistralTokens } from './mistralSignIn.ts'
import { getAccount, getSealedAccount, saveRefreshedTokens, signOut, type RefreshedTokens } from './rows.ts'
import { readIdToken } from './tokenAnswer.ts'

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
    const stored = await getSealedAccount(account.userId, 'mistral-sub')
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
    const claims = readIdToken(tokens.id_token)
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
