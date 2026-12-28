import { env } from '../../env.ts'
import type Anthropic from '@anthropic-ai/sdk'
import { store } from '../../canvas/store.ts'
import { layerExport } from '../../render/layerExport.ts'
import { fontsForCanvas } from '../../assets/fonts.ts'
import { describeLibrary, MAX_FONT_BYTES } from '../../../shared/fonts.ts'
import { addCanvasFont, uploadedFontResult } from '../../assets/canvasFontUpload.ts'
import type { Frame } from '../../../shared/types.ts'
import { rendersOnRead } from '../../canvas/frames/frameHtml.ts'
import { inspectFrameInstances } from '../../canvas/frames/frameRead.ts'
import { inlineDataRefusal, storedHtmlOf } from '../../canvas/frames/inlineData.ts'
import { webFontFamilies } from '../../../shared/webFonts.ts'
import * as actions from '../../canvas/actions.ts'
import { captureFeature } from '../../ops/featureEvents.ts'
import { inspectFrame } from '../../render/screenshot.ts'
import { fitNotes, readFitAxes, updateFrameMetaWithFit } from '../frameFit.ts'
import { commentPeople, threadAuthorIds } from '../../canvas/canvasPeople.ts'
import * as imageSearch from '../imageSearch.ts'
import * as imageGen from '../imageGen.ts'
import * as assets from '../../assets/assets.ts'
import { imagesForFrames, isStandaloneImage } from '../../assets/assets.ts'
import { frameListParameters, listResidentFrames } from '../residentFrames.ts'
import * as backgrounds from '../../assets/backgrounds.ts'
import { viewWebsite } from '../website.ts'
import { createImportedWebpageFrame, findImportedWebpageFrame } from '../../imports/webpageImport.ts'
import { z } from 'zod'
import {
  findComponent,
  frameEditProblem,
  unbalancedProblem,
  usageOf,
} from '../../canvas/components/componentActions.ts'
import { getUserName } from '../../accounts/auth.ts'
import { settleForRead } from '../../canvas/frames/propagation.ts'
import {
  noteComponentChange,
  noteComponentScreenshot,
  noteFrameChange,
  noteFrameScreenshot,
  unverifyFrame,
} from '../changeChecks.ts'
import { afterCommit, keep, savepoint } from '../../db/writes/journal.ts'
import { createDocument, saveDocument } from '../agentDocuments.ts'
import { readDesign, rewriteFrame, versionRead } from '../../canvas/frames/frameRewrite.ts'
import { COMPONENT_TOOL_NAMES, componentWriteNotes, libraryFeatureEvent, runComponentTool } from '../componentTools.ts'
import { canApproveCanvas, canvasesFor } from '../../workspaces/access.ts'
import { PreviewQueryError, previewCombinations, previewProps } from '../../render/componentPreview.ts'
import {
  describeInspiration,
  INSPIRATION_NO_MATCH_NOTE,
  INSPIRATION_UNAVAILABLE_NOTE,
  INSPIRATION_USAGE_NOTE,
  inspirationSearchEnabled,
  searchInspiration,
} from '../inspiration.ts'
import { canvasPages, framePageId } from '../../../shared/pages.ts'
import { frameMetaError } from '../../canvas/pageTools.ts'
import { listedFrameVersions, sharedToolHandler } from '../sharedToolHandlers.ts'
import { runCanvasWrite } from '../../canvas/canvasWrites.ts'
import { websiteAccessErrorMessage } from '../../imports/websiteAccess.ts'
import { recordAgentFeedback } from '../agentFeedback.ts'
import { pageInsights, topPages } from '../../integrations/posthog/insights.ts'
import { withPostHog } from '../../integrations/posthog/extension.ts'
import {
  AGENT_IDEA_CATEGORIES,
  AGENT_ISSUE_CATEGORIES,
  type AgentFeedbackCategory,
} from '../../../shared/agentFeedback.ts'
import { type RunState, createFrameInput, websiteOf, workKey } from './runState.ts'
import { replyInThread } from './comments.ts'
import type { frameScreenshotParameters } from '../agentToolShapes.ts'
import type { frameImageParameters } from './toolSchemas.ts'
import {
  completeHtml,
  DOCUMENT_HINT,
  LARGE_FRAME_HINT,
  MAX_REWRITE_CHARS,
  MAX_REWRITE_CHUNK_CHARS,
} from './frameHtml.ts'
import { canReadCanvas, canEditCanvas, readerOf, FRAME_NOT_READABLE } from './toolAccess.ts'
import { frameImageBlocks, previewImageBlocks } from './images.ts'

const MAX_HTML_READ_CHARS = 30_000

/* enough for a hero plus a retry or two; a run that wants more is looping */
const MAX_IMAGES_PER_RUN = 4

/** Has the frame no HTML to read? One held as its references has, and asking for it would write it out. */
const htmlMissing = (frame: Frame) => !rendersOnRead(frame) && typeof frame.html !== 'string'

/** Whether a frame shows a component now: it holds its main, or an instance of it. */
function frameShows(canvasId: string, frameId: string, componentId: string): boolean {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return false
  if ((canvas.components ?? []).find((def) => def.id === componentId)?.mainFrameId === frameId) return true
  return usageOf(canvas, componentId).frames.some((frame) => frame.id === frameId)
}

