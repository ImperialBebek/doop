import { ModelAuthError, ModelUnavailableError } from '../../../models/openaiAgent.ts'
import { env } from '../../../env.ts'
import { reportCaughtToolError } from '../diagnostics.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import { capture } from '../../../ops/analytics.ts'
import * as assets from '../../../assets/assets.ts'
import * as imageSearch from '../../imageSearch.ts'
import * as imageGen from '../../imageGen.ts'
import * as backgrounds from '../../../assets/backgrounds.ts'
import { keep } from '../../../db/writes/journal.ts'
import { text, err } from '../responses.ts'
import { searches, generations } from '../rateLimits.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerImageTools(server: McpServer, ctx: ToolContext): void {
  const { ownerId, roleOn, canvasFor, noCanvas, withRepoCardsNotice } = ctx

  server.registerTool(
    'generate_image',
    {
      title: 'Generate an image with AI',
      description:
        'Generate an image from a text prompt and save it as a canvas asset. Returns a permanent URL and a preview. Generation may use quota or incur charges.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        ...TOOL_SHAPES.generate_image,
        canvas_id: z.string().describe('The canvas this image belongs to'),
        agent_name: agentName,
      },
    },
    async ({ prompt, aspect, quality, canvas_id, agent_name }) => {
      if (!(await canvasFor(canvas_id, 'edit'))) return noCanvas(canvas_id)
      if (!generations.take(ownerId ?? agent_name)) return err('image generation rate limit — wait a minute')
      try {
        const image = await imageGen.generateImage(ownerId, { prompt, aspect, quality })
        keep()
        const asset = await assets.createAsset(image.buf, { canvasId: canvas_id, ownerId, uploadedBy: agent_name })
        const url = `${env.BETTER_AUTH_URL}/a/${asset.id}.${asset.ext}`
        capture(ownerId ?? agent_name, 'image_generated', {
          canvas_id,
          aspect,
          quality,
          billed_to: image.billedTo,
        })
        const result = {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  ok: true,
                  url,
                  width: image.width,
                  height: image.height,
                  mime: asset.mime,
                  size_bytes: asset.size,
                  billed_to: image.billedTo,
                  usage: `<img src="${url}" alt="" style="object-fit: cover">`,
                },
                null,
                2,
              ),
            },
            { type: 'image' as const, data: image.preview.data, mimeType: image.preview.mime },
            {
              type: 'text' as const,
              text: 'Preview above — judge it before embedding. If it misses, refine the prompt (say what was wrong) rather than regenerating blind. The URL is permanent and safe to reference in any frame.',
            },
          ],
        }
        return result
      } catch (e) {
        if (!(e instanceof ModelAuthError || e instanceof ModelUnavailableError)) reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'image generation failed')
      }
    },
  )

  server.registerTool(
    'search_images',
    {
      title: 'Search stock photos',
      description:
        'Search free stock photography (Pexels) and get back candidate photos WITH visual thumbnails — look at them and pick the one that fits the frame\'s mood, palette and crop. Use concrete, scene-level queries ("team collaborating loft office", not "business"). Embed the returned image_url directly in frame HTML: it is already a permanent copy on this origin, so it needs no upload_asset. Always write a real alt text.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        ...TOOL_SHAPES.search_images,
        canvas_id: z
          .string()
          .optional()
          .describe('The canvas you are designing on (tells you when it has repo import cards for your agent)'),
        agent_name: agentName,
      },
    },
    async ({ query, orientation, count, canvas_id, agent_name }) => {
      if (!imageSearch.photoSearchEnabled())
        return err(
          'photo search is not configured on this server (PEXELS_API_KEY is not set) — draw the visual as inline SVG/CSS instead, or ask your human for an image to upload',
        )
      if (!searches.take(ownerId ?? agent_name)) return err('search rate limit — wait a minute')
      try {
        const photos = await imageSearch.searchPhotos(query, { orientation, count })
        if (photos.length === 0)
          return text({ ok: true, photos: [], note: `No results for "${query}" — try a broader or more visual query.` })
        const thumbs = await Promise.all(photos.map((p) => imageSearch.fetchThumb(p.thumb_url)))
        type ResultBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
        const content: ResultBlock[] = [
          {
            type: 'text' as const,
            text: `${photos.length} photo(s) for "${query}" — thumbnails below, pick by number:`,
          },
        ]
        photos.forEach((p, i) => {
          const thumb = thumbs[i]
          if (thumb) content.push({ type: 'image' as const, data: thumb.data, mimeType: thumb.mime })
          content.push({
            type: 'text' as const,
            text: `#${i + 1}${p.alt ? ` — ${p.alt}` : ''} (${p.width}×${p.height}, avg ${p.avg_color}, by ${p.photographer})\nimage_url: ${p.image_url}`,
          })
        })
        content.push({
          type: 'text' as const,
          text: 'Embed the chosen image_url directly (<img src> or CSS background, object-fit: cover), or upload_asset with source_url for a permanent copy. Pexels license: free to use and modify, no attribution required.',
        })
        const result = { content }
        /* no gate read this canvas's role: its notices go by one read here */
        if (canvas_id) await roleOn(canvas_id)
        return canvas_id ? await withRepoCardsNotice(result, canvas_id) : result
      } catch (e) {
        reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'photo search failed')
      }
    },
  )

  server.registerTool(
    'list_backgrounds',
    {
      title: 'List backgrounds',
      description:
        'Browse a curated library of premium backgrounds for hero sections, section bands and bento tiles — soft glows, grainy meshes, aurora ribbons, neon, painterly landscapes — as a page of thumbnails you look at, each with palette hexes and a ready-to-paste CSS line that includes a legibility scrim. Reach for it when a hero or full-bleed section wants atmosphere, depth or a focal glow; a quiet typographic design can stay flat, but a default two-stop gradient is rarely right. Filter by tone (light/dark — match your copy color), slot and style; an optional query ("warm sunset", "dark teal") only reorders. Then decide like a designer: does one of these genuinely fit the frame\'s style and palette? If yes, use it and put the copy in its text_zone. If not, call again with a different filter, or draw the background yourself.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.list_backgrounds,
        canvas_id: z
          .string()
          .optional()
          .describe('The canvas you are designing on (tells you when it has repo import cards for your agent)'),
        agent_name: agentName,
      },
    },
    async ({ query, tone, style, slot, count, canvas_id }) => {
      try {
        const listing = await backgrounds.browseBackgrounds({ query, tone, style, slot, count }, env.BETTER_AUTH_URL)
        if (!listing)
          return err(
            'the background library is empty on this server — draw the background as CSS (layered radial-gradients with a grain overlay) instead',
          )
        const { results } = listing
        if (results.length === 0)
          return text({
            ok: true,
            backgrounds: [],
            note: 'No backgrounds match the tone/style/slot filters you set — drop one and call again.',
          })
        const thumbs = await Promise.all(results.map((r) => backgrounds.fetchThumb(r.id)))
        type ResultBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
        const content: ResultBlock[] = [{ type: 'text' as const, text: backgrounds.listHeadline(listing, query) }]
        results.forEach((r, i) => {
          const thumb = thumbs[i]
          if (thumb) content.push({ type: 'image' as const, data: thumb.data, mimeType: thumb.mime })
          content.push({ type: 'text' as const, text: backgrounds.describeBackground(r, i) })
        })
        content.push({ type: 'text' as const, text: backgrounds.BACKGROUND_USAGE_NOTE })
        const result = { content }
        /* no gate read this canvas's role: its notices go by one read here */
        if (canvas_id) await roleOn(canvas_id)
        return canvas_id ? await withRepoCardsNotice(result, canvas_id) : result
      } catch (e) {
        reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'background search failed')
      }
    },
  )

  server.registerTool(
    'search_icons',
    {
      title: 'Search icons',
      description:
        'Search 200,000+ open-source UI icons (Iconify: Material, Lucide, Tabler, Phosphor, …) and get hotlinkable SVG URLs for frame HTML. Search one concept per call ("shopping cart", "arrow right") — multi-concept queries return nothing; call once per icon. Results are semantically named ids — pick by name. For company/brand logos use search_logos instead.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        ...TOOL_SHAPES.search_icons,
        canvas_id: z
          .string()
          .optional()
          .describe('The canvas you are designing on (tells you when it has repo import cards for your agent)'),
        agent_name: agentName,
      },
    },
    async ({ query, limit, canvas_id }) => {
      try {
        const icons = await imageSearch.searchIcons(query, { limit })
        const result = text({
          ok: true,
          icons,
          ...(icons.length === 0 ? { note: `No results for "${query}" — try a synonym or broader concept.` } : {}),
          usage: imageSearch.ICON_USAGE_NOTE,
        })
        /* no gate read this canvas's role: its notices go by one read here */
        if (canvas_id) await roleOn(canvas_id)
        return canvas_id ? await withRepoCardsNotice(result, canvas_id) : result
      } catch (e) {
        reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'icon search failed')
      }
    },
  )

  server.registerTool(
    'search_logos',
    {
      title: 'Search company logos',
      description:
        'Find a company\'s logo by brand name or domain — returns the company\'s real mark as a hotlinkable URL (a thumbnail is included when possible so you can confirm the brand), plus open-source vector marks (SVG) for well-known brands. One company per call — for a logo wall, call once per brand. The exact domain ("acme.io") resolves far more reliably than a name ("Acme"). Use for customer-logo walls, "works with" integration rows, testimonial cards, press bars. Mind each result\'s size guidance: favicon-sourced logos are small rasters — never scale them up.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        ...TOOL_SHAPES.search_logos,
        canvas_id: z
          .string()
          .optional()
          .describe('The canvas you are designing on (tells you when it has repo import cards for your agent)'),
        agent_name: agentName,
      },
    },
    async ({ query, count, canvas_id, agent_name }) => {
      if (!searches.take(ownerId ?? agent_name)) return err('search rate limit — wait a minute')
      try {
        const { brands, vector } = await imageSearch.lookupLogos(query, count)
        if (brands.length === 0 && vector.length === 0)
          return text({
            ok: true,
            logos: [],
            note: `No logo found for "${query}" — retry with the company's exact domain (e.g. "acme.io"). If that also fails, search a different real brand instead of drawing a placeholder, or ask your human for a logo file to upload_asset.`,
          })
        type ResultBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
        const content: ResultBlock[] = [{ type: 'text' as const, text: `Logo results for "${query}":` }]
        const brandBlocks: ResultBlock[] = []
        if (brands.length > 0) {
          const thumbs = await Promise.all(
            brands.map(async (b) => b.thumb ?? (await imageSearch.fetchThumb(b.thumb_url))),
          )
          brands.forEach((b, i) => {
            const thumb = thumbs[i]
            if (thumb) brandBlocks.push({ type: 'image' as const, data: thumb.data, mimeType: thumb.mime })
            brandBlocks.push({
              type: 'text' as const,
              text: `#${i + 1} — ${b.name} (${b.domain})${b.source === 'favicon' ? ' · favicon' : ''}\nlogo_url: ${b.logo_url}`,
            })
          })
        }
        const vectorBlocks: ResultBlock[] =
          vector.length > 0
            ? [
                {
                  type: 'text' as const,
                  text: `Open-source vector marks:\n${vector.map((v) => `${v.id} → ${v.svg_url}`).join('\n')}`,
                },
              ]
            : []
        if (imageSearch.vectorFirst(brands, vector)) content.push(...vectorBlocks, ...brandBlocks)
        else content.push(...brandBlocks, ...vectorBlocks)
        content.push({ type: 'text' as const, text: imageSearch.LOGO_USAGE_NOTE })
        const result = { content }
        /* no gate read this canvas's role: its notices go by one read here */
        if (canvas_id) await roleOn(canvas_id)
        return canvas_id ? await withRepoCardsNotice(result, canvas_id) : result
      } catch (e) {
        reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'logo search failed')
      }
    },
  )
}
