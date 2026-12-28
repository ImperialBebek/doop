import express from 'express'
import { evaluatePostHogWatch, runPostHogPull } from './automation.ts'
import { z } from 'zod'
import { importedPageSource } from '../../../shared/importSource.ts'
import type { McpToolResult, ServerExtension } from '../../extensions.ts'
import { PostHogError } from './client.ts'
import {
  connect,
  connectionStatus,
  disconnect,
  getConnection,
  projectsFor,
  type PostHogConnection,
} from './connection.ts'
import { heatmapInput, insightsInput, pageHeatmap, pageInsights, pagesInput, topPages } from './insights.ts'

const POSTHOG_NOT_CONNECTED = 'Connect PostHog on the Integrations page first.'

/** Run one read against the user's own PostHog connection, answering with
 *  the reason when there is none or PostHog refuses. Shared by the MCP tools
 *  and the resident agents, so both say the same thing. */
export async function withPostHog<T>(
  userId: string | undefined,
  run: (connection: PostHogConnection) => Promise<T>,
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const connection = userId ? await getConnection(userId) : undefined
  if (!connection) return { ok: false, error: POSTHOG_NOT_CONNECTED }
  try {
    return { ok: true, data: await run(connection) }
  } catch (error) {
    if (error instanceof PostHogError) return { ok: false, error: error.message }
    if (error instanceof z.ZodError) {
      return { ok: false, error: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') }
    }
    console.error('[posthog] read failed', error)
    return { ok: false, error: 'Could not read PostHog.' }
  }
}

export const LIST_PAGES_DESCRIPTION =
  'List the most viewed pages in your human’s connected PostHog project (pageviews and unique visitors over the last N days). Use it to find the exact URL PostHog records before get_page_insights, or to choose which page most deserves a redesign.'

export const PAGE_INSIGHTS_DESCRIPTION =
  'Read how real visitors use one page, from your human’s connected PostHog project: traffic, bounce rate and session length when it is the landing page, exit rate, scroll depth (how many visitors reach 25/50/75/95% of the page), the most clicked elements, rage clicks and dead clicks (frustration), the pages visitors go to next, and links to the session recordings most worth watching (rage-clicked or erroring sessions first). Pass the page URL; query and fragment are ignored. Use it before redesigning a live page: import_webpage the page, read its insights, then design variants that fix what the data shows, and say which finding each change answers. The numbers are aggregates; the data is your human’s analytics, so do not quote it outside the canvas.'

export const posthogExtension: ServerExtension = {
  id: 'posthog',
  connectionStatus,
  connectRouter: ({ respondWithStatus }) => {
    const router = express.Router()
    const credentials = z.object({ host: z.string().max(500), key: z.string().max(500) })
    const fail = (res: express.Response, error: unknown, next: express.NextFunction) => {
      if (error instanceof PostHogError) return res.status(error.status).json({ error: error.message })
      next(error)
    }
    router.post('/projects', async (req, res, next) => {
      const input = credentials.safeParse(req.body)
      if (!input.success) return res.status(400).json({ error: 'Enter your PostHog address and personal API key.' })
      try {
        res.json({ projects: await projectsFor(input.data.host, input.data.key) })
      } catch (error) {
        fail(res, error, next)
      }
    })
    router.post('/connect', async (req, res, next) => {
      const input = credentials.extend({ projectId: z.string().max(20) }).safeParse(req.body)
      if (!input.success) return res.status(400).json({ error: 'Pick a PostHog project.' })
      try {
        await connect(req.user!.id, input.data)
        await respondWithStatus(req, res)
      } catch (error) {
        fail(res, error, next)
      }
    })
    router.delete('/', async (req, res, next) => {
      try {
        await disconnect(req.user!.id)
        await respondWithStatus(req, res)
      } catch (error) {
        next(error)
      }
    })
    return router
  },
  canvasRouter: ({ requireCanvas }) => {
    const router = express.Router({ mergeParams: true })
    /* the overlay on an imported frame: the page it was captured from, read
       with the viewer's own PostHog connection — never the canvas owner's */
    router.get<{ id: string }>('/heatmap', async (req, res) => {
      const canvas = await requireCanvas(req, res, req.params.id, 'view')
      if (!canvas) return
      const frame = canvas.frames.find((candidate) => candidate.id === req.query.frameId)
      if (!frame) return res.status(404).json({ error: 'Frame not found.' })
      const url = importedPageSource(frame.html)
      if (!url) return res.status(400).json({ error: 'This frame was not imported from a website.' })
      const input = heatmapInput.safeParse({
        url,
        width: Math.round(frame.width),
        days: req.query.days ? Number(req.query.days) : undefined,
        type: req.query.type,
      })
      if (!input.success) return res.status(400).json({ error: 'This frame is too narrow or wide for a heatmap.' })
      const result = await withPostHog(req.user!.id, (connection) => pageHeatmap(connection, input.data))
      if (!result.ok)
        return res.status(result.error === POSTHOG_NOT_CONNECTED ? 409 : 502).json({ error: result.error })
      res.json(result.data)
    })
    return router
  },
  registerMcpTools: (server, helpers) => {
    async function read(run: (connection: PostHogConnection) => Promise<unknown>): Promise<McpToolResult> {
      const result = await withPostHog(helpers.ownerId, run)
      return result.ok ? helpers.text(result.data) : helpers.err(result.error)
    }
    const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    server.registerTool(
      'list_posthog_pages',
      {
        title: 'List pages in PostHog',
        description: LIST_PAGES_DESCRIPTION,
        annotations,
        inputSchema: pagesInput.shape,
      },
      (input) => read((connection) => topPages(connection, input)),
    )
    server.registerTool(
      'get_page_insights',
      {
        title: 'Read page analytics from PostHog',
        description: PAGE_INSIGHTS_DESCRIPTION,
        annotations,
        inputSchema: insightsInput.shape,
      },
      (input) => read((connection) => pageInsights(connection, input)),
    )
  },
  runAutomationPull: (step, ctx) => {
    if (step.provider !== 'posthog') throw new Error('not a posthog pull')
    return runPostHogPull(step, ctx)
  },
  evaluateAutomationWatch: (trigger, ctx) => {
    if (trigger.type !== 'posthog') throw new Error('not a posthog watch')
    return evaluatePostHogWatch(trigger, ctx)
  },
  mcpGuideLines: [
    '- PostHog: with your human’s PostHog connected, get_page_insights reads how visitors really use a live page (bounce, scroll depth, top/rage/dead clicks, next pages, recordings worth watching) and list_posthog_pages finds the URLs it has data for. For a redesign of a live page: import_webpage it, read its insights, then design variants aimed at what the data shows and name the finding each change answers. People can paint the same click heatmap over the imported frame from its right-click menu.',
  ],
}
