import { z } from 'zod'
import { inspectInstances } from '../canvas/components/instanceInspection.ts'

const MAX_HTML_CHARS = 30_000
const MAX_MATCHES = 5

export const frameHtmlParameters = z.object({
  frame_id: z.string(),
  inspect_instances: inspectInstances.optional(),
  query: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .optional()
    .describe(
      'Find literal text case-insensitively. Returns HTML around up to five matches, with their positions. Repeat the query with next_offset as offset for more.',
    ),
  offset: z
    .int()
    .nonnegative()
    .optional()
    .describe('Start reading or searching at this character offset, counting from 0.'),
  limit: z
    .int()
    .positive()
    .optional()
    .describe(
      'Total HTML characters to return, capped at 30000. Defaults to 1000 per match for query or 20000 for a page.',
    ),
})

type RangeOptions = Pick<z.infer<typeof frameHtmlParameters>, 'query' | 'offset' | 'limit'>

export function hasHtmlRange({ query, offset, limit }: RangeOptions) {
  return query !== undefined || offset !== undefined || limit !== undefined
}

export const INSPECTION_CONFLICT =
  'Use inspect_instances on its own. For the next page of instances, put offset inside inspect_instances.'

export function htmlPortion(source: string, { query, offset = 0, limit }: RangeOptions) {
  const total_chars = source.length
  offset = Math.min(offset, total_chars)
  if (!query) {
    const end = Math.min(total_chars, offset + Math.min(limit ?? 20_000, MAX_HTML_CHARS))
    return { total_chars, offset, html: source.slice(offset, end), next_offset: end < total_chars ? end : null }
  }

  const budget = Math.min(limit ?? MAX_HTML_CHARS, MAX_HTML_CHARS)
  if (budget < query.length) return { error: 'Use a limit at least as long as query.' }
  const count = Math.min(MAX_MATCHES, Math.floor(budget / query.length))
  // Match in the original string. Lowercasing can change the length of the text before a hit.
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  literal.lastIndex = offset
  const hits: number[] = []
  for (let hit = literal.exec(source); hit; hit = literal.exec(source)) {
    hits.push(hit.index)
    if (hits.length > count) break
  }
  const next_offset = hits.length > count ? hits.pop()! : null
  const size = limit === undefined ? Math.max(1000, query.length) : Math.floor(budget / Math.max(1, hits.length))
  const matches = hits.map((index) => {
    const start = Math.max(0, index - Math.floor((size - query.length) / 2))
    return { index, offset: start, html: source.slice(start, start + size) }
  })
  return { total_chars, matches, next_offset }
}