export async function runResidentTool(
  canvasId: string,
  block: Anthropic.ToolUseBlockParam,
  actor: ReturnType<typeof actions.resolveActor>,
  runState: RunState,
  input: { frame_id: string } & Record<string, string>,
  /** the other canvas this call may read, its reader's access checked (execTool) */
  elsewhere: string | undefined,
  ok: (content: Anthropic.ToolResultBlockParam['content']) => Anthropic.ToolResultBlockParam,
  fail: (msg: string) => Anthropic.ToolResultBlockParam,
): Promise<Anthropic.ToolResultBlockParam> {
  /** A frame a read may look at: on the run's canvas, or on the other canvas the call may read. */
  const readableFrame = (frameId: string) => {
    const f = store.getFrame(frameId)
    return f && (f.canvasId === canvasId || f.canvasId === elsewhere) ? f : undefined
  }
  /* a tool that throws answers with its error instead of failing the operation, so what it
     had changed by then is undone here (server/db/writes/journal.ts) */
  const before = savepoint()
  try {
    /* a check right after a component change sees it, not the frame as it was queued */
    await settleForRead(block.name, [canvasId])
    switch (block.name) {
      case 'list_fonts': {
        const canvas = store.getCanvas(canvasId)
        if (!canvas) return fail('canvas not found')
        return ok(JSON.stringify({ fonts: describeLibrary(fontsForCanvas(canvas)), webFonts: webFontFamilies() }))
      }
      case 'list_frames': {
        const canvas = store.getCanvas(canvasId)
        if (!canvas) return fail('canvas not found')
        return ok(JSON.stringify(listResidentFrames(canvas, block.input as z.infer<typeof frameListParameters>)))
      }
      case 'get_frame_images': {
        const frame = readableFrame(input.frame_id)
        if (!frame) return fail(FRAME_NOT_READABLE)
        const { offset = 0 } = block.input as z.infer<typeof frameImageParameters>
        const images = (await imagesForFrames([frame.id])).get(frame.id) ?? []
        return ok(
          JSON.stringify({
            pasted: isStandaloneImage(frame.html),
            images: images.sort((a, b) => a.src.localeCompare(b.src)).slice(offset, offset + 20),
            next_offset: offset + 20 < images.length ? offset + 20 : null,
          }),
        )
      }
      case 'create_frame': {
        const raw = block.input as {
          name?: string
          width?: number
          height?: number
          html?: string
          x?: number
          y?: number
          pageId?: unknown
          fit_to_content?: unknown
        }
        const fitAxes = readFitAxes(raw.fit_to_content)
        if (!fitAxes.ok) return fail(fitAxes.error)
        const canvas = store.getCanvas(canvasId)
        if (!canvas) return fail('canvas not found')
        const pageId = typeof raw.pageId === 'string' && raw.pageId.trim() ? raw.pageId.trim() : undefined
        if (pageId && !canvasPages(canvas).some((page) => page.id === pageId))
          return fail(frameMetaError({ kind: 'unknown_page', pageId }, canvas))
        const html = completeHtml(raw.html)
        if (!html) return fail(`Invalid create_frame HTML. ${DOCUMENT_HINT}`)
        /* the inline-data guidance before the size refusal, as this tool always answered: the
           check reads nothing of the canvas, and the command makes it again where it writes */
        const inline = inlineDataRefusal(html, '', 'resident')
        if (inline) return fail(inline)
        if (html.length > MAX_REWRITE_CHUNK_CHARS) {
          return fail(
            `create_frame HTML must be compact (at most ${MAX_REWRITE_CHUNK_CHARS} characters). No frame was created. ${LARGE_FRAME_HINT}`,
          )
        }
        const created = await createDocument(canvasId, {
          input: createFrameInput({ ...raw, html, pageId }, runState.placement, canvas),
          html,
          actor,
          surface: 'resident',
          fit: fitAxes.value,
        })
        if (!created.ok) return fail('inline' in created ? created.inline : 'canvas not found')
        const { frame: f, fit, review } = created
        noteFrameChange(runState, f.id)
        return ok(
          [
            `created frame ${f.id} ("${f.name}", ${Math.round(f.width)}x${Math.round(f.height)}) — it is revealing to viewers now`,
            ...fitNotes(fit),
            ...(await review).notes,
          ].join('\n'),
        )
      }
      case 'inspect_frame': {
        const f = readableFrame(input.frame_id)
        if (!f) return fail(FRAME_NOT_READABLE)
        const asked = (input as Record<string, unknown>).selectors
        const selectors = Array.isArray(asked) ? asked.filter((x): x is string => typeof x === 'string') : undefined
        const version = versionRead(f)
        const inspection = await inspectFrame({ ...f }, { selectors })
        return ok(
          JSON.stringify({
            ...inspection,
            version,
            ...actions.frameStatusView(f),
            approval: f.approval ?? null,
          }),
        )
      }
      case 'get_frame_html': {
        const f = readableFrame(input.frame_id)
        if (!f) return fail(FRAME_NOT_READABLE)
        if (htmlMissing(f)) return fail('frame HTML is unavailable; retry after the frame reloads')
        const raw = block.input as { query?: string; offset?: number; limit?: number; inspect_instances?: unknown }
        if (raw.inspect_instances !== undefined) {
          const read = await inspectFrameInstances(f, raw.inspect_instances)
          return read.error ? fail(read.error) : ok(JSON.stringify(read))
        }
        const status = JSON.stringify({ ...actions.frameStatusView(f), approval: f.approval ?? null })
        /* instances read as <doop-use>: a long way down from their full markup */
        const { version, html: source } = await readDesign(f)
        const state = `Status: ${status}\nVersion: ${version}`
        const query = String(raw.query || '').trim()
        const limit = Math.max(1000, Math.min(Number(raw.limit) || 20_000, MAX_HTML_READ_CHARS))
        if (query) {
          const haystack = source.toLowerCase()
          const needle = query.toLowerCase()
          const matches: number[] = []
          let cursor = 0
          while (matches.length < 5) {
            const index = haystack.indexOf(needle, cursor)
            if (index < 0) break
            matches.push(index)
            cursor = index + Math.max(needle.length, 1)
          }
          if (matches.length === 0) {
            /* the search worked and found nothing: the model reads it as an
               error and looks elsewhere, but it is not a failure to report */
            runState.signals?.searchMisses.add(block.id)
            return fail(`query not found in frame HTML: ${query}`)
          }
          const perMatch = Math.max(1000, Math.floor(limit / matches.length))
          const snippets = matches.map((index, match) => {
            const start = Math.max(0, index - Math.floor(perMatch / 2))
            const end = Math.min(source.length, start + perMatch)
            return `--- match ${match + 1} at ${index}, chars ${start}-${end} ---\n${source.slice(start, end)}`
          })
          return ok(
            `Frame HTML: ${source.length} characters; ${matches.length} match(es) for "${query}".\n${state}\n${snippets.join('\n')}`,
          )
        }
        const offset = Math.max(0, Math.min(Number(raw.offset) || 0, source.length))
        const end = Math.min(source.length, offset + limit)
        return ok(
          `Frame HTML: ${source.length} characters. Returning chars ${offset}-${end}.${end < source.length ? ` Continue with offset=${end}, or use query for a targeted snippet.` : ''}\n${state}\n\n${source.slice(offset, end)}`,
        )
      }
      case 'edit_frame_html': {
        const f = store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        if (htmlMissing(f)) return fail('frame HTML is unavailable; retry after the frame reloads')
        const find = input.old_str
        const replace = input.new_str
        if (typeof find !== 'string' || !find) return fail('old_str must be a non-empty exact HTML string')
        if (typeof replace !== 'string') return fail('new_str must be an HTML string')
        /* matched in the form get_frame_html showed, or the stored or composed one if that is
           what was copied, and checked for inline data the frame did not hold, where the
           frame's writes are run (server/canvas/canvasWrites.ts) */
        const edited = await runCanvasWrite(canvasId, {
          type: 'edit-frame-html',
          frameId: input.frame_id,
          find,
          replace,
          actor,
          inline: 'resident',
        })
        if (!edited.ok) {
          if ('missing' in edited) return fail('frame not found on this canvas')
          if ('unbalanced' in edited) return fail(unbalancedProblem(edited.unbalanced, 'old_str', 'new_str'))
          return fail(
            'inline' in edited ? edited.inline : frameEditProblem(edited.problem, 'old_str', 'get_frame_html'),
          )
        }
        noteFrameChange(runState, input.frame_id)
        const notes = componentWriteNotes(store.getFrame(input.frame_id)!)
        return ok(notes.length ? `applied\n${notes.join('\n')}` : 'applied')
      }
      case 'set_frame_html': {
        const f = store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        const fitAxes = readFitAxes((block.input as { fit_to_content?: unknown }).fit_to_content)
        if (!fitAxes.ok) return fail(fitAxes.error)
        const html = completeHtml(input.html)
        if (!html) {
          return fail(
            'set_frame_html did not receive a complete HTML document. If output was truncated, use begin_frame_rewrite, append_frame_rewrite chunks, and commit_frame_rewrite.',
          )
        }
        if (html.length > MAX_REWRITE_CHUNK_CHARS) {
          return fail(
            `set_frame_html is limited to ${MAX_REWRITE_CHUNK_CHARS} characters. Use begin_frame_rewrite, append_frame_rewrite chunks, and commit_frame_rewrite.`,
          )
        }
        /* refused there if it adds inline data the frame's stored HTML does not hold */
        const saved = await rewriteFrame(f, { actor, surface: 'resident', version: input.version }, (ifUpdatedAt) =>
          saveDocument(f, { html, actor, surface: 'resident', fit: fitAxes.value, ifUpdatedAt }),
        )
        if (!saved.ok) return fail('inline' in saved ? saved.inline : 'frame not found on this canvas')
        noteFrameChange(runState, input.frame_id)
        return ok(
          [
            `applied as version ${saved.version} — the new design is revealing to viewers now`,
            ...fitNotes(saved.fit),
            ...(await saved.review).notes,
          ].join('\n'),
        )
      }
      case 'begin_frame_rewrite': {
        const f = store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        runState.rewriteDrafts.set(input.frame_id, '')
        return ok(
          `rewrite draft started for ${input.frame_id}; append chunks of at most ${MAX_REWRITE_CHUNK_CHARS} characters`,
        )
      }
      case 'append_frame_rewrite': {
        const f = store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        if (!runState.rewriteDrafts.has(input.frame_id)) return fail('no rewrite draft; call begin_frame_rewrite first')
        const raw = block.input as { chunk?: unknown }
        if (typeof raw.chunk !== 'string' || raw.chunk.length === 0) return fail('chunk must be a non-empty string')
        if (raw.chunk.length > MAX_REWRITE_CHUNK_CHARS) {
          return fail(`chunk is ${raw.chunk.length} characters; maximum is ${MAX_REWRITE_CHUNK_CHARS}`)
        }
        const draft = (runState.rewriteDrafts.get(input.frame_id) ?? '') + raw.chunk
        /* refused at the chunk, before the draft grows, on the draft as it would stand (a URI
           split across chunks included); the frame being rewritten may carry its own over */
        const inline = inlineDataRefusal(draft, () => storedHtmlOf(f), 'resident')
        if (inline) return fail(inline)
        if (draft.length > MAX_REWRITE_CHARS) {
          return fail(`rewrite draft exceeds the ${MAX_REWRITE_CHARS}-character safety limit`)
        }
        runState.rewriteDrafts.set(input.frame_id, draft)
        return ok(`appended ${raw.chunk.length} characters; draft is now ${draft.length} characters`)
      }
      case 'commit_frame_rewrite': {
        const f = store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        const draft = runState.rewriteDrafts.get(input.frame_id)
        if (draft === undefined) return fail('no rewrite draft; call begin_frame_rewrite first')
        const html = completeHtml(draft)
        if (!html)
          return fail('rewrite draft is not a complete HTML document ending in </html>; append the missing content')
        /* again at the commit, where the write runs: the frame may have changed since the
           chunks were checked */
        const committed = await rewriteFrame(f, { actor, surface: 'resident', version: input.version }, (ifUpdatedAt) =>
          saveDocument(f, { html, actor, surface: 'resident', ifUpdatedAt }),
        )
        /* the draft stays for another try, also when the new design is not stored */
        if (!committed.ok) return fail('inline' in committed ? committed.inline : 'frame not found on this canvas')
        afterCommit(() => runState.rewriteDrafts.delete(input.frame_id))
        noteFrameChange(runState, input.frame_id)
        return ok(
          [
            `committed ${html.length} characters as version ${committed.version} — the new design is revealing to viewers now`,
            ...(await committed.review).notes,
          ].join('\n'),
        )
      }
      case 'upload_font': {
        const raw = block.input as { source_url?: unknown; file_name?: unknown }
        if (typeof raw.source_url !== 'string' || !raw.source_url)
          return fail('source_url must be the public URL of a font file')
        /* the library the font joins is the asker's to change: a run nobody asked for adds none */
        if (!runState.requesterId) return fail('fonts are added for the person who asked; this run has none')
        const buf = await assets.fetchRemote(raw.source_url, MAX_FONT_BYTES)
        const name =
          typeof raw.file_name === 'string' && raw.file_name
            ? raw.file_name
            : decodeURIComponent(new URL(raw.source_url).pathname.split('/').pop() ?? '') || 'font'
        const font = await addCanvasFont(canvasId, { id: runState.requesterId, name: actor.name }, buf, name)
        return ok(JSON.stringify(uploadedFontResult(font)))
      }
      case 'search_images': {
        if (!imageSearch.photoSearchEnabled())
          return fail('photo search is not configured on this server — draw the visual as inline SVG/CSS instead')
        const raw = block.input as { query?: string; orientation?: string; count?: number }
        const query = String(raw.query || '').trim()
        if (!query) return fail('query must be a non-empty string')
        const orientation = ['landscape', 'portrait', 'square'].includes(String(raw.orientation))
          ? (raw.orientation as imageSearch.PhotoOrientation)
          : undefined
        const photos = await imageSearch.searchPhotos(query, { orientation, count: Number(raw.count) || undefined })
        if (photos.length === 0) return ok(`no results for "${query}" — try a broader or more visual query`)
        const thumbs = await Promise.all(photos.map((p) => imageSearch.fetchThumb(p.thumb_url)))
        const blocks: NonNullable<Exclude<Anthropic.ToolResultBlockParam['content'], string>> = [
          { type: 'text', text: `${photos.length} photo(s) for "${query}" — thumbnails below, pick by number:` },
        ]
        photos.forEach((p, i) => {
          const thumb = thumbs[i]
          if (thumb)
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: thumb.mime as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
                data: thumb.data,
              },
            })
          blocks.push({
            type: 'text',
            text: `#${i + 1}${p.alt ? ` — ${p.alt}` : ''} (${p.width}×${p.height}, avg ${p.avg_color}, by ${p.photographer})\nimage_url: ${p.image_url}`,
          })
        })
        return ok(blocks)
      }
      case 'generate_image': {
        const raw = block.input as { prompt?: string; aspect?: string; quality?: string }
        const prompt = String(raw.prompt || '').trim()
        if (!prompt) return fail('prompt must be a non-empty string')
        if (runState.imagesGenerated >= MAX_IMAGES_PER_RUN) {
          return fail(
            `this task has already generated ${MAX_IMAGES_PER_RUN} images — use one of them, or finish and let your human ask for more`,
          )
        }
        const aspect = (imageGen.IMAGE_ASPECTS as readonly string[]).includes(String(raw.aspect))
          ? (raw.aspect as imageGen.ImageAspect)
          : undefined
        const quality = (imageGen.IMAGE_QUALITIES as readonly string[]).includes(String(raw.quality))
          ? (raw.quality as imageGen.ImageQuality)
          : undefined
        const image = await imageGen.generateImage(runState.payerId, { prompt, aspect, quality })
        keep()
        const asset = await assets.createAsset(image.buf, {
          canvasId,
          ...(runState.payerId ? { ownerId: runState.payerId } : {}),
          uploadedBy: actor.name,
        })
        /* counted once an image actually exists: a refusal or a transient
           failure spent nothing and must not lock the tool for the run */
        runState.imagesGenerated++
        const url = `${env.BETTER_AUTH_URL}/a/${asset.id}.${asset.ext}`
        return ok([
          { type: 'image', source: { type: 'base64', media_type: image.preview.mime, data: image.preview.data } },
          {
            type: 'text',
            text: `Generated ${image.width}×${image.height} (${asset.mime}, billed to ${image.billedTo}) — preview above, judge it before embedding.\nurl: ${url}\nusage: <img src="${url}" alt="" style="object-fit: cover">`,
          },
        ])
      }
      case 'list_backgrounds': {
        if (!backgrounds.backgroundsEnabled())
          return fail(
            'the background library is empty on this server — draw the background as layered CSS gradients instead',
          )
        const raw = block.input as { query?: string; tone?: string; style?: string; slot?: string; count?: number }
        const query = String(raw.query || '').trim() || undefined
        const pick = <T extends string>(list: readonly T[], v: unknown): T | undefined =>
          list.includes(v as T) ? (v as T) : undefined
        const listing = backgrounds.browseBackgrounds(
          {
            query,
            tone: pick(backgrounds.BACKGROUND_TONES, raw.tone),
            style: pick(backgrounds.BACKGROUND_STYLES, raw.style),
            slot: pick(backgrounds.BACKGROUND_SLOTS, raw.slot),
            count: Number(raw.count) || undefined,
          },
          env.BETTER_AUTH_URL,
        )
        const { results } = listing
        if (results.length === 0)
          return ok('no backgrounds match the tone/style/slot filters you set — drop one and call again')
        const thumbs = await Promise.all(results.map((r) => backgrounds.fetchThumb(r.id)))
        const blocks: NonNullable<Exclude<Anthropic.ToolResultBlockParam['content'], string>> = [
          { type: 'text', text: backgrounds.listHeadline(listing, query) },
        ]
        results.forEach((r, i) => {
          const thumb = thumbs[i]
          if (thumb)
            blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/webp', data: thumb.data } })
          blocks.push({ type: 'text', text: backgrounds.describeBackground(r, i) })
        })
        blocks.push({ type: 'text', text: backgrounds.BACKGROUND_USAGE_NOTE })
        return ok(blocks)
      }
      case 'search_icons': {
        const raw = block.input as { query?: string; limit?: number }
        const query = String(raw.query || '').trim()
        if (!query) return fail('query must be a non-empty string')
        const icons = await imageSearch.searchIcons(query, { limit: Number(raw.limit) || undefined })
        if (icons.length === 0) return ok(`no results for "${query}" — try a synonym or broader concept`)
        return ok(
          `${icons.length} icon(s):\n${icons.map((icon) => `${icon.id} → ${icon.svg_url}`).join('\n')}\n\n${imageSearch.ICON_USAGE_NOTE}`,
        )
      }
      case 'search_logos': {
        const raw = block.input as { query?: string; count?: number }
        const query = String(raw.query || '').trim()
        if (!query) return fail('query must be a non-empty string')
        const { brands, vector } = await imageSearch.lookupLogos(query, Number(raw.count) || undefined)
        if (brands.length === 0 && vector.length === 0) {
          return ok(
            `no logo found for "${query}" — retry with the company's exact domain (e.g. "acme.io"); if that also fails, search a different real brand instead of drawing a placeholder or guessing a logo URL`,
          )
        }
        type Blocks = NonNullable<Exclude<Anthropic.ToolResultBlockParam['content'], string>>
        const blocks: Blocks = [{ type: 'text', text: `Logo results for "${query}":` }]
        const brandBlocks: Blocks = []
        if (brands.length > 0) {
          const thumbs = await Promise.all(
            brands.map(async (b) => b.thumb ?? (await imageSearch.fetchThumb(b.thumb_url))),
          )
          brands.forEach((b, i) => {
            const thumb = thumbs[i]
            if (thumb)
              brandBlocks.push({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: thumb.mime as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
                  data: thumb.data,
                },
              })
            brandBlocks.push({
              type: 'text',
              text: `#${i + 1} — ${b.name} (${b.domain})${b.source === 'favicon' ? ' · favicon' : ''}\nlogo_url: ${b.logo_url}`,
            })
          })
        }
        const vectorBlocks: Blocks =
          vector.length > 0
            ? [
                {
                  type: 'text',
                  text: `Open-source vector marks:\n${vector.map((v) => `${v.id} → ${v.svg_url}`).join('\n')}`,
                },
              ]
            : []
        if (imageSearch.vectorFirst(brands, vector)) blocks.push(...vectorBlocks, ...brandBlocks)
        else blocks.push(...brandBlocks, ...vectorBlocks)
        blocks.push({ type: 'text', text: imageSearch.LOGO_USAGE_NOTE })
        return ok(blocks)
      }
      case 'view_website': {
        const raw = block.input as { url?: string }
        const url = String(raw.url || '').trim()
        if (!url) return fail('url must be a non-empty string')
        const site = await viewWebsite(url)
        const blocks: NonNullable<Exclude<Anthropic.ToolResultBlockParam['content'], string>> = [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/jpeg', data: site.screenshot.toString('base64') },
          },
          {
            type: 'text',
            text:
              `${site.title || site.finalUrl} — ${site.finalUrl}` +
              (site.description ? `\nMeta description: ${site.description}` : '') +
              (site.shotCropped
                ? `\nNote: the page is ${site.pageHeight}px tall — the screenshot shows only the top portion.`
                : '') +
              `\n\nVisible page text${site.textTruncated ? ' (truncated)' : ''}:\n${site.text}` +
              '\n\nRead-only view — nothing was added to the canvas.',
          },
        ]
        return ok(blocks)
      }
      case 'import_webpage': {
        const raw = block.input as { url?: string; as_reference?: boolean }
        const requestedUrl = String(raw.url || '').trim()
        if (!requestedUrl) return fail('url must be a non-empty string')
        if (typeof raw.as_reference !== 'boolean') {
          return fail(
            'as_reference must be true for source material or false when the import itself is the deliverable',
          )
        }

        const existing = raw.as_reference
          ? findImportedWebpageFrame(store.getCanvas(canvasId)?.frames ?? [], requestedUrl)
          : undefined
        if (existing) {
          runState.sourceFrames.add(existing.id)
          runState.verificationFrames.add(existing.id)
          unverifyFrame(runState, existing.id)
          return ok(
            `Reusing the existing editable source snapshot ${existing.id} ("${existing.name}") for ${requestedUrl}; no duplicate frame was added. Call screenshot_frame with frame_id=${existing.id}. Leave this source frame unchanged and deliver the new design separately.`,
          )
        }

        const { frame: f } = await createImportedWebpageFrame({ canvasId, url: requestedUrl, actor })
        if (!f) return fail('canvas not found')
        runState.mutatedFrames.add(f.id)
        if (raw.as_reference) runState.sourceFrames.add(f.id)
        else {
          runState.sourceFrames.delete(f.id)
          /* the import is the deliverable: one of the run's own writes */
          runState.frameWrites += 1
        }
        unverifyFrame(runState, f.id)
        return ok(
          `Imported ${requestedUrl} as editable frame ${f.id} ("${f.name}", ${Math.round(f.width)}x${Math.round(f.height)}, ${f.html.length} HTML characters). Call screenshot_frame with frame_id=${f.id}.${
            raw.as_reference
              ? ' Leave this source frame unchanged and deliver the new design separately.'
              : ' This imported frame is the requested deliverable and may be edited directly.'
          }`,
        )
      }
      case 'search_inspiration': {
        const raw = block.input as { query?: string; count?: number }
        const query = String(raw.query || '').trim()
        if (!query) return fail('query must be a non-empty string')
        if (!inspirationSearchEnabled()) return ok(INSPIRATION_UNAVAILABLE_NOTE)
        const results = await searchInspiration(query, Number(raw.count) || 4)
        if (results.length === 0) return ok(`no inspiration for "${query}" — ${INSPIRATION_NO_MATCH_NOTE}`)
        const thumbs = await Promise.all(results.map((r) => imageSearch.fetchThumb(r.thumb_url)))
        const blocks: NonNullable<Exclude<Anthropic.ToolResultBlockParam['content'], string>> = [
          {
            type: 'text',
            text: `${results.length} exemplar(s) for "${query}" — study each thumbnail with its style facts:`,
          },
        ]
        results.forEach((r, i) => {
          const thumb = thumbs[i]
          if (thumb)
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: thumb.mime as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
                data: thumb.data,
              },
            })
          blocks.push({ type: 'text', text: describeInspiration(r, i) })
        })
        blocks.push({ type: 'text', text: INSPIRATION_USAGE_NOTE })
        return ok(blocks)
      }
      case 'reply_to_comment': {
        const awaiting = (block.input as { awaiting_answer?: unknown }).awaiting_answer === true
        const commentId = String(input.comment_id ?? '')
        /* a run about a card may answer a thread whose comments are not in memory yet: read here */
        const thread = await actions.comment(commentId)
        const canvas = store.getCanvas(canvasId)
        const people = canvas && thread ? await commentPeople(canvas, threadAuthorIds(thread)) : []
        const posted = await replyInThread(
          canvasId,
          commentId,
          String(input.text ?? ''),
          actor,
          runState,
          awaiting,
          people,
        )
        if (!posted.ok) return fail(posted.error)
        return ok(
          awaiting
            ? `replied (${posted.reply.id}); the thread is handed back to the person when you finish — stop here`
            : `replied in the thread (${posted.reply.id})`,
        )
      }
      case 'set_frame_approval': {
        const status = input.status
        if (!status) return fail('name the status to move the frame to')
        if (runState.automated) return fail('an automation run never changes a frame status — statuses are for people')
        const frame = store.getFrame(input.frame_id)
        if (!frame || frame.canvasId !== canvasId) return fail('no such frame on this canvas')
        const requester = runState.requesterId
        if (!requester || !(await canEditCanvas(requester, canvasId)))
          return fail('approval is set for the person who asked, and nobody who can edit this canvas asked')
        const approving = store.getCanvas(canvasId)
        if (!approving || !(await canApproveCanvas(requester, approving)))
          return fail(
            'only approvers may approve frames in this folder, and the person who asked is not one: ask an approver to sign it off',
          )
        const name = await getUserName(requester)
        if (!name) return fail('the person who asked could not be found')
        const result = await runCanvasWrite(canvasId, {
          type: 'agent-approval',
          frameId: input.frame_id,
          status,
          user: { id: requester, name },
          actor,
        })
        if (!result.ok) return fail(result.error)
        /* "mark this ready for dev" is the whole job: a design edit after it would undo the sign-off */
        runState.arrangeWrites += 1
        return ok(`moved to ${result.status.name} for ${name}`)
      }
      case 'mark_correction': {
        if (!runState.signals) return fail('Correction reporting is disabled')
        const n = (block.input as { feedback?: unknown } | null)?.feedback
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > runState.signals.feedbackCount)
          return fail('feedback must be the number of a feedback in the kickoff list')
        runState.signals.corrections.add(n)
        return ok('noted — carry on with the task')
      }
      case 'report_issue':
      case 'share_feedback': {
        const issue = block.name === 'report_issue'
        const categories: readonly string[] = issue ? AGENT_ISSUE_CATEGORIES : AGENT_IDEA_CATEGORIES
        const picked = String(input.category ?? '')
        const category = categories.includes(picked) ? (picked as AgentFeedbackCategory) : 'other'
        const saved = await recordAgentFeedback({
          kind: issue ? 'issue' : 'feedback',
          source: 'resident',
          category,
          message: String(input.message ?? ''),
          tool: typeof input.tool === 'string' ? input.tool : undefined,
          agentName: actor.name,
          canvasId,
          userId: runState.payerId ?? store.getCanvas(canvasId)?.ownerId,
        })
        return saved.ok ? ok('sent to the Doop team — carry on with the task') : fail(saved.error)
      }
      case 'list_posthog_pages':
      case 'get_page_insights': {
        const raw = block.input as { url?: unknown; days?: unknown; limit?: unknown }
        const days = typeof raw.days === 'number' ? raw.days : undefined
        const result = await withPostHog<unknown>(runState.requesterId, (connection) =>
          block.name === 'get_page_insights'
            ? pageInsights(connection, { url: String(raw.url ?? ''), days })
            : topPages(connection, { days, limit: typeof raw.limit === 'number' ? raw.limit : undefined }),
        )
        return result.ok ? ok(JSON.stringify(result.data)) : fail(result.error)
      }
      case 'update_frame': {
        const raw = block.input as Record<string, unknown>
        const canvas = store.getCanvas(canvasId)
        const f = store.getFrame(input.frame_id)
        if (!canvas || !f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        const fitAxes = readFitAxes(raw.fit_to_content)
        if (!fitAxes.ok) return fail(fitAxes.error)
        /* the store updates the frame object in place, so what it was is read first */
        const arrangement = (frame: typeof f) =>
          [
            frame.name,
            framePageId(canvas, frame),
            frame.x,
            frame.y,
            frame.width,
            frame.height,
            !!frame.locked,
            frame.rotation ?? 0,
          ].join('\u0000')
        const before = { width: f.width, height: f.height, arrangement: arrangement(f) }
        const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
        const updated = await updateFrameMetaWithFit(
          canvas,
          f.id,
          {
            name: text(raw.name),
            pageId: text(raw.pageId),
            x: num(raw.x),
            y: num(raw.y),
            width: num(raw.width),
            height: num(raw.height),
            locked: typeof raw.locked === 'boolean' ? raw.locked : undefined,
            rotation: num(raw.rotation),
          },
          fitAxes.value,
          actor,
        )
        if (!updated.ok) return fail(updated.error)
        const { frame, note } = updated.value
        /* a new size changes what renders, so it is a design change to verify */
        if (frame.width !== before.width || frame.height !== before.height) {
          noteFrameChange(runState, frame.id)
        }
        /* a save that changed nothing has not delivered anything */
        if (arrangement(frame) !== before.arrangement) runState.arrangeWrites += 1
        return ok(
          `frame ${frame.id} is now "${frame.name}" on page ${framePageId(canvas, frame)} at (${Math.round(frame.x)}, ${Math.round(frame.y)}), ${Math.round(frame.width)}x${Math.round(frame.height)}${frame.rotation ? `, turned ${frame.rotation}°` : ''}${frame.locked ? ', locked' : ''}${note ? `\n${note}` : ''}`,
        )
      }
      case 'list_frame_versions': {
        const f = store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        return ok(
          JSON.stringify({
            frame: { id: f.id, name: f.name, width: Math.round(f.width), height: Math.round(f.height) },
            versions: await listedFrameVersions(f.id),
          }),
        )
      }
      case 'restore_frame_version': {
        const f = store.getFrame(input.frame_id)
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        /* checked against the shape, so given */
        const versionId = input.version_id ?? ''
        /* on an actor canvas the actor writes it, the version read from Postgres (server/canvas/canvasWrites.ts) */
        const restored = await runCanvasWrite(canvasId, { type: 'restore-version', frameId: f.id, versionId, actor })
        if (restored === null) return fail(`no version ${versionId} on frame ${f.id} — call list_frame_versions`)
        if (!restored) return fail('frame not found on this canvas')
        noteFrameChange(runState, f.id)
        captureFeature(runState.requesterId, 'frame_version_restored', 'resident', { canvas_id: canvasId })
        const { frame } = restored
        return ok(
          `restored frame ${frame.id} ("${frame.name}", ${Math.round(frame.width)}x${Math.round(frame.height)}) to version ${versionId}. The design it replaced is filed as a version, so this restore can be undone too.`,
        )
      }
      case 'export_layer': {
        const raw = block.input as {
          frame_id?: unknown
          element_id?: unknown
          selector?: unknown
          format?: unknown
          quality?: unknown
          scale?: unknown
        }
        const f = typeof raw.frame_id === 'string' ? store.getFrame(raw.frame_id) : undefined
        if (!f || f.canvasId !== canvasId) return fail('frame not found on this canvas')
        const elementId = typeof raw.element_id === 'string' ? raw.element_id : undefined
        const selector = typeof raw.selector === 'string' ? raw.selector : undefined
        if (!elementId === !selector) return fail('pass exactly one of element_id or selector')
        const result = await layerExport(f, elementId ? { elementId } : { selector: selector! }, {
          format: raw.format === 'jpg' ? 'jpg' : 'png',
          quality: typeof raw.quality === 'number' ? Math.min(100, Math.max(1, raw.quality)) : undefined,
          scale: typeof raw.scale === 'number' ? raw.scale : undefined,
        })
        if (!result.ok) return fail(result.error)
        const { ok: _ok, ...urls } = result
        return ok(JSON.stringify(urls))
      }
      case 'screenshot_frame': {
        const f = readableFrame(input.frame_id)
        if (!f) return fail(FRAME_NOT_READABLE)
        const { finish_animations: finishAnimations, delay_ms: delayMs } = block.input as z.infer<
          typeof frameScreenshotParameters
        >
        /* a text-only model cannot see the render — skip the (paid, slow)
           screenshot entirely and point it at the textual surfaces, while
           keeping the verified-frames bookkeeping coherent */
        const blocks = runState.vision
          ? await frameImageBlocks(f, { finishAnimations, delayMs })
          : `Screenshot skipped: the selected model cannot view images. Frame "${f.name}" is ${f.width}×${f.height}px. Verify your work with get_frame_html and inspect_frame instead.`
        noteFrameScreenshot(runState, f.id, (componentId) => frameShows(canvasId, f.id, componentId))
        return ok(blocks)
      }
      case 'screenshot_component': {
        const def = findComponent(canvasId, String(input.component ?? ''))
        if (!def) return fail(`no component "${String(input.component)}" on this canvas`)
        const props = previewProps.safeParse(input.props)
        if (!props.success) return fail(props.error.message)
        try {
          const combos = previewCombinations(def, props.data)
          if (!runState.vision) return ok('Preview skipped: the selected model cannot view images.')
          const blocks = await previewImageBlocks(canvasId, def, combos)
          noteComponentScreenshot(runState, def.id)
          return ok(blocks)
        } catch (e) {
          if (e instanceof PreviewQueryError) return fail(e.message)
          throw e
        }
      }
      default: {
        const shared = sharedToolHandler(block.name)
        if (shared) {
          /* a shared read may be of another canvas (READS_ELSEWHERE); a write never is */
          const canvas = store.getCanvas(elsewhere ?? canvasId)
          if (!canvas) return fail('canvas not found')
          const outcome = await shared.run(block.input as Record<string, unknown>, {
            canvas,
            actor,
            userId: runState.requesterId,
            surface: 'resident',
            reference: !!elsewhere,
          })
          if (!outcome.ok) return fail(outcome.error)
          if (outcome.arranged) runState.arrangeWrites += 1
          runState.tokenWrites += outcome.tokenWrites ?? 0
          return ok(typeof outcome.data === 'string' ? outcome.data : JSON.stringify(outcome.data))
        }
        if (!COMPONENT_TOOL_NAMES.includes(block.name)) return fail(`unknown tool ${block.name}`)
        const canvas = store.getCanvas(canvasId)
        if (!canvas) return fail('canvas not found')
        const reader = readerOf(runState)
        /* the other canvases a tool reaches are asked of the database as it reaches each */
        const outcome = await runComponentTool(block.name, block.input as Record<string, unknown>, {
          canvas,
          actor,
          /* libraries are read as the person who asked: their canvases, and no one else's */
          canRead: async (id) => id === canvasId || (!!reader && (await canReadCanvas(reader, id))),
          /* other canvases are changed only where the person who asked may edit: a run nobody
             asked for (an automation, billed to its payer) changes none of them */
          canEdit: async (id) =>
            id === canvasId || (!!runState.requesterId && (await canEditCanvas(runState.requesterId, id))),
          readableCanvases: async () => (reader ? await canvasesFor(reader) : [canvas]),
          /* publishing is the requester's to do; a run nobody asked for publishes only where everyone may */
          userId: runState.requesterId,
          surface: 'resident',
        })
        if (!outcome.ok) return fail(outcome.error)
        const { data, note, frames, changed, propertyRequestId } = outcome.result
        /* a component-level call says what it changed and which frames show it: one look at
           any of them checks it. Otherwise its frames are ones it wrote (an instance placed or
           changed), each to be looked at. */
        if (changed?.length) runState.componentWrites += 1
        for (const change of changed ?? []) noteComponentChange(runState, change)
        const libraryEvent = libraryFeatureEvent(block.name, block.input as Record<string, unknown>, data)
        if (libraryEvent) captureFeature(runState.requesterId, libraryEvent, 'resident', { canvas_id: canvasId })
        const notes = (frames ?? []).flatMap((frame) => {
          if (propertyRequestId && runState.propertyWrites.has(propertyRequestId)) return []
          if (!changed) noteFrameChange(runState, frame.id)
          if (propertyRequestId) runState.propertyWrites.add(propertyRequestId)
          return componentWriteNotes(frame)
        })
        return ok([JSON.stringify(data), ...(note ? [note] : []), ...notes].join('\n'))
      }
    }
  } catch (e) {
    before.undo()
    const blocked = websiteAccessErrorMessage(e, 'resident')
    if (blocked) {
      /* the newest failure goes last */
      runState.blockedWebsites.delete(websiteOf(block))
      runState.blockedWebsites.set(websiteOf(block), { reason: blocked, workThen: workKey(runState) })
    }
    return fail(blocked ?? (e instanceof Error ? e.message : 'tool failed'))
  }
}
