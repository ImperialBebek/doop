import { reportError } from '../../ops/errorReports.ts'
import { Router, type Request, type Response } from 'express'
import * as modelAccounts from '../modelAccounts.ts'
import { wake as wakeUserWork } from './localAgent.ts'
import { accountsView, menuFor } from '../agentRunners.ts'
import { modelCatalogFor } from '../modelCatalog.ts'
import { CustomProviderError, discoverCustomModels, takeProbeSlot, testCustomProvider } from '../customProviders.ts'
import { CustomProviderUrlError, customProvidersEnabled, reachableUrl } from '../customProviderFetch.ts'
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

/* Every account route answers with the whole Settings view (every account,
   on or off, and the default): the client re-renders straight from it. */
modelAccountsRouter.get('/', (req, res) => {
  accountsView(req.user!.id)
    .then((view) => res.json(view))
    .catch((error: unknown) => {
      reportError(error, { where: 'model_account.read', req })
      res.status(500).json({ error: 'account status unavailable' })
    })
})

modelAccountsRouter.get('/models', async (req, res) => {
  try {
    const kind: unknown = req.query.kind
    if (!modelAccounts.isAccountKind(kind)) return res.status(400).json({ error: 'unknown account kind' })
    const account = await modelAccounts.getAccount(req.user!.id, kind)
    if (!account) return res.json({ models: [], live: false })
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
    if (account.kind === 'mistral-sub') return res.json({ models: await modelAccounts.lechatMenu(live), live: true })
    res.json(await modelCatalogFor(live, menuFor(account)))
  } catch (error) {
    reportError(error, { where: 'model_account.models', req })
    res.status(500).json({ error: 'models unavailable' })
  }
})

/* one account's model tier, (OpenAI kinds) how hard it thinks, or whether
   it is switched on — one field per request, the view comes back either way */
modelAccountsRouter.patch('/:kind', async (req, res) => {
  const kind = req.params.kind
  if (!modelAccounts.isAccountKind(kind)) return res.status(400).json({ error: 'unknown account kind' })
  try {
    const userId = req.user!.id
    const { model, effort, enabled } = (req.body ?? {}) as { model?: unknown; effort?: unknown; enabled?: unknown }
    if (typeof enabled === 'boolean') await modelAccounts.setAccountEnabled(userId, kind, enabled)
    else if (effort !== undefined) await modelAccounts.setAccountEffort(userId, kind, String(effort))
    else await modelAccounts.setAccountModel(userId, kind, String(model ?? ''))
    res.json(await accountsView(userId))
    /* switching one on can make queued work runnable */
    if (enabled === true) wakeUserWork(userId)
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : 'could not change that account' })
  }
})

/* OpenAI's only registered redirect is a loopback URL, so the browser's
   callback is reachable by us exactly when the browser is on this machine.
   A forwarded request came through a proxy and is by definition not. */
function isSameMachine(req: Request): boolean {
  if (req.headers['x-forwarded-for'] || req.headers['forwarded']) return false
  const ip = req.socket.remoteAddress ?? ''
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

/* step 1 of the ChatGPT flow: hand back the OpenAI authorize URL to open.
   `catching` tells the client we will pick the redirect up ourselves, so it
   can poll instead of asking the user to copy anything. */
modelAccountsRouter.post('/chatgpt/authorize', async (req, res) => {
  if (!modelAccounts.chatgptConnectEnabled()) {
    return res.status(404).json({ error: 'ChatGPT connections are disabled on this server' })
  }
  const started = modelAccounts.beginChatgptAuth(req.user!.id)
  const catching = isSameMachine(req) ? await modelAccounts.startCallbackCatcher() : false
  res.json({ ...started, catching })
})

/* step 2: the user pastes the redirect URL they landed on; we do the code
   exchange server-side, so the browser never handles a token */
modelAccountsRouter.post('/chatgpt', async (req, res) => {
  if (!modelAccounts.chatgptConnectEnabled()) {
    return res.status(404).json({ error: 'ChatGPT connections are disabled on this server' })
  }
  try {
    await modelAccounts.completeChatgptAuth(req.user!.id, String(req.body?.redirect ?? ''))
    res.json(await accountsView(req.user!.id))
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : 'could not connect that ChatGPT account' })
  }
})

/* device flow: no redirect URI at all, so it works wherever Doop is hosted.
   We poll OpenAI in the background; the browser polls the status below. */
modelAccountsRouter.post('/chatgpt/device', async (req, res) => {
  if (!modelAccounts.chatgptConnectEnabled()) {
    return res.status(404).json({ error: 'ChatGPT connections are disabled on this server' })
  }
  try {
    res.json(await modelAccounts.beginDeviceAuth(req.user!.id))
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : 'could not start a device sign-in' })
  }
})

modelAccountsRouter.get('/chatgpt/device', (req, res) => {
  res.json(modelAccounts.deviceAuthStatus(req.user!.id) ?? { status: 'none' })
})

modelAccountsRouter.delete('/chatgpt/device', (req, res) => {
  modelAccounts.cancelDeviceAuth(req.user!.id)
  res.json({ ok: true })
})

/* Le Chat subscription: OIDC browser sign-in against Mistral's issuer. Like
   the ChatGPT flow, the loopback catcher completes it by itself when the
   browser is on this machine; otherwise the user pastes the redirect URL. */
modelAccountsRouter.post('/mistral-sub/authorize', async (req, res) => {
  if (!modelAccounts.mistralSubConnectEnabled()) {
    return res.status(404).json({ error: 'Le Chat connections need MISTRAL_OAUTH_CLIENT_ID on this server' })
  }
  try {
    const started = await modelAccounts.beginMistralSubAuth(req.user!.id)
    const catching = isSameMachine(req) ? await modelAccounts.startMistralCallbackCatcher() : false
    res.json({ ...started, catching })
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : 'could not start that sign-in' })
  }
})

