import { Router, type Request } from 'express'
import { provided, refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import * as modelAccounts from '../modelAccounts.ts'
import { wake as wakeUserWork } from './localAgent.ts'
import { accountsView, menuFor } from '../agentRunners.ts'
import { modelCatalogFor } from '../modelCatalog.ts'
import { CustomProviderError, discoverCustomModels, takeProbeSlot, testCustomProvider } from '../customProviders.ts'
import { customProvidersEnabled, reachableUrl } from '../customProviderFetch.ts'
import type { CustomProviderInput, ModelKeyKind } from '../../../shared/api/modelAccounts.ts'
import {
  isCustomProviderKind,
  normalizeBaseUrl,
  parseCustomHeaders,
  parseCustomKey,
  parseCustomProviderConfig,
  CUSTOM_API_TYPES,
} from '../../../shared/customProvider.ts'

/** /api/model-account: the person's own model accounts, what keeps the Doop
 *  Agent running once the free tasks are gone. Tokens live server-side and are
 *  never returned. The /api session gate upstream means impersonating admins
 *  can look but not change anything. */
export const modelAccountsRouter = Router()

/** /api/custom-providers: any OpenAI- or Anthropic-compatible endpoint, by
 *  its base URL. One is a model account of kind `custom:<id>`, so switching it
 *  on or off, picking its model, making it the default and disconnecting it
 *  are modelAccountsRouter's routes; these create and edit it, and help set it
 *  up. The whole path answers 404 when the server turns custom providers off. */
export const customProvidersRouter = Router()

const on = routesOn(modelAccountsRouter, '/api/model-account')

/** The answer to a connection that just came on, which can make queued work runnable. */
async function connected(userId: string) {
  const view = await accountsView(userId)
  wakeUserWork(userId)
  return view
}

/** A failure as a 400 in its own words: what the provider said is what the person needs to put
 *  their account right. */
const said = (fallback: string) => (error: unknown) =>
  refuse(400, (error instanceof Error && error.message) || fallback)

on('GET /api/model-account', signedIn, ({ user }) => accountsView(user.id))

on('GET /api/model-account/models', signedIn, async ({ user, query: { kind } }) => {
  if (!modelAccounts.isAccountKind(kind)) return refuse(400, 'unknown account kind')
  const account = await modelAccounts.getAccount(user.id, kind)
  if (!account) return { models: [], live: false }
  /* a ChatGPT token may have lapsed since the last run; a refresh that
     fails leaves the stale token to be refused, which the catalog reports
     as "reconnect" rather than this route failing outright */
  const live = await Promise.race([
    modelAccounts.withFreshToken(account).catch(() => account),
    /* the refresh has no timeout of its own; a stalled token endpoint
       must not hold the picker past the catalog's own budget */
    new Promise<typeof account>((resolve) => setTimeout(resolve, 8_000, account).unref()),
  ])
  /* a Le Chat subscription's list is its live /model-catalog, not a
     key-authenticated /v1/models call */
  if (account.kind === 'mistral-sub') return { models: await modelAccounts.lechatMenu(live), live: true }
  return modelCatalogFor(live, menuFor(account))
})

/* one account's model tier, (OpenAI kinds) how hard it thinks, or whether
   it is switched on — one field per request, the view comes back either way */
on('PATCH /api/model-account/:kind', signedIn, async ({ user, params: { kind }, body: { enabled, effort, model } }) => {
  if (!modelAccounts.isAccountKind(kind)) return refuse(400, 'unknown account kind')
  const change =
    enabled !== undefined
      ? modelAccounts.setAccountEnabled(user.id, kind, enabled)
      : effort !== undefined
        ? modelAccounts.setAccountEffort(user.id, kind, effort)
        : modelAccounts.setAccountModel(user.id, kind, model ?? '')
  return change
    .then(() => (enabled ? connected(user.id) : accountsView(user.id)))
    .catch(said('could not change that account'))
})

/* OpenAI's only registered redirect is a loopback URL, so the browser's
   callback is reachable by us exactly when the browser is on this machine.
   A forwarded request came through a proxy and is by definition not. */
function isSameMachine(req: Request): boolean {
  if (req.headers['x-forwarded-for'] || req.headers['forwarded']) return false
  const ip = req.socket.remoteAddress ?? ''
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

const chatgpt = provided(
  signedIn,
  () => !modelAccounts.chatgptConnectEnabled() && refuse(404, 'ChatGPT connections are disabled on this server'),
)

/* step 1 of the ChatGPT flow: hand back the OpenAI authorize URL to open.
   `catching` tells the client we will pick the redirect up ourselves, so it
   can poll instead of asking the user to copy anything. */
on('POST /api/model-account/chatgpt/authorize', chatgpt, async ({ user, req }) => {
  const started = modelAccounts.beginChatgptAuth(user.id)
  return { ...started, catching: isSameMachine(req) && (await modelAccounts.startCallbackCatcher()) }
})

/* step 2: the user pastes the redirect URL they landed on; we do the code
   exchange server-side, so the browser never handles a token */
on('POST /api/model-account/chatgpt', chatgpt, ({ user, body }) =>
  modelAccounts
    .completeChatgptAuth(user.id, body.redirect)
    .then(() => accountsView(user.id))
    .catch(said('could not connect that ChatGPT account')),
)

/* device flow: no redirect URI at all, so it works wherever Doop is hosted.
   We poll OpenAI in the background; the browser polls the status below. */
on('POST /api/model-account/chatgpt/device', chatgpt, ({ user }) =>
  modelAccounts.beginDeviceAuth(user.id).catch(said('could not start a device sign-in')),
)

on(
  'GET /api/model-account/chatgpt/device',
  signedIn,
  ({ user }) => modelAccounts.deviceAuthStatus(user.id) ?? { status: 'none' },
)

on('DELETE /api/model-account/chatgpt/device', signedIn, ({ user }) => {
  modelAccounts.cancelDeviceAuth(user.id)
  return { ok: true }
})

const lechat = provided(
  signedIn,
  () =>
    !modelAccounts.mistralSubConnectEnabled() &&
    refuse(404, 'Le Chat connections need MISTRAL_OAUTH_CLIENT_ID on this server'),
)

/* Le Chat subscription: OIDC browser sign-in against Mistral's issuer. Like
   the ChatGPT flow, the loopback catcher completes it by itself when the
   browser is on this machine; otherwise the user pastes the redirect URL. */
on('POST /api/model-account/mistral-sub/authorize', lechat, async ({ user, req }) => {
  try {
    const started = await modelAccounts.beginMistralSubAuth(user.id)
    return { ...started, catching: isSameMachine(req) && (await modelAccounts.startMistralCallbackCatcher()) }
  } catch (error) {
    return said('could not start that sign-in')(error)
  }
})

on('POST /api/model-account/mistral-sub', lechat, ({ user, body }) =>
  modelAccounts
    .completeMistralSubAuth(user.id, body.redirect)
    .then(() => connected(user.id))
    .catch(said('could not connect that Le Chat subscription')),
)

/* each key connects beside whatever else is connected: nothing is switched
   off, and the default changes only when the person marks another one */
const KEY_CONNECTS: Record<ModelKeyKind, (userId: string, apiKey: string) => Promise<void>> = {
  'openai-key': modelAccounts.connectApiKey,
  'anthropic-key': modelAccounts.connectAnthropicKey,
  'openrouter-key': modelAccounts.connectOpenRouterKey,
  'gemini-key': modelAccounts.connectGeminiKey,
  'deepseek-key': modelAccounts.connectDeepSeekKey,
  'kimi-key': modelAccounts.connectKimiKey,
  'kimi-code': modelAccounts.connectKimiCodeKey,
  'mistral-key': modelAccounts.connectMistralKey,
}
for (const kind of Object.keys(KEY_CONNECTS) as ModelKeyKind[]) {
  on(`POST /api/model-account/${kind}`, signedIn, ({ user, body }) =>
    KEY_CONNECTS[kind](user.id, body.apiKey)
      .then(() => connected(user.id))
      .catch(said('could not save that API key')),
  )
}

on('DELETE /api/model-account/:kind', signedIn, async ({ user, params: { kind } }) => {
  if (!modelAccounts.isAccountKind(kind)) return refuse(400, 'unknown account kind')
  await modelAccounts.disconnect(user.id, kind)
  return accountsView(user.id)
})

const onCustom = routesOn(customProvidersRouter, '/api/custom-providers')
const custom = provided(
  signedIn,
  () => !customProvidersEnabled() && refuse(404, 'custom providers are off on this server'),
)
/** A request to the provider's own endpoint: a few at a time for each person. */
const probe = provided(
  custom,
  ({ user }) => !takeProbeSlot(user.id) && refuse(429, 'Too many requests. Wait a few minutes.'),
)

/** The key and headers a request carries: a field left out is undefined, so
 *  an edit keeps the stored one; an empty key clears it. */
function customSecrets(body: Pick<CustomProviderInput, 'apiKey' | 'headers'>): {
  apiKey?: string
  headers?: Record<string, string>
} {
  const secrets: { apiKey?: string; headers?: Record<string, string> } = {}
  if (body.apiKey !== undefined) {
    const key = parseCustomKey(body.apiKey)
    if (!key.ok) throw new CustomProviderError(key.error)
    secrets.apiKey = key.value
  }
  if (body.headers !== undefined) {
    const headers = parseCustomHeaders(body.headers)
    if (!headers.ok) throw new CustomProviderError(headers.error)
    secrets.headers = headers.value
  }
  return secrets
}

/** A validated provider description whose URL this server may reach. */
function customConfig(body: unknown) {
  const config = parseCustomProviderConfig(body)
  if (!config.ok) throw new CustomProviderError(config.error)
  reachableUrl(config.value.baseUrl)
  return config.value
}

/** The secrets a set-up request should use: what it carries, else (for a
 *  provider being edited) what is stored for it. */
async function probeSecrets(userId: string, body: Parameters<typeof customSecrets>[0] & { kind?: unknown }) {
  const given = customSecrets(body)
  const stored = isCustomProviderKind(body.kind) ? await modelAccounts.getAccount(userId, body.kind) : null
  const apiKey = given.apiKey ?? stored?.apiKey
  const headers = given.headers ?? stored?.headers
  return { ...(apiKey ? { apiKey } : {}), ...(headers ? { headers } : {}) }
}

/** The provider's own error text (a 400 body, a refused model) is what the person needs to fix
 *  their endpoint, as long as it is short. */
const customFailure = (fallback: string) => (error: unknown) =>
  refuse(400, (error instanceof Error && error.message.slice(0, 500)) || fallback)

onCustom('POST /api/custom-providers', custom, async ({ user, body }) => {
  try {
    await modelAccounts.connectCustomProvider(user.id, customConfig(body), customSecrets(body))
    return await connected(user.id)
  } catch (error) {
    return customFailure('could not add that provider')(error)
  }
})

onCustom('PUT /api/custom-providers/:kind', custom, async ({ user, params: { kind }, body }) => {
  if (!isCustomProviderKind(kind)) return refuse(400, 'unknown provider')
  try {
    await modelAccounts.updateCustomProvider(user.id, kind, customConfig(body), customSecrets(body))
    return await connected(user.id)
  } catch (error) {
    return customFailure('could not save that provider')(error)
  }
})

/* the endpoint's own model list, to fill the form's rows */
onCustom('POST /api/custom-providers/models', probe, async ({ user, body }) => {
  try {
    const apiType = CUSTOM_API_TYPES.find((type) => type === body.apiType)
    if (!apiType) return refuse(400, 'Pick the API type')
    const baseUrl = normalizeBaseUrl(typeof body.baseUrl === 'string' ? body.baseUrl : '')
    if (!baseUrl.ok) return refuse(400, baseUrl.error)
    const models = await discoverCustomModels({
      config: { apiType, baseUrl: baseUrl.value },
      ...(await probeSecrets(user.id, body)),
    })
    return { models }
  } catch (error) {
    return customFailure('could not list that endpoint’s models')(error)
  }
})

/* one short turn that has to call a tool: the agent cannot work without it */
onCustom('POST /api/custom-providers/test', probe, async ({ user, body }) => {
  try {
    const config = customConfig(body)
    const model = config.models.find((option) => option.id === body.model) ?? config.models[0]
    if (!model) return refuse(400, 'Add a model to test')
    await testCustomProvider({ config, ...(await probeSecrets(user.id, body)) }, model)
    return { ok: true, model: model.id }
  } catch (error) {
    return customFailure('the test turn failed')(error)
  }
})
