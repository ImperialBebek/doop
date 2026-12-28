import type express from 'express'
import { wake as wakeUserWork } from '../../models/routes/localAgent.ts'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import * as agentKeys from '../../accounts/agentKeys.ts'
import * as mcpConnections from '../../accounts/mcpConnections.ts'
import * as allowance from '../../workspaces/allowance.ts'
import * as modelAccounts from '../../models/modelAccounts.ts'
import { getLocalAgentPreference } from '../../models/localAgentPreferences.ts'
import { getCliAgentPreferences } from '../../models/cliAgentPreferences.ts'
import { isLocalProvider, localAgentKindOf } from '../../../shared/localAgent.ts'
import { imageModelAvailability } from '../imageGen.ts'
import { setImagePref } from '../imagePrefs.ts'
import { accountsView, listRunners } from '../../models/agentRunners.ts'
import { customProvidersEnabled } from '../../models/customProviderFetch.ts'
import { customProvidersRouter, modelAccountsRouter } from '../../models/routes/modelAccounts.ts'
import { setStoredDefault } from '../../models/agentDefaults.ts'
import { isRunnerProvider, type RunnerProvider } from '../../../shared/agentRunner.ts'

/** Whether work can be sent to this connection now: it is connected, and on. */
async function runs(userId: string, provider: RunnerProvider): Promise<boolean | undefined> {
  const local = localAgentKindOf(provider)
  if (local === 'claude') return (await getLocalAgentPreference(userId)).enabled
  if (local) return (await getCliAgentPreferences(userId))[local].enabled
  const account = isLocalProvider(provider) ? null : await modelAccounts.getAccount(userId, provider)
  return account?.enabled && modelAccounts.runsAgent(account)
}

/** The image models as this person has them, and whether the card may offer to add an image
 *  provider of one's own. */
const imageModels = async (userId: string) => ({
  models: await imageModelAvailability(userId),
  customProviders: customProvidersEnabled(),
})

export function mountAgentSettingsRoutes(app: express.Express): void {
  const on = routesOn(app)

  /* free-tier meter for the resident team: {used, limit, connected, byoModel} */
  on('GET /api/agent-allowance', signedIn, ({ user }) => allowance.getAllowance(user.id))

  on('GET /api/agent-runners', signedIn, ({ user }) => listRunners(user.id))

  on('PUT /api/agent-runners/default', signedIn, async ({ user, body: { provider } }) => {
    if (!isRunnerProvider(provider)) return refuse(400, 'unknown connection')
    if (!(await runs(user.id, provider))) return refuse(400, 'connect and switch that on first')
    await setStoredDefault(user.id, provider)
    const view = await accountsView(user.id)
    wakeUserWork(user.id)
    return view
  })

  app.use('/api/model-account', modelAccountsRouter)
  app.use('/api/custom-providers', customProvidersRouter)

  /* ---- which image model generate_image draws with (the shared registry;
     entries the payer cannot run are shown but disabled) */

  on('GET /api/image-model', signedIn, ({ user }) => imageModels(user.id))

  on('PUT /api/image-model', signedIn, async ({ user, body: { model } }) => {
    const entry = (await imageModelAvailability(user.id)).find((option) => option.id === model)
    if (!entry) return refuse(400, 'unknown image model')
    if (!entry.available) return refuse(400, 'that image model is not available on your account or this server')
    await setImagePref(user.id, model)
    return imageModels(user.id)
  })
}

export function mountAgentConnectionRoutes(app: express.Express): void {
  const on = routesOn(app)

  /* ---- Agent keys: account-scoped bearer credentials for /mcp, the headless
     agent path (see server/accounts/agentKeys.ts). The secret appears exactly once, in
     the create response; the list carries only each key's start. The /api
     session gate above means impersonating admins can look but not mint. */

  on('GET /api/agent-keys', signedIn, ({ user }) => agentKeys.listAgentKeys(user.id))

  on('POST /api/agent-keys', signedIn, async ({ user, body }) => {
    const key = await agentKeys.createAgentKey(user.id, body.name)
    return key ?? refuse(400, 'agent key limit reached — revoke one you no longer use')
  })

  on('DELETE /api/agent-keys/:id', signedIn, async ({ user, params }) =>
    (await agentKeys.deleteAgentKey(user.id, params.id)) ? { ok: true } : refuse(404, 'agent key not found'),
  )

  /* ---- Connected agents: the MCP clients this person authorized over OAuth
     (server/accounts/mcpConnections.ts). Disconnect deletes the client's tokens and
     consent for this account only; the next /mcp call it makes is refused. */

  on('GET /api/mcp-connections', signedIn, ({ user }) => mcpConnections.listMcpConnections(user.id))

  on('DELETE /api/mcp-connections/:clientId', signedIn, async ({ user, params }) =>
    (await mcpConnections.disconnectMcpClient(user.id, params.clientId))
      ? { ok: true }
      : refuse(404, 'connected agent not found'),
  )
}
