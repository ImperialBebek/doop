import { reportCaughtToolError } from '../diagnostics.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import { GUIDE_TOPIC_SUMMARIES, GUIDE_TOPICS, guideFor } from '../../guide.ts'
import {
  describeInspiration,
  INSPIRATION_NO_MATCH_NOTE,
  INSPIRATION_UNAVAILABLE_NOTE,
  INSPIRATION_USAGE_NOTE,
  inspirationSearchEnabled,
  searchInspiration,
} from '../../inspiration.ts'
import * as imageSearch from '../../imageSearch.ts'
import { extensions } from '../../../extensions.ts'
import { text, err } from '../responses.ts'
import { searches } from '../rateLimits.ts'
import { agentName, type ToolContext } from '../context.ts'

/** What this server's integrations add to the main guide. */
function extensionGuideLines(): string[] {
  return extensions.flatMap((extension) => extension.mcpGuideLines ?? [])
}

export function registerDiscoveryTools(server: McpServer, ctx: ToolContext): void {
  const { ownerId, roleOn, withRepoCardsNotice } = ctx

  server.registerTool(
    'get_guide',
    {
      title: 'Read the Doop agent guide',
      description: `Read the Doop agent guide. Call with topic "doop-instructions" ONCE before using other Doop tools (the main guide: review checkpoints, the brief, streaming, frames, tokens, components, design quality, etiquette), and again if a long conversation may have compressed it. Other topics, to load when a task needs one: ${GUIDE_TOPICS.filter(
        (topic) => topic !== 'doop-instructions',
      )
        .map((topic) => `"${topic}" (${GUIDE_TOPIC_SUMMARIES[topic]})`)
        .join('; ')}.`,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        topic: z.enum(GUIDE_TOPICS).describe('Guide topic to load'),
      },
    },
    async ({ topic }) => {
      const guide = guideFor(topic, extensionGuideLines())
      if (topic !== 'export') return text(guide)
      const downloads = extensions.flatMap(({ publicFrameExport: file }) =>
        file ? [`format "${file.format}": ${file.description}`] : [],
      )
      return text([guide, ...downloads].join('\n'))
    },
  )

  server.registerTool(
    'search_inspiration',
    {
      title: 'Search design inspiration',
      description:
        'Search One Page Love\'s hand-curated gallery of real, well-designed live websites and SEE thumbnails of each, with their tags (style, color, fonts, genre, sections). Call it FIRST when writing a design brief — it is the required inspiration step, especially for landing pages. Query the genre plus the look you want in the words the catalog is tagged with ("saas landing page, dark minimal", "finance, editorial", "portfolio, typographic", "pricing, illustrative"), not the product noun alone. The catalog is landing pages and one-page sites, not app screens: for a dashboard or app UI, query the product\'s register ("saas, minimal") and take the type, color and density from it. Study the thumbnails, pick the ONE exemplar that fits the brief best and follow it — do not blend several — and name it in the brief. Do not embed these screenshots in a frame.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        ...TOOL_SHAPES.search_inspiration,
        canvas_id: z
          .string()
          .optional()
          .describe('The canvas you are designing on (tells you when it has repo import cards for your agent)'),
        agent_name: agentName,
      },
    },
    async ({ query, count, canvas_id, agent_name }) => {
      if (!inspirationSearchEnabled()) return text({ ok: true, results: [], note: INSPIRATION_UNAVAILABLE_NOTE })
      if (!searches.take(ownerId ?? agent_name)) return err('search rate limit — wait a minute')
      try {
        const results = await searchInspiration(query, count ?? 4)
        if (results.length === 0)
          return text({ ok: true, results: [], note: `No inspiration for "${query}" — ${INSPIRATION_NO_MATCH_NOTE}.` })
        const thumbs = await Promise.all(results.map((r) => imageSearch.fetchThumb(r.thumb_url)))
        type ResultBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
        const content: ResultBlock[] = [
          {
            type: 'text' as const,
            text: `${results.length} exemplar(s) for "${query}" — study each thumbnail with its style facts:`,
          },
        ]
        results.forEach((r, i) => {
          const thumb = thumbs[i]
          if (thumb) content.push({ type: 'image' as const, data: thumb.data, mimeType: thumb.mime })
          content.push({ type: 'text' as const, text: describeInspiration(r, i) })
        })
        content.push({ type: 'text' as const, text: INSPIRATION_USAGE_NOTE })
        const result = { content }
        /* no gate read this canvas's role: its notices go by one read here */
        if (canvas_id) await roleOn(canvas_id)
        return canvas_id ? await withRepoCardsNotice(result, canvas_id) : result
      } catch (e) {
        reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'inspiration search failed')
      }
    },
  )
}