modelAccountsRouter.post('/mistral-sub', async (req, res) => {
  if (!modelAccounts.mistralSubConnectEnabled()) {
    return res.status(404).json({ error: 'Le Chat connections need MISTRAL_OAUTH_CLIENT_ID on this server' })
  }
  try {
    await modelAccounts.completeMistralSubAuth(req.user!.id, String(req.body?.redirect ?? ''))
    res.json(await accountsView(req.user!.id))
    wakeUserWork(req.user!.id)
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : 'could not connect that Le Chat subscription' })
  }
})

/* each key connects beside whatever else is connected: nothing is switched
   off, and the default changes only when the person marks another one */
const KEY_CONNECTS = {
  'openai-key': modelAccounts.connectApiKey,
  'anthropic-key': modelAccounts.connectAnthropicKey,
  'openrouter-key': modelAccounts.connectOpenRouterKey,
  'gemini-key': modelAccounts.connectGeminiKey,
  'deepseek-key': modelAccounts.connectDeepSeekKey,
  'kimi-key': modelAccounts.connectKimiKey,
  'kimi-code': modelAccounts.connectKimiCodeKey,
  'mistral-key': modelAccounts.connectMistralKey,
} as const
for (const [kind, connect] of Object.entries(KEY_CONNECTS)) {
  modelAccountsRouter.post(`/${kind}`, async (req, res) => {
    try {
      await connect(req.user!.id, String(req.body?.apiKey ?? ''))
      res.json(await accountsView(req.user!.id))
      wakeUserWork(req.user!.id)
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'could not save that API key' })
    }
  })
}

modelAccountsRouter.delete('/:kind', async (req, res) => {
  const kind = req.params.kind
  if (!modelAccounts.isAccountKind(kind)) return res.status(400).json({ error: 'unknown account kind' })
  await modelAccounts.disconnect(req.user!.id, kind)
  res.json(await accountsView(req.user!.id))
})

customProvidersRouter.use((_req, res, next) => {
  if (!customProvidersEnabled()) return res.status(404).json({ error: 'custom providers are off on this server' })
  next()
})

/** The key and headers a request carries: a field left out is undefined, so
 *  an edit keeps the stored one; an empty key clears it. */
function customSecrets(body: Record<string, unknown>): { apiKey?: string; headers?: Record<string, string> } {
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
async function probeSecrets(userId: string, body: Record<string, unknown>) {
  const given = customSecrets(body)
  const stored = isCustomProviderKind(body.kind) ? await modelAccounts.getAccount(userId, body.kind) : null
  const apiKey = given.apiKey ?? stored?.apiKey
  const headers = given.headers ?? stored?.headers
  return { ...(apiKey ? { apiKey } : {}), ...(headers ? { headers } : {}) }
}

function customFailure(res: Response, error: unknown, fallback: string) {
  if (error instanceof CustomProviderError || error instanceof CustomProviderUrlError) {
    return res.status(400).json({ error: error.message })
  }
  /* the provider's own error text (a 400 body, a refused model) is what the
     person needs to fix their endpoint; never a stack */
  const message = error instanceof Error ? error.message.slice(0, 500) : fallback
  return res.status(400).json({ error: message || fallback })
}

customProvidersRouter.post('/', async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const config = customConfig(body)
    await modelAccounts.connectCustomProvider(req.user!.id, config, customSecrets(body))
    res.json(await accountsView(req.user!.id))
    wakeUserWork(req.user!.id)
  } catch (error) {
    customFailure(res, error, 'could not add that provider')
  }
})

customProvidersRouter.put('/:kind', async (req, res) => {
  const kind = req.params.kind
  if (!isCustomProviderKind(kind)) return res.status(400).json({ error: 'unknown provider' })
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    await modelAccounts.updateCustomProvider(req.user!.id, kind, customConfig(body), customSecrets(body))
    res.json(await accountsView(req.user!.id))
    wakeUserWork(req.user!.id)
  } catch (error) {
    customFailure(res, error, 'could not save that provider')
  }
})

/* the endpoint's own model list, to fill the form's rows */
customProvidersRouter.post('/models', async (req, res) => {
  const userId = req.user!.id
  if (!takeProbeSlot(userId)) return res.status(429).json({ error: 'Too many requests. Wait a few minutes.' })
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const apiType = CUSTOM_API_TYPES.find((type) => type === body.apiType)
    if (!apiType) throw new CustomProviderError('Pick the API type')
    const baseUrl = normalizeBaseUrl(typeof body.baseUrl === 'string' ? body.baseUrl : '')
    if (!baseUrl.ok) throw new CustomProviderError(baseUrl.error)
    const models = await discoverCustomModels({
      config: { apiType, baseUrl: baseUrl.value },
      ...(await probeSecrets(userId, body)),
    })
    res.json({ models })
  } catch (error) {
    customFailure(res, error, 'could not list that endpoint’s models')
  }
})

/* one short turn that has to call a tool: the agent cannot work without it */
customProvidersRouter.post('/test', async (req, res) => {
  const userId = req.user!.id
  if (!takeProbeSlot(userId)) return res.status(429).json({ error: 'Too many requests. Wait a few minutes.' })
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const config = customConfig(body)
    const model = config.models.find((option) => option.id === body.model) ?? config.models[0]
    if (!model) throw new CustomProviderError('Add a model to test')
    await testCustomProvider({ config, ...(await probeSecrets(userId, body)) }, model)
    res.json({ ok: true, model: model.id })
  } catch (error) {
    customFailure(res, error, 'the test turn failed')
  }
})
