import {
  CLAUDE_EFFORTS,
  CLI_AGENTS,
  MAX_CLI_MODELS,
  isClaudeModel,
  isCliAgentId,
  isCliModel,
  type LocalAgentKind,
} from '../../../shared/localAgent.ts'
import { Router, type Request, type Response } from 'express'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type ContentBlock } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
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
/* an alias or a pinned claude-* id (the shell checks the shape again before
   it becomes a CLI argument), and the CLI's effort levels or none */
const preferenceSchema = z.object({
  enabled: z.boolean(),
  model: z.string().max(120).refine(isClaudeModel, 'Invalid model'),
  effort: z.enum(CLAUDE_EFFORTS).optional(),
})
const deviceSchema = z.object({ deviceId: z.uuid() })
/* what this desktop can run right now; a page from before CLI agents names
   none and runs Claude Code */
const pollSchema = deviceSchema.extend({
  agents: z
    .array(z.enum(['claude', ...CLI_AGENTS]))
    .max(8)
    .optional(),
})
/* Only what is sent changes, so a write of one setting (the list the CLI gave
   the desktop, say) never puts back an older value of another. */
const cliPreferenceSchema = z.object({
  enabled: z.boolean().optional(),
  model: z.string().max(200).refine(isCliModel, 'Invalid model').optional(),
  models: z.array(z.string().max(200)).max(MAX_CLI_MODELS).optional(),
})

localAgentRouter.get('/', (req, res, next) => {
  getLocalAgentPreference(req.user!.id)
    .then((preference) => res.json({ ...preference, online: localAgentRuns.online(req.user!.id) }))
    .catch(next)
})

localAgentRouter.put('/', (req, res, next) => {
  const parsed = preferenceSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid local agent preference' })
    return
  }
  const userId = req.user!.id
  void (async () => {
    /* the Plan's switch ends Claude Code's runs, not another agent's */
    if (!parsed.data.enabled) await localAgentRuns.cancel(userId, 'claude')
    await saveLocalAgentPreference(userId, parsed.data)
    /* switching the desktop app's local agent on connects an agent too */
    if (parsed.data.enabled) capture(userId, 'agent_connected', { kind: 'local' })
    res.json(await getLocalAgentPreference(userId))
    wake(userId)
  })().catch(next)
})

/** The CLI agents as this person set them up, and whether their desktop can
 *  run each right now. */
localAgentRouter.get('/cli', (req, res, next) => {
  const userId = req.user!.id
  getCliAgentPreferences(userId)
    .then((preferences) =>
      res.json(
        Object.fromEntries(
          CLI_AGENTS.map((agent) => [agent, { ...preferences[agent], online: localAgentRuns.online(userId, agent) }]),
        ),
      ),
    )
    .catch(next)
})

localAgentRouter.put('/cli/:agent', (req, res, next) => {
  const agent = req.params.agent
  const parsed = cliPreferenceSchema.safeParse(req.body)
  if (!isCliAgentId(agent) || !parsed.success) {
    res.status(400).json({ error: 'Invalid agent preference' })
    return
  }
  const userId = req.user!.id
  void (async () => {
    if (parsed.data.enabled === false) await localAgentRuns.cancel(userId, agent)
    /* only what the request sent: the save leaves the other settings as the row has them */
    const saved = await saveCliAgentPreference(userId, agent, parsed.data)
    res.json({ ...saved, online: localAgentRuns.online(userId, agent) })
    wake(userId)
  })().catch(next)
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

// POST: polling claims a run and is prohibited in read-only impersonation sessions.
localAgentRouter.post('/poll', (req, res, next) => {
  const parsed = pollSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid device' })
    return
  }
  void (async () => {
    const userId = req.user!.id
    const [plan, cli] = await Promise.all([getLocalAgentPreference(userId), getCliAgentPreferences(userId)])
    /* the desktop says what it can run; the account says what is switched on */
    const on = (agent: LocalAgentKind) => (agent === 'claude' ? plan.enabled : cli[agent].enabled)
    const agents = (parsed.data.agents ?? ['claude']).filter(on)
    if (agents.length === 0) {
      res.json({ job: null, enabled: false })
      return
    }
    const cameOnline = agents.some((agent) => !localAgentRuns.online(userId, agent))
    const job = localAgentRuns.poll(userId, parsed.data.deviceId, Date.now(), agents)
    res.json({ job, enabled: true })
    if (cameOnline) wake(userId)
  })().catch(next)
})

localAgentRouter.post('/finish/:id', (req, res, next) => {
  const parsed = deviceSchema
    .extend({ success: z.boolean(), text: z.string().max(100_000), limitReached: z.boolean().optional() })
    .safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid result' })
    return
  }
  localAgentRuns
    .finish(req.params.id!, req.user!.id, parsed.data.deviceId, parsed.data)
    .then((ok) => res.status(ok ? 200 : 409).json({ ok }))
    .catch(next)
})

localAgentRouter.post('/stop', (req, res, next) => {
  localAgentRuns
    .cancel(req.user!.id)
    .then(() => res.json({ ok: true }))
    .catch(next)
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
