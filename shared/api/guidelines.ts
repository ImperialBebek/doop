import { z } from 'zod'
import type { GuidelineDoc, MemoryProposal } from '../types.ts'
import { flag, orIgnored } from './fields.ts'
import { json, sent, type RouteTable } from './route.ts'

/** The canvas's design guides, and the memory that suggests rules for them. */
export const guidelineRoutes = {
  /** `markdown` empty deletes the guide; left out, only its display name or its place on the canvas change */
  'PUT /api/canvases/:id/guidelines/:name': {
    body: z.object({
      markdown: z.preprocess(
        (text: string | undefined) => (text === undefined ? text : String(text ?? '')),
        z.string().optional(),
      ),
      title: orIgnored(z.string()),
      x: orIgnored(z.number()),
      y: orIgnored(z.number()),
    }),
    answer: json<{ ok: true; doc?: GuidelineDoc; deleted?: true }>(),
  },
  /** newest first; empty markdown is where the guide was deleted */
  'GET /api/canvases/:id/guidelines/:name/history': {
    answer: json<{ markdown: string; savedAt: number; savedBy: string }[]>(),
  },
  /** the tokens and the guides as one document: what a coding agent pulls into a repo as its DESIGN.md */
  'GET /api/canvases/:id/styleguide.md': { answer: sent('text/markdown') },
  /** whether what people settle with the agents is kept as decisions */
  'PUT /api/canvases/:id/decision-capture': {
    body: z.object({ enabled: z.boolean('enabled must be a boolean') }),
    answer: json<{ enabled: boolean }>(),
  },
  'DELETE /api/canvases/:id/decisions/:decisionId': { answer: json<{ ok: true }>() },
  /** accept a suggested rule into its guide, or turn it down */
  'POST /api/canvases/:id/proposals/:pid': { body: z.object({ accept: flag }), answer: json<MemoryProposal>() },
} satisfies RouteTable
