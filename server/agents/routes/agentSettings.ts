import { wake as wakeUserWork } from '../../models/routes/localAgent.ts'
import type express from 'express'
import { reportError } from '../../ops/errorReports.ts'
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
import { isRunnerProvider } from '../../../shared/agentRunner.ts'

export function mountAgentSettingsRoutes(app: express.Express): void {
  /* free-tier meter for the resident team: {used, limit, connected, byoModel} */
  app.get('/api/agent-allowance', (req, res) => {
    allowance
      .getAllowance(req.user!.id)
      .then((a) => res.json(a))
      .catch((error: unknown) => {
        reportError(error, { where: 'agent_allowance.read', req })
        res.status(500).json({ error: 'allowance unavailable' })
      })
  })

  /* the connections the composer may send a task to, and the Settings default */
  app.get('/api/agent-runners', (req, res) => {
    listRunners(req.user!.id)
      .then((runners) => res.json(runners))
      .catch((error: unknown) => {
        reportError(error, { where: 'agent_runners.list', req })
        res.status(500).json({ error: 'runners unavailable' })
      })
  })

  /* which connection comments, @mentions and automations run on; it has to be
     one that is connected and on right now */
  app.put('/api/agent-runners/default', async (req, res) => {
    const provider: unknown = req.body?.provider
    if (!isRunnerProvider(provider)) return res.status(400).json({ error: 'unknown connection' })
    try {
      const userId = req.user!.id
      const local = localAgentKindOf(provider)
      const account = isLocalProvider(provider) ? null : await modelAccounts.getAccount(userId, provider)
      const usable =
        local === 'claude'
          ? (await getLocalAgentPreference(userId)).enabled
          : local
            ? (await getCliAgentPreferences(userId))[local].enabled
            : account?.enabled && modelAccounts.runsAgent(account)
      if (!usable) return res.status(400).json({ error: 'connect and switch that on first' })
      await setStoredDefault(userId, provider)
      res.json(await accountsView(userId))
      wakeUserWork(userId)
    } catch (error) {
      reportError(error, { where: 'agent_runners.set_default', req })
      res.status(500).json({ error: 'could not change the default' })
    }
  })

  app.use('/api/model-account', modelAccountsRouter)
  app.use('/api/custom-providers', customProvidersRouter)

  /* ---- which image model generate_image draws with (the shared registry;
     entries the payer cannot run are shown but disabled) */

  app.get('/api/image-model', (req, res) => {
    imageModelAvailability(req.user!.id)
      /* whether the card may offer to add an image provider of one's own */
      .then((models) => res.json({ models, customProviders: customProvidersEnabled() }))
      .catch((error: unknown) => {
        reportError(error, { where: 'image_model.read', req })
        res.status(500).json({ error: 'image models unavailable' })
      })
  })

  app.put('/api/image-model', async (req, res) => {
    try {
      const model = String(req.body?.model ?? '')
      const models = await imageModelAvailability(req.user!.id)
      const entry = models.find((m) => m.id === model)
      if (!entry) throw new Error('unknown image model')
      if (!entry.available) throw new Error('that image model is not available on your account or this server')
      await setImagePref(req.user!.id, model)
      res.json({ models: await imageModelAvailability(req.user!.id), customProviders: customProvidersEnabled() })
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'could not change the image model' })
    }
  })
}

export function mountAgentConnectionRoutes(app: express.Express): void {
  /* ---- Agent keys: account-scoped bearer credentials for /mcp, the headless
     agent path (see server/accounts/agentKeys.ts). The secret appears exactly once, in
     the create response; the list carries only each key's start. The /api
     session gate above means impersonating admins can look but not mint. */

  app.get('/api/agent-keys', async (req, res) => {
    res.json(await agentKeys.listAgentKeys(req.user!.id))
  })

  app.post('/api/agent-keys', async (req, res) => {
    const key = await agentKeys.createAgentKey(req.user!.id, String(req.body?.name ?? ''))
    if (!key) return res.status(400).json({ error: 'agent key limit reached — revoke one you no longer use' })
    res.json(key)
  })

  app.delete('/api/agent-keys/:id', async (req, res) => {
    if (!(await agentKeys.deleteAgentKey(req.user!.id, req.params.id)))
      return res.status(404).json({ error: 'agent key not found' })
    res.json({ ok: true })
  })

  /* ---- Connected agents: the MCP clients this person authorized over OAuth
     (server/accounts/mcpConnections.ts). Disconnect deletes the client's tokens and
     consent for this account only; the next /mcp call it makes is refused. */

  app.get('/api/mcp-connections', async (req, res) => {
    res.json(await mcpConnections.listMcpConnections(req.user!.id))
  })

  app.delete('/api/mcp-connections/:clientId', async (req, res) => {
    if (!(await mcpConnections.disconnectMcpClient(req.user!.id, req.params.clientId)))
      return res.status(404).json({ error: 'connected agent not found' })
    res.json({ ok: true })
  })
}
