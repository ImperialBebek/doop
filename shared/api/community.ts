import type { CommunityItem, WireCanvas } from '../types.ts'
import type { ComponentPreview } from './components.ts'
import { json, type RouteTable } from './route.ts'

/* The community gallery: designs their owners listed, for anyone signed in to look at and copy.
   Listing one is in canvases.ts, copying its components in components.ts. */

export const communityRoutes = {
  /** every listing, newest first */
  'GET /api/community': { answer: json<CommunityItem[]>() },
  'GET /api/community/:id/components/:componentId/preview': { answer: json<ComponentPreview>() },
  /** a copy where the caller's new canvases go, its frames answered as those of a duplicate */
  'POST /api/community/:id/copy': { answer: json<WireCanvas>(), failure: 'could not copy this design' },
} satisfies RouteTable
