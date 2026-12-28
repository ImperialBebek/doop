import express from 'express'
import * as actions from '../../canvas/actions.ts'
import { refuse, routesOn, type Refusal } from '../../http/apiRoute.ts'
import type { CanvasRouteHelpers } from '../../extensions.ts'
import { messageOf } from '../../http/http.ts'
import type { StorybookOffer } from '../../../shared/storybookSource.ts'
import { storybookBase } from '../../../shared/storybookIndex.ts'
import { readStorybook } from './importer.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { jobById, jobView, startStorybookJob, StorybookBusyError } from './jobs.ts'
import { deleteSource, publicView, sourceById, sourceByUrl, sourcesOf } from './sources.ts'

/**
 * The import section's HTTP surface, under /api/canvases/:id/storybook (edit role): read a
 * Storybook's components, import a pick, list and sync what the canvas imports from.
 * See .context/reference/storybook.md, "Surfaces".
 */

const NOT_FOUND = refuse(404, 'not found')
const TOO_MANY_IMPORTS = refuse(429, 'too many imports — wait a minute')

/** `work`, with whatever goes wrong in it answered: it is nearly always the Storybook's doing. */
const orWhyNot =
  <Request, Answer>(fallback: string, work: (request: Request) => Promise<Answer>) =>
  async (request: Request): Promise<Answer | Refusal> => {
    try {
      return await work(request)
    } catch (error) {
      if (error instanceof StorybookBusyError) return refuse(409, error.message)
      /* not saved, or busy: nothing is wrong with what was asked */
      if (error instanceof RetryLaterError) throw error
      const message = messageOf(error, fallback)
      console.warn('[storybook]', fallback, message)
      return refuse(400, message)
    }
  }

const counted = (components: unknown[]) =>
  `${components.length} ${components.length === 1 ? 'component' : 'components'} from Storybook`

export function storybookCanvasRouter({ canvas, takeImportSlot }: CanvasRouteHelpers): express.Router {
  const router = express.Router({ mergeParams: true })
  const on = routesOn(router, '/api/canvases/:id/storybook')
  const editor = canvas('edit')

  on(
    'POST /api/canvases/:id/storybook/discover',
    editor,
    orWhyNot('reading the Storybook failed', async ({ canvas, user, body }) => {
      if (!takeImportSlot(user.id)) return TOO_MANY_IMPORTS
      const { base, components } = await readStorybook(body.url)
      const source = await sourceByUrl(canvas.id, base.href)
      const offers: StorybookOffer[] = components.map((component) => ({
        title: component.title,
        name: component.name,
        stories: component.stories.length,
        ...(component.codePath ? { codePath: component.codePath } : {}),
      }))
      return { url: base.href, components: offers, source: source ? publicView(source) : null }
    }),
  )

  on(
    'POST /api/canvases/:id/storybook/import',
    editor,
    orWhyNot('the import could not start', async ({ canvas, user, body: { components: picks, url }, res }) => {
      const base = storybookBase(url).href
      if (!takeImportSlot(user.id)) return TOO_MANY_IMPORTS
      const actor = actions.resolveActor({ name: user.name, kind: 'user' })
      const input = { canvasId: canvas.id, url: base, picks, user: { id: user.id, name: user.name }, actor }
      const job = await startStorybookJob(input, `Importing ${counted(picks)}`)
      res.status(202)
      return { job: jobView(job) }
    }),
  )

  on(
    'GET /api/canvases/:id/storybook/sources',
    editor,
    orWhyNot('reading the Storybooks failed', async ({ canvas }) => ({
      sources: (await sourcesOf(canvas.id)).map(publicView),
    })),
  )

  on(
    'POST /api/canvases/:id/storybook/sources/:sourceId/sync',
    editor,
    orWhyNot('the sync could not start', async ({ canvas, user, params, res }) => {
      const source = await sourceById(canvas.id, params.sourceId)
      if (!source) return NOT_FOUND
      if (!takeImportSlot(user.id)) return TOO_MANY_IMPORTS
      const job = await startStorybookJob(
        {
          canvasId: canvas.id,
          url: source.url,
          picks: source.components,
          syncSourceId: source.id,
          user: { id: user.id, name: user.name },
          actor: actions.resolveActor({ name: user.name, kind: 'user' }),
        },
        `Syncing ${counted(source.components)}`,
      )
      res.status(202)
      return { job: jobView(job) }
    }),
  )

  on(
    'DELETE /api/canvases/:id/storybook/sources/:sourceId',
    editor,
    orWhyNot('removing the Storybook failed', async ({ canvas, params }) =>
      (await deleteSource(canvas.id, params.sourceId)) ? { ok: true as const } : NOT_FOUND,
    ),
  )

  on('GET /api/canvases/:id/storybook/jobs/:jobId', editor, ({ canvas, params }) => {
    const job = jobById(canvas.id, params.jobId)
    return job ? { job: jobView(job) } : NOT_FOUND
  })

  return router
}
