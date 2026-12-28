import type { CliAgentStatus } from '../../../shared/api/agentSettings.ts'
import { CLI_AGENTS, isCliAgentId, type CliAgentId, type LocalAgentKind } from '../../../shared/localAgent.ts'
import { Router, type Request, type Response } from 'express'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type ContentBlock } from '@modelcontextprotocol/sdk/types.js'
import { refuse, routesOn, signedIn } from '../../http/apiRoute.ts'
import { localAgentRuns } from '../localAgentRuns.ts'
import { getLocalAgentPreference, saveLocalAgentPreference } from '../localAgentPreferences.ts'
import { capture } from '../../ops/analytics.ts'
import { getCliAgentPreferences, saveCliAgentPreference } from '../cliAgentPreferences.ts'
import { store } from '../../canvas/store.ts'
import { canEditCanvas, canvasesAllowing, canvasesFor } from '../../workspaces/access.ts'
import { canvasIdsOpenToEdit } from '../../workspaces/accessReads.ts'
import { isBanned } from '../../accounts/auth.ts'
import { onFeedback } from '../../agents/resident.ts'
import { canvasesWithWaitingWork } from '../../canvas/actions.ts'

export const localAgentRouter = Router()
const on = routesOn(localAgentRouter, '/api/local-agent')

on('GET /api/local-agent', signedIn, async ({ user }) => ({
  ...(await getLocalAgentPreference(user.id)),
  online: localAgentRuns.online(user.id),
}))

on('PUT /api/local-agent', signedIn, async ({ user, body: preference }) => {
  /* the Plan's switch ends Claude Code's runs, not another agent's */
  if (!preference.enabled) await localAgentRuns.cancel(user.id, 'claude')
  await saveLocalAgentPreference(user.id, preference)
  /* switching the desktop app's local agent on connects an agent too */
  if (preference.enabled) capture(user.id, 'agent_connected', { kind: 'local' })
  const saved = await getLocalAgentPreference(user.id)
  wake(user.id)
  return saved
})

/** The CLI agents as this person set them up, and whether their desktop can
 *  run each right now. */
on('GET /api/local-agent/cli', signedIn, async ({ user }) => {
  const preferences = await getCliAgentPreferences(user.id)
  const status = (agent: CliAgentId) => ({ ...preferences[agent], online: localAgentRuns.online(user.id, agent) })
  return Object.fromEntries(CLI_AGENTS.map((agent) => [agent, status(agent)])) as Record<CliAgentId, CliAgentStatus>
})

on('PUT /api/local-agent/cli/:agent', signedIn, async ({ user, params: { agent }, body: changes }) => {
  if (!isCliAgentId(agent)) return refuse(400, 'Invalid agent preference')
  if (changes.enabled === false) await localAgentRuns.cancel(user.id, agent)
  /* only what the request sent: the save leaves the other settings as the row has them */
  const saved = await saveCliAgentPreference(user.id, agent, changes)
  wake(user.id)
  return { ...saved, online: localAgentRuns.online(user.id, agent) }
})

/** Re-run the resident on every canvas this person can edit that has work waiting: a connection
 *  that just came on can make their queued work runnable. The canvases they may edit are listed
 *  from Postgres (theirs, and those an edit link or no owner opens), the tables are asked which of
 *  those have work waiting, canvas by canvas, then their edit access is decided on those few. */
export function wake(userId: string) {
  Promise.all([canvasesFor(userId), canvasIdsOpenToEdit()])
    .then(([theirs, open]) => canvasesWithWaitingWork([...new Set([...theirs.map((canvas) => canvas.id), ...open])]))
    .then((waiting) => canvasesAllowing(userId, waiting, 'edit'))
    .then((editable) => {
      for (const canvasId of editable) onFeedback(canvasId)
    })
    .catch((error: unknown) => console.error('[local agent] could not look for waiting work', error))
}

on('POST /api/local-agent/poll', signedIn, async ({ user: { id: userId }, body: { deviceId, agents: runnable } }) => {
  const [plan, cli] = await Promise.all([getLocalAgentPreference(userId), getCliAgentPreferences(userId)])
  /* the desktop says what it can run; the account says what is switched on */
  const switchedOn = (agent: LocalAgentKind) => (agent === 'claude' ? plan.enabled : cli[agent].enabled)
  const agents = runnable.filter(switchedOn)
  if (agents.length === 0) return { job: null, enabled: false }
  const cameOnline = agents.some((agent) => !localAgentRuns.online(userId, agent))
  const job = localAgentRuns.poll(userId, deviceId, Date.now(), agents)
  if (cameOnline) wake(userId)
  return { job, enabled: true }
})

on('POST /api/local-agent/finish/:id', signedIn, async ({ user, params, body: { deviceId, ...result } }) =>
  (await localAgentRuns.finish(params.id, user.id, deviceId, result)) ? { ok: true } : refuse(409, { ok: false }),
)

on('POST /api/local-agent/stop', signedIn, async ({ user }) => {
  await localAgentRuns.cancel(user.id)
  return { ok: true }
})

/** An unguessable, short-lived run token grants only this canvas's resident tools.
 * Recheck membership and bans on every request, independently of browser cookies. */
export async function handleLocalAgentMcp(req: Request<{ id: string }>, res: Response) {
  const token = req.headers.authorization?.replace(/^Bearer /, '') ?? ''
  const id = req.params.id ?? ''
  const run = localAgentRuns.authorized(id, token)
  const canvas = run && (await store.load(run.request.canvasId))
  if (!run || !canvas || !(await canEditCanvas(run.userId, canvas)) || (await isBanned(run.userId))) {
    res.status(403).json({ error: 'Local run unavailable' })
    return
  }
  if (req.method !== 'POST') {
    res.status(405).end()
    return
  }
  const server = new Server({ name: 'doop', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: run.request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.input_schema,
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const result = await localAgentRuns.execute(id, token, params.name, params.arguments ?? {})
    const content: ContentBlock[] = []
    if (typeof result.content === 'string') content.push({ type: 'text', text: result.content })
    else
      for (const block of result.content ?? []) {
        if (block.type === 'text') content.push({ type: 'text', text: block.text })
        else if (block.type === 'image' && block.source.type === 'base64') {
          content.push({ type: 'image', data: block.source.data, mimeType: block.source.media_type })
        }
      }
    return { content, isError: !!result.is_error }
  })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, req.body)
}
