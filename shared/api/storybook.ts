import { z } from 'zod'
import {
  MAX_STORYBOOK_COMPONENTS,
  type StorybookOffer,
  type StorybookRunResult,
  type StorybookSourceView,
} from '../storybookSource.ts'
import { anyText, orIgnored, worded } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* A Storybook's components as the canvas's own: which it offers, importing some of them, and
   syncing them when it changes. An import runs on after its answer: the job says how it goes. */

/** An import or sync as the server reports it while it runs and after. */
export interface StorybookJobView {
  id: string
  state: 'running' | 'done' | 'failed'
  progress: { status: string; done: number; total: number }
  result?: StorybookRunResult
  summary?: string
  error?: string
}

export interface StorybookDiscovery {
  url: string
  components: StorybookOffer[]
  /** what the canvas already imports from it */
  source: StorybookSourceView | null
}

const upTo300 = orIgnored(
  z
    .string()
    .min(1)
    .overwrite((text) => text.slice(0, 300)),
)

/** The components to import, each by its story's title. */
export const storybookPicks = z.array(
  z.preprocess(
    (sent: string | { title: string; storyId?: string; select?: string }) =>
      typeof sent === 'string' ? { title: sent } : sent,
    z.object({
      title: z
        .string()
        .max(300)
        .refine((title) => title.trim() !== ''),
      /** a story other than the one the import picks by itself */
      storyId: upTo300,
      /** a selector for the part of the story that is the component */
      select: upTo300,
    }),
  ),
)

const started = json<{ job: StorybookJobView }>()

export const storybookRoutes = {
  'POST /api/canvases/:id/storybook/discover': { body: z.object({ url: anyText }), answer: json<StorybookDiscovery>() },
  'POST /api/canvases/:id/storybook/import': {
    body: z.object({
      components: worded('pick at least one component', storybookPicks.min(1)).refine(
        (picks) => picks.length <= MAX_STORYBOOK_COMPONENTS,
        `an import takes up to ${MAX_STORYBOOK_COMPONENTS} components at a time`,
      ),
      url: anyText,
    }),
    answer: started,
  },
  'GET /api/canvases/:id/storybook/jobs/:jobId': { answer: json<{ job: StorybookJobView }>() },
  'GET /api/canvases/:id/storybook/sources': { answer: json<{ sources: StorybookSourceView[] }>() },
  'POST /api/canvases/:id/storybook/sources/:sourceId/sync': { answer: started },
  /** the components stay: only the link to the Storybook goes */
  'DELETE /api/canvases/:id/storybook/sources/:sourceId': { answer: json<{ ok: true }>() },
} satisfies RouteTable
