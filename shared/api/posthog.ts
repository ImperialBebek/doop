import { z } from 'zod'
import { orIgnored, worded } from './fields.ts'
import type { IntegrationsStatus } from './integrations.ts'
import { json, type RouteTable } from './route.ts'

/* PostHog: connecting a project of it, and what its visitors did on a page that is a frame here. */

const heatmapKind = z.enum(['click', 'rageclick'])
export type HeatmapKind = z.infer<typeof heatmapKind>

/** How visitors used a page, from those whose screen is about as wide as its frame. */
export interface HeatmapData {
  page: string
  width: number
  days: number
  type: HeatmapKind
  /** how often they clicked where, in the frame's own pixels */
  points: { x: number; y: number; n: number }[]
  /** visits by the furthest pixel they saw, in buckets of 100, ascending */
  reach: { y: number; n: number }[]
}

const credentials = z.object({ host: z.string().max(500), key: z.string().max(500) })

export const posthogRoutes = {
  /** the projects this key can read, to pick one */
  'POST /api/integrations/posthog/projects': {
    body: worded('Enter your PostHog address and personal API key.', credentials),
    answer: json<{ projects: { id: string; name: string }[] }>(),
  },
  'POST /api/integrations/posthog/connect': {
    body: worded('Pick a PostHog project.', credentials.extend({ projectId: z.string().max(20) })),
    answer: json<IntegrationsStatus>(),
  },
  'DELETE /api/integrations/posthog': { answer: json<IntegrationsStatus>() },

  /** for a frame imported from a website: read through the caller's own connection, never the
   *  canvas owner's */
  'GET /api/canvases/:id/posthog/heatmap': {
    query: z.object({
      frameId: orIgnored(z.string()),
      /** clicks without it */
      type: heatmapKind.optional(),
      /** how far back: 30 without it */
      days: orIgnored(z.preprocess((sent: number) => Number(sent), z.number().int().min(1).max(90))),
    }),
    answer: json<HeatmapData>(),
  },
} satisfies RouteTable
