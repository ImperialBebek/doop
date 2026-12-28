import { z } from 'zod'
import { TOKEN_TYPES, type DesignToken, type DesignTokenInput, type TokenResult } from '../designTokens.ts'
import { keyed } from '../schemaFields.ts'
import { checkedByWrite, orIgnored } from './fields.ts'
import { json, type RouteTable } from './route.ts'

const newToken = z.object({
  name: z.string(),
  type: z.enum(TOKEN_TYPES),
  value: z.string(),
  themes: keyed(z.string()).optional(),
  description: z.string().optional(),
})

const tokenEdit = newToken
  .omit({ name: true })
  .extend({
    newName: z.string(),
    /** merged into the token's own; null takes a theme's value away */
    themes: keyed(z.string().nullable()),
    order: z.number(),
    delete: z.boolean(),
  })
  .partial()

/** The canvas's design tokens (shared/designTokens.ts), and its themes for them. */
export const tokenRoutes = {
  /** with `format`, sent as a file for a codebase instead: CSS, Tailwind v4's `@theme`, Markdown */
  'GET /api/canvases/:id/tokens': {
    query: z.object({ format: orIgnored(z.enum(['css', 'tailwind', 'md'])) }),
    answer: json<DesignToken[]>(),
  },
  /** a result for each: one that is refused stops none of the others */
  'POST /api/canvases/:id/tokens': {
    body: z.preprocess(
      /* one token by itself is a list of it */
      (sent: { tokens: DesignTokenInput[] }) => (Array.isArray(sent.tokens) ? sent : { tokens: [sent] }),
      z.object({ tokens: z.array(checkedByWrite(newToken)).max(200, 'at most 200 tokens per request') }),
    ),
    answer: json<{ results: TokenResult[]; tokens: DesignToken[] }>(),
  },
  'PUT /api/canvases/:id/tokens/:name': {
    body: checkedByWrite(tokenEdit),
    answer: json<{ result: TokenResult; tokens: DesignToken[] }>(),
  },
  'DELETE /api/canvases/:id/tokens/:name': { answer: json<{ ok: true; tokens: DesignToken[] }>() },
  /** the themes (light, dark, …) in display order, after `renames`. One that leaves takes its values along */
  'PUT /api/canvases/:id/token-themes': {
    body: checkedByWrite(
      z.object({
        themes: z.array(z.string()),
        renames: z.array(z.object({ from: z.string(), to: z.string() })).optional(),
      }),
    ),
    answer: json<{ themes: string[]; tokens: DesignToken[] }>(),
  },
} satisfies RouteTable
