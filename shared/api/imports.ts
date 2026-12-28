import { z } from 'zod'
import type { Frame } from '../types.ts'
import { actor, anyText, orIgnored } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* Pages of a website as frames. */

interface DiscoveredPage {
  url: string
  title: string
}

export interface DiscoveredSite {
  siteUrl: string
  pages: DiscoveredPage[]
  truncated: boolean
}

export interface WebsiteImportResult {
  frames: Frame[]
  failures: { url: string; error: string }[]
}

export const importRoutes = {
  /** the pages of a site, to pick from: nothing is on the canvas yet */
  'POST /api/canvases/:id/import/discover': { body: z.object({ url: anyText }), answer: json<DiscoveredSite>() },
  /** the page at `url`, or the ones picked of a site (`urls`): one that fails is named beside the
   *  frames of the others */
  'POST /api/canvases/:id/import': {
    body: z.object({ url: anyText.optional(), urls: orIgnored(z.array(anyText)), actor }),
    answer: json<Frame | WebsiteImportResult>(),
  },
} satisfies RouteTable
