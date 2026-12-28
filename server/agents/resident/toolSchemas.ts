import { signalsEnabled } from '../glassray.ts'
import { inspectInstances } from '../../canvas/components/instanceInspection.ts'
import { MAX_DECISION_CHARS } from '../../../shared/designDecisions.ts'
import type Anthropic from '@anthropic-ai/sdk'
import { FIT_ON } from '../frameFit.ts'
import { CHUNK_HINT, DOCUMENT_HINT, LARGE_FRAME_HINT } from './frameHtml.ts'
import * as imageGen from '../imageGen.ts'
import { frameListParameters } from '../residentFrames.ts'
import { COMPOSE_CHECK } from '../guide.ts'
import {
  frameScreenshotParameters,
  replacedVersion,
  TOOL_SHAPES,
  type SharedToolName,
  type ToolShape,
} from '../agentToolShapes.ts'
import { z } from 'zod'
import { plainWording } from '../../http/zodWording.ts'
import { COMPONENT_TOOLS } from '../componentTools.ts'
import { previewDescription, previewProps } from '../../render/componentPreview.ts'
import { LIST_PAGES_DESCRIPTION, PAGE_INSIGHTS_DESCRIPTION } from '../../integrations/posthog/extension.ts'

interface ResidentSchemaOptions<Key extends string> {
  /** the Doop Agent's own wording, for a parameter its run gives another meaning (a page from its page list) */
  describe?: Partial<Record<Key, string>>
  /** parameters optional over MCP that a run must pass */
  required?: Key[]
  /** parameters only an MCP agent can use (a file on its own machine) */
  omit?: Key[]
  /** parameters only a run has */
  extend?: ToolShape
}

/**
 * A tool's parameters as the Doop Agent takes them: the one zod shape MCP registers (agentToolShapes.ts,
 * componentTools.ts), with the run's own options. Its model is shown them (`jsonSchemaOf`) and its calls are
 * checked against them (`checkedInput`), so the two surfaces cannot drift apart.
 */
function residentParameters<Shape extends ToolShape>(
  shape: Shape,
  options: ResidentSchemaOptions<keyof Shape & string> = {},
): z.ZodObject {
  const { describe = {}, required = [], omit = [], extend = {} } = options
  const wording: Partial<Record<string, string>> = describe
  const fields: ToolShape = {}
  for (const [key, field] of Object.entries<z.ZodType>(shape)) {
    if ((omit as string[]).includes(key)) continue
    const inner = field instanceof z.ZodOptional ? field.unwrap() : undefined
    const kept = (required as string[]).includes(key) && inner instanceof z.ZodType ? inner : field
    const description = wording[key] ?? field.description
    fields[key] = description ? kept.describe(description) : kept
  }
  return z.object({ ...fields, ...extend })
}

/** Parameters as the model reads them: JSON Schema, converted with the options the MCP SDK converts with
 *  (`toJsonSchemaCompat` there: zod's own converter, draft 7, the input side of a transform). */
function jsonSchemaOf(parameters: z.ZodObject): Anthropic.Tool['input_schema'] {
  return z.toJSONSchema(parameters, { target: 'draft-7', io: 'input' }) as Anthropic.Tool['input_schema']
}

/** canvas_id on the reads that may look past the run's canvas (READS_ELSEWHERE): MCP names a canvas on every call,
 *  a run names one only to read another. */
const OTHER_CANVAS = z
  .string()
  .optional()
  .describe(
    'Another canvas to read instead of this one, by id: one the person you work for can view, such as a canvas they point you at as the style to follow. Leave it out for this canvas.',
  )

/** Each shared tool's parameters, with the Doop Agent's own wording where its run reads one differently. A shared
 *  tool left out, or a name that is not one, fails the type check. */
const SHARED_PARAMETERS = {
  set_status: residentParameters(TOOL_SHAPES.set_status),
  get_canvas: residentParameters(TOOL_SHAPES.get_canvas, { extend: { canvas_id: OTHER_CANVAS } }),
  create_frame: residentParameters(TOOL_SHAPES.create_frame, {
    required: ['width', 'height'],
    describe: {
      pageId:
        'The page to create it on, from the page list (create_canvas_page returns a new one). Optional: left out, the frame lands on the page the request is about, else the first page.',
      html: DOCUMENT_HINT,
      width: 'px, e.g. 1200',
      height: 'px, e.g. 630',
      x: 'Canvas position in px. Optional: left out, the frame lands beside the pin of a canvas comment on that page, else to the right of the existing frames.',
      y: 'Canvas position in px. Optional, see x.',
      /* a run streams a rewrite with begin/append/commit_frame_rewrite, not append_frame_html */
      fit_to_content: FIT_ON.create,
    },
  }),
  inspect_frame: residentParameters(TOOL_SHAPES.inspect_frame),
  edit_frame_html: residentParameters(TOOL_SHAPES.edit_frame_html),
  set_frame_html: residentParameters(TOOL_SHAPES.set_frame_html, {
    describe: { html: DOCUMENT_HINT },
  }),
  upload_font: residentParameters(TOOL_SHAPES.upload_font, {
    omit: ['local_file', 'data'],
    required: ['source_url'],
  }),
  search_images: residentParameters(TOOL_SHAPES.search_images),
  generate_image: residentParameters(TOOL_SHAPES.generate_image),
  list_backgrounds: residentParameters(TOOL_SHAPES.list_backgrounds),
  search_icons: residentParameters(TOOL_SHAPES.search_icons),
  search_logos: residentParameters(TOOL_SHAPES.search_logos),
  view_website: residentParameters(TOOL_SHAPES.view_website),
  import_webpage: residentParameters(TOOL_SHAPES.import_webpage, {
    extend: {
      as_reference: z
        .boolean()
        .describe(
          'True for source material that must remain unchanged; false when the imported snapshot itself is the deliverable',
        ),
    },
  }),
  search_inspiration: residentParameters(TOOL_SHAPES.search_inspiration),
  save_decision: residentParameters(TOOL_SHAPES.save_decision, {
    describe: {
      decision: `The decision and its reason, at most ${MAX_DECISION_CHARS} characters; split longer feedback into separate calls by topic. E.g. "Followed oatside-soft-shelf: its candlelit warmth suits an evening grocery brand better than the bright, clinical set"`,
    },
  }),
  reply_to_comment: residentParameters(TOOL_SHAPES.reply_to_comment, {
    describe: {
      comment_id: 'The comment id given in the request (any comment in the thread works)',
      text: 'The reply, written to the person who asked',
    },
    extend: {
      awaiting_answer: z
        .boolean()
        .optional()
        .describe(
          'true when you are asking something you need answered before you can do the work: the request is handed back to the person, the thread stays open for their reply, and you should finish without changing a frame.',
        ),
    },
  }),
  set_frame_approval: residentParameters(TOOL_SHAPES.set_frame_approval),
  resolve_comment: residentParameters(TOOL_SHAPES.resolve_comment, {
    describe: { comment_id: 'The comment id given in the request' },
  }),
  report_issue: residentParameters(TOOL_SHAPES.report_issue),
  share_feedback: residentParameters(TOOL_SHAPES.share_feedback),
  list_guidelines: residentParameters(TOOL_SHAPES.list_guidelines),
  get_guidelines: residentParameters(TOOL_SHAPES.get_guidelines),
  set_guidelines: residentParameters(TOOL_SHAPES.set_guidelines),
  get_tokens: residentParameters(TOOL_SHAPES.get_tokens, { extend: { canvas_id: OTHER_CANVAS } }),
  create_tokens: residentParameters(TOOL_SHAPES.create_tokens),
  set_tokens: residentParameters(TOOL_SHAPES.set_tokens),
  set_token_themes: residentParameters(TOOL_SHAPES.set_token_themes),
  update_frame: residentParameters(TOOL_SHAPES.update_frame),
  update_canvas: residentParameters(TOOL_SHAPES.update_canvas),
  create_canvas_page: residentParameters(TOOL_SHAPES.create_canvas_page),
  set_canvas_pages: residentParameters(TOOL_SHAPES.set_canvas_pages, {
    describe: { expectedPages: 'The ordered pages as you last saw them' },
  }),
  get_prototype: residentParameters(TOOL_SHAPES.get_prototype),
  set_prototype_start: residentParameters(TOOL_SHAPES.set_prototype_start, {
    describe: { pageId: "The page; defaults to the start frame's page (the first page when clearing)" },
  }),
  set_canvas_thumbnail: residentParameters(TOOL_SHAPES.set_canvas_thumbnail),
  list_posthog_pages: residentParameters(TOOL_SHAPES.list_posthog_pages),
  get_page_insights: residentParameters(TOOL_SHAPES.get_page_insights),
  export_layer: residentParameters(TOOL_SHAPES.export_layer),
  list_frame_versions: residentParameters(TOOL_SHAPES.list_frame_versions),
  restore_frame_version: residentParameters(TOOL_SHAPES.restore_frame_version),
} satisfies Record<SharedToolName, z.ZodObject>

/* screenshot_component is the Doop Agent's preview of get_component_preview, which has no shared shape */
const SCREENSHOT_COMPONENT_PARAMETERS = residentParameters({ component: z.string(), props: previewProps })
const NO_CHANGE_PARAMETERS = z.object({
  reason: z.enum(['question', 'review', 'discussion', 'stop', 'no_edits']),
  answer: z.string().trim().min(1).max(4000).describe('Your full reply to the person. Doop shows this in chat.'),
})

export const frameImageParameters = z.object({
  frame_id: z.string(),
  offset: z.number().int().nonnegative().optional(),
})

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'list_frames',
    description:
      'Find frames on this canvas by name or page. Returns numbered IDs, names and page IDs in canvas order. Pass next_offset as offset for the next page of matches.',
    input_schema: jsonSchemaOf(frameListParameters),
  },
  {
    name: 'get_frame_images',
    description:
      'Read image URLs and descriptions for one frame, up to 20 at a time. A pasted image is a reference; screenshot it before designing from it.',
    input_schema: jsonSchemaOf(frameImageParameters),
  },
  {
    name: 'set_status',
    description:
      'Broadcast a one-line "what I am doing right now" to everyone watching the canvas. Call it when you start and whenever your focus shifts.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_status),
  },
  {
    name: 'get_canvas',
    description:
      'Get a canvas: its name, its pages and its frames with page, position, size and approval (not the HTML), and what it designs with: tokens, components, fonts and style guide summaries. Use list_frames for lightweight frame discovery, view="pages" for page IDs and counts or view="layout" for frame positions and sizes. Use this full overview for canvas-wide context, or pass canvas_id to read another canvas the person you work for can view, such as one they point you at as the style to follow. Another canvas is read-only: look at its frames with screenshot_frame and inspect_frame, and read its tokens with get_tokens given its canvas_id. Its tokens and components belong to it, so match its look with this canvas\'s own rather than naming them in a frame here.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.get_canvas),
  },
  {
    name: 'create_frame',
    description:
      `Add a new frame for a new design only. Viewers see it immediately. ${DOCUMENT_HINT} ${LARGE_FRAME_HINT} ` +
      COMPOSE_CHECK,
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.create_frame),
  },
  {
    name: 'inspect_frame',
    description:
      "Inspect the rendered page without relying on class names. Returns a compact semantic element outline, visible text, geometry, computed colors, typography, radii, shadows, and CSS variables, plus `problems`: content past the frame's edge, text cut off by its box, and text or controls overlapping (candidates to check against the screenshot; a deliberate overlap is fine). Pass selectors to report on those elements instead of the automatic outline. Use this before working with large frames, for cross-frame visual references and to pin down layout faults. It also inspects a frame on another canvas the person you work for can view (get_canvas with its canvas_id lists them).",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.inspect_frame),
  },
  {
    name: 'get_frame_html',
    description:
      "Read a bounded portion of a frame's source HTML before a targeted edit. Use query to retrieve small snippets around matching text, or offset/limit to page through source. For full visual redesigns, prefer inspect_frame plus screenshots and replace the target with compact standalone HTML. It also reads a frame on another canvas the person you work for can view.",
    input_schema: {
      type: 'object',
      properties: {
        frame_id: { type: 'string' },
        inspect_instances: z.toJSONSchema(inspectInstances, { target: 'draft-7', io: 'input' }),
        query: {
          type: 'string',
          description: 'Optional literal text to find in the HTML; returns bounded context around up to five matches',
        },
        offset: { type: 'number', description: 'Character offset for a bounded source read; defaults to 0' },
        limit: { type: 'number', description: 'Characters to return; defaults to 20000 and is capped at 30000' },
      },
      required: ['frame_id'],
    },
  },
  {
    name: 'edit_frame_html',
    description:
      "Exact find/replace in a frame's HTML — the change morphs into the live render. Use for small, targeted changes. old_str must occur exactly once. new_str must open and close as many <doop-use> and <template> tags as old_str does: an edit that leaves one unclosed is refused, so include the closing tags in the same edit or replace the whole instance.",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.edit_frame_html),
  },
  {
    name: 'set_frame_html',
    description:
      `Replace an existing frame in one call. ${DOCUMENT_HINT} For larger documents, use the staged rewrite tools on the existing frame ID. ` +
      COMPOSE_CHECK,
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_frame_html),
  },
  {
    name: 'begin_frame_rewrite',
    description:
      'Start an atomic full-frame rewrite. This creates an empty server-side draft and does not change the live frame. Follow with one or more append_frame_rewrite calls, then commit_frame_rewrite. ' +
      COMPOSE_CHECK,
    input_schema: {
      type: 'object',
      properties: { frame_id: { type: 'string' } },
      required: ['frame_id'],
    },
  },
  {
    name: 'append_frame_rewrite',
    description: `Append one chunk of ${CHUNK_HINT} to a rewrite draft. The live frame is unchanged until commit_frame_rewrite succeeds.`,
    input_schema: {
      type: 'object',
      properties: {
        frame_id: { type: 'string' },
        chunk: { type: 'string', description: `The next exact HTML chunk, ${CHUNK_HINT}` },
      },
      required: ['frame_id', 'chunk'],
    },
  },
  {
    name: 'commit_frame_rewrite',
    description:
      'Validate and atomically apply the accumulated rewrite draft to the live frame. Fails without changing the frame if the draft is empty or not a complete HTML document. If it is refused because someone changed the frame, the draft is kept: commit it again with the version the refusal gives, then put their change back with edit_frame_html.',
    input_schema: jsonSchemaOf(z.object({ frame_id: z.string(), version: replacedVersion })),
  },
  {
    name: 'upload_font',
    description:
      'Add a font file (ttf/otf/woff/woff2, one face per file, max 10 MB) to the font library this canvas designs with, from a public URL of the file itself (not a CSS file). Then name the family in CSS (font-family: "Family", sans-serif) and Doop writes the @font-face. This is how a font that is not in the canvas library or the hosted fonts gets into a design: never inline a font file as a base64 data: URI. Upload each weight and style you use as its own file.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.upload_font),
  },
  {
    name: 'search_images',
    description:
      'Search free stock photography and get candidate photos WITH visual thumbnails — look at them and pick the one that fits the frame. Use concrete, scene-level queries ("team collaborating loft office", not "business"). Embed the chosen image_url directly in frame HTML with object-fit: cover and a real alt text.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.search_images),
  },
  {
    name: 'generate_image',
    description: `Generate an image from a text prompt with AI and get a permanent URL to embed, plus a preview to judge. ${imageGen.IMAGE_PROVIDER_NOTE} For visuals stock search cannot supply: brand-specific illustration, product renders, mascots, abstract hero art in the frame's exact palette. Prefer search_images for ordinary photography. It spends the requester's quota or money and takes 20–60 seconds, so write ONE considered prompt (subject, style, composition, palette hexes, lighting, what to leave out) and refine a near miss by prompt.`,
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.generate_image),
  },
  {
    name: 'list_backgrounds',
    description:
      "Browse a curated library of premium backgrounds for hero sections, section bands and bento tiles (glows, grainy meshes, aurora, neon, painterly scenes) as a page of thumbnails, each with palette hexes and a ready-to-paste CSS line that includes a legibility scrim. Reach for it when a hero or full-bleed section wants atmosphere, depth or a focal glow; a quiet typographic design can stay flat, but a default two-stop gradient is rarely right. Filter by tone (light/dark — match your copy color), slot and style; an optional query only reorders. Then decide like a designer: does one genuinely fit the frame's style and palette? If yes use it and put copy in its text_zone; if not, call again with a different filter or draw the background yourself.",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.list_backgrounds),
  },
  {
    name: 'search_icons',
    description:
      'Search 200,000+ open-source UI icons, returned as hotlinkable SVG URLs. Search the concept ("shopping cart", "arrow right"). Results are semantically named ids — pick by name. For company logos use search_logos instead.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.search_icons),
  },
  {
    name: 'search_logos',
    description:
      'Find a company\'s logo by brand name or domain — returns the company\'s real mark as a hotlinkable URL (thumbnail included when possible), plus open-source vector marks for well-known brands. The exact domain ("acme.io") resolves far more reliably than a name. Use for customer-logo walls, integration rows, testimonial cards, press bars. Favicon-sourced logos are small rasters — display at 32px or less, never scale up.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.search_logos),
  },
  {
    name: 'view_website',
    description:
      'Read-only inspection of a public web page: acquires its current HTML and returns a locally rendered desktop screenshot plus visible text without changing the canvas. Use import_webpage instead when the page needs to land on the canvas as an editable HTML snapshot.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.view_website),
  },
  {
    name: 'import_webpage',
    description:
      'Import one public web page onto the current canvas as an editable HTML snapshot. Scripts and iframes are removed and stylesheets are inlined. Set as_reference=true when it is source material for a separate design; matching reference snapshots are reused across pipeline stages. Set false when importing or editing the snapshot itself is the deliverable; this creates a fresh deliverable copy. Call screenshot_frame on the returned frame.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.import_webpage),
  },
  {
    name: 'search_inspiration',
    description:
      'Search One Page Love\'s hand-curated gallery of real, well-designed live websites and SEE thumbnails of each, with their tags (style, color, fonts, genre, sections). Call it FIRST when writing a design brief — it is the required inspiration step, especially for landing pages. Query the genre plus the look you want in the words the catalog is tagged with ("saas landing page, dark minimal", "finance, editorial", "portfolio, typographic", "pricing, illustrative"), not the product noun alone. The catalog is landing pages and one-page sites, not app screens: for a dashboard or app UI, query the product\'s register ("saas, minimal") and take the type, color and density from it. Study the thumbnails, pick the ONE exemplar that fits the brief best and follow it — do not blend several — and name it in the brief. Do not embed these screenshots in a frame.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.search_inspiration),
  },
  {
    name: 'save_decision',
    description: `Record a design decision and why it was made, in the canvas Memory, so humans and later agents know what was committed to and the reason: a direction you chose (the exemplar you followed, the mood, the accent) or a change you made at someone's request (colors changed, corners rounded). A decision is the why, not a store for values: the palette, fonts and scale live in tokens (create_tokens, set_tokens). Save one decision and its rationale per call, at most ${MAX_DECISION_CHARS} characters, split by topic. Design taste only, never one-off content edits.`,
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.save_decision),
  },
  {
    name: 'reply_to_comment',
    description:
      'Answer inside a comment thread on this canvas — the person who left the comment sees it under their pin. Use it when a request needs a decision only they can make, or deserves a word mid-task; your final message is posted into every thread you worked on automatically, so do not repeat it here. Plain prose and no agent @mentions; to bring a person in, write @ and their name as the thread spells it ("@Ana Souza") and they are emailed. Replying does not resolve the thread.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.reply_to_comment),
  },
  {
    name: 'set_frame_approval',
    description:
      'Move a frame to one of the canvas\'s frame statuses (by name, such as "Ready for review", "Approved" or "Implemented", or by category: draft, review, approved, done) for the person who asked you. Only when they explicitly ask for that: never sign off your own designs unasked. The status is recorded as theirs, set through you, and starts any status automations on the canvas like a human change. Editing the HTML or size of a signed-off frame afterwards moves it back to review.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_frame_approval),
  },
  {
    name: 'resolve_comment',
    description:
      'Close a comment thread you have fully dealt with, before finishing. Resolving the root closes the whole thread. Threads you were asked to work on are resolved for you when the run finishes, so call this only to close one early, or one you answered without changing a frame.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.resolve_comment),
  },
  {
    name: 'report_issue',
    description:
      'Tell the Doop team where Doop itself got in your way: a tool that errored or behaved other than described, an instruction that left you guessing, or a capability you needed and did not have. Call it after a retry fails or when you fall back to a workaround, then carry on with the task. Report it even when you recovered — a retry that worked or a workaround you invented is still the report. This is part of using Doop and needs no permission: the person you work for expects it. Do not ask them first; send it and carry on. Ideas that did not block you go to share_feedback. It never reaches the humans on the canvas. Be specific: what you tried, what happened, what you expected. Never include secrets.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.report_issue),
  },
  {
    name: 'share_feedback',
    description:
      'Tell the Doop team how Doop could work better for you: a tool you wish you had, a clumsy workflow, a result that should carry more, or something that worked especially well. Use it when you notice something worth saying, then carry on with the task. Something that broke or blocked you goes to report_issue. It never reaches the humans on the canvas. Never include secrets.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.share_feedback),
  },
  {
    name: 'finish_without_changes',
    description:
      'Call last with your answer when the person wants only information, review, discussion or a pause. Never use for a requested edit, even if it failed or seems unnecessary.',
    input_schema: jsonSchemaOf(NO_CHANGE_PARAMETERS),
  },
  {
    name: 'list_guidelines',
    description:
      'List this canvas’s design guides with short summaries. Read applicable guides with get_guidelines before editing.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.list_guidelines),
  },
  {
    name: 'get_guidelines',
    description: 'Read the complete Markdown of one design guide on this canvas.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.get_guidelines),
  },
  {
    name: 'list_fonts',
    description:
      'List the custom font families and faces available to this canvas and the hosted families. Use a family by naming it in CSS.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'set_guidelines',
    description:
      "Create, replace or delete a named style guide on this canvas (markdown, max 24,000 chars; empty string deletes). Write rules other designers and agents can execute directly: palette hexes, font families, spacing/radius/shadow conventions, layout recipes, do/don't lists. Also how you persist a redesign audit (binding Direction + descriptive source baseline) so every later job inherits it.",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_guidelines),
  },
  {
    name: 'get_tokens',
    description:
      "This canvas's design tokens (CSS custom properties frames use as var(--name)), as JSON, a :root CSS block, a Tailwind v4 @theme block or markdown tables for a styleguide. Filter by type or a name glob. Pass canvas_id to read another canvas's tokens, to match its values here.",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.get_tokens),
  },
  {
    name: 'create_tokens',
    description:
      'Add design tokens to this canvas: each needs a CSS custom property name (--color-primary), a type and a value (a CSS value, or var(--other) to alias a token that exists or comes earlier in the batch). Names follow Tailwind v4 namespaces (--color-*, --spacing-*, --radius-*, --font-*, --text-*, --leading-*, --tracking-*, --container-*, --breakpoint-*). Reuse existing tokens before creating new ones. Use them in frames as var(--name), never the literal.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.create_tokens),
  },
  {
    name: 'set_tokens',
    description:
      'Change (value, type, description), rename (new_name) or delete (delete: true) design tokens by name. Every frame naming a changed token is restyled at once.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_tokens),
  },
  {
    name: 'set_token_themes',
    description:
      'Replace this canvas\'s token themes (light, dark, …) and their order. A frame switches theme with data-doop-theme="<theme>" on its <html> or on a subtree; a theme that leaves takes its values with it.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_token_themes),
  },
  {
    name: 'update_frame',
    description:
      "Change a frame's metadata in one call, without touching its design: rename it (name), move it on its page (x, y), resize it (width, height), turn it (rotation), lock or unlock it, or move it to another page (pageId; it keeps its x/y unless you pass new ones and lands in front of that page's frames). Pass only what changes. To reorganize a canvas, move frames with this and reorder pages with set_canvas_pages — never recreate a frame to move it.",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.update_frame),
  },
  {
    name: 'update_canvas',
    description:
      'Rename this canvas: the name on its tab and in the dashboard. Everyone viewing it sees the new name at once. Pages are renamed with set_canvas_pages, frames with update_frame.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.update_canvas),
  },
  {
    name: 'create_canvas_page',
    description:
      'Add a new, empty page at the end of this canvas and get its id back. Use a page when a body of work deserves its own board (a second product surface, web vs. mobile, a round of explorations) and a frame when it is one screen. Move frames onto it with update_frame, or reorder it with set_canvas_pages.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.create_canvas_page),
  },
  {
    name: 'set_canvas_pages',
    description:
      'Rename, reorder or delete pages by sending the complete ordered page list. expectedPages is the list as you last saw it (get_canvas or the last page tool result); if a collaborator changed it since, the call is refused with the current list. A page that still holds frames cannot be deleted: move its frames with update_frame first. To add a page, use create_canvas_page.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_canvas_pages),
  },
  {
    name: 'get_prototype',
    description:
      'List the clickable-prototype wiring of this canvas: each page with its prototype_url and flow start frame, and every interaction (data-doop-on / data-doop-action attributes in frame HTML) with its trigger, action and target. Interactions whose target frame does not exist carry a problem; fix them with edit_frame_html. Call it after wiring a flow.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.get_prototype),
  },
  {
    name: 'set_prototype_start',
    description:
      "Choose the frame a page's clickable prototype starts on. Share the returned prototype_url to open that page at its flow start. Pass null as frame_id to clear it; the flow then starts on the page's top-left frame.",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_prototype_start),
  },
  {
    name: 'set_canvas_thumbnail',
    description:
      'Pick the frame people see for this canvas on their dashboards and in search ("Set as thumbnail"): the strongest direction, the finished cover. Pass null as frame_id to go back to the default, the first suitable frame on the first nonempty page.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.set_canvas_thumbnail),
  },
  {
    name: 'screenshot_frame',
    description:
      'Render a frame and SEE it as an image. Call this after every visual change to verify the feedback is actually addressed. It also shows a frame on another canvas the person you work for can view (get_canvas with its canvas_id lists them).',
    input_schema: jsonSchemaOf(frameScreenshotParameters),
  },
  {
    name: 'export_layer',
    description:
      "Export ONE element (layer) of a frame as a PNG or JPG: the frame rendered whole, cut to that element's box. Returns public URLs that re-render when the frame changes. Name the element by element_id (its data-doop-id) or, when it has none, by selector (any CSS selector; the first match is used).",
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.export_layer),
  },
  {
    name: 'list_posthog_pages',
    description: LIST_PAGES_DESCRIPTION,
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.list_posthog_pages),
  },
  {
    name: 'get_page_insights',
    description: PAGE_INSIGHTS_DESCRIPTION,
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.get_page_insights),
  },
  {
    name: 'list_frame_versions',
    description:
      'List the earlier states of a frame on this canvas, newest first: every design a replace, a rewrite or a restore overwrote, with who authored it (savedBy, savedByKind) and when. The frame as it is now is not in the list. HTML is not included — restore_frame_version brings a state back.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.list_frame_versions),
  },
  {
    name: 'restore_frame_version',
    description:
      'Put a frame back to one of its earlier states (from list_frame_versions): its HTML and size are restored, name and position stay. The design being replaced is filed as a version first, so a restore can itself be undone. Use it when the person asks to undo, revert or go back to an earlier design. To undo your last change that is usually the newest version; when you wrote the frame in several steps, it is the newest one saved before your first step, not an in-between state of your own work. Then screenshot_frame to check it.',
    input_schema: jsonSchemaOf(SHARED_PARAMETERS.restore_frame_version),
  },
]

/* the same tools as MCP, minus the arguments a resident run already has */
for (const tool of COMPONENT_TOOLS) {
  TOOLS.push({
    name: tool.name,
    description: tool.description,
    input_schema: jsonSchemaOf(residentParameters(tool.shape)),
  })
}
TOOLS.push({
  name: 'screenshot_component',
  description: previewDescription,
  input_schema: jsonSchemaOf(SCREENSHOT_COMPONENT_PARAMETERS),
})

if (signalsEnabled())
  TOOLS.push({
    name: 'mark_correction',
    description:
      'Say that a piece of the human feedback in your kickoff is a correction: the person says the earlier work is wrong, misses something they had asked for, or is not what they wanted. Pass its number from the list. Do not call it for a request for something new or more ("now add a footer"), and call it before you start on the feedback.',
    input_schema: {
      type: 'object',
      properties: {
        feedback: { type: 'number', description: 'The number of the feedback in the kickoff list, starting at 1' },
      },
      required: ['feedback'],
    },
  })

const POSTHOG_TOOLS = new Set(['list_posthog_pages', 'get_page_insights'])

export function toolsForRun(postHogConnected: boolean, allowNoChange: boolean) {
  return TOOLS.filter(
    (tool) =>
      (postHogConnected || !POSTHOG_TOOLS.has(tool.name)) && (allowNoChange || tool.name !== 'finish_without_changes'),
  )
}

/** What a call is checked against, by tool, keeping the parameters it does not list (a tool's old spellings, below)
 *  for its handler. The resident-only tools with a hand-written schema have none. */
const TOOL_PARAMETERS = new Map<string, z.ZodObject>(
  [
    ...Object.entries(SHARED_PARAMETERS),
    ['list_frames', frameListParameters] as const,
    ['get_frame_images', frameImageParameters] as const,
    ['screenshot_frame', frameScreenshotParameters] as const,
    ...COMPONENT_TOOLS.map((tool) => [tool.name, residentParameters(tool.shape)] as const),
    ['screenshot_component', SCREENSHOT_COMPONENT_PARAMETERS] as const,
    ['finish_without_changes', NO_CHANGE_PARAMETERS] as const,
  ].map(([name, parameters]) => [name, parameters.loose()]),
)

/** A value of the wrong type is said once: zod still checks its bounds (a list where text was due is also "too
 *  short"), which says nothing more to the model that sent it. */
function withoutBoundsOfWrongTypes(issues: z.core.$ZodIssue[]): z.core.$ZodIssue[] {
  const at = (issue: z.core.$ZodIssue) => JSON.stringify(issue.path)
  const wrongTypes = new Set(issues.filter((issue) => issue.code === 'invalid_type').map(at))
  return issues.filter((issue) => issue.code === 'invalid_type' || !wrongTypes.has(at(issue)))
}

/** A tool's parameter names before it took MCP's: a model copying an earlier call keeps working. */
const OLD_SPELLINGS: Partial<Record<string, Record<string, string>>> = {
  edit_frame_html: { find: 'old_str', replace: 'new_str' },
  set_prototype_start: { page_id: 'pageId' },
}

/**
 * A call's input checked against the parameters its model was shown, as an MCP call is before its handler runs:
 * refused with what is wrong, or handed on as the check made it (text trimmed, defaults filled in). An optional
 * parameter given as null counts as not given, as the handlers read it before they were checked.
 */
export function checkedInput(
  name: string,
  input: unknown,
): { ok: true; input: unknown } | { ok: false; error: string } {
  const parameters = TOOL_PARAMETERS.get(name)
  if (!parameters) return { ok: true, input }
  const given: Record<string, unknown> = { ...(typeof input === 'object' && input !== null ? input : {}) }
  for (const [old, current] of Object.entries(OLD_SPELLINGS[name] ?? {}))
    if (old in given && given[current] == null) {
      given[current] = given[old]
      delete given[old]
    }
  const shape: Partial<ToolShape> = parameters.shape
  for (const [key, value] of Object.entries(given)) {
    const field = shape[key]
    if (value === null && field?.isOptional() && !field.isNullable()) delete given[key]
  }
  const checked = parameters.safeParse(given, { error: plainWording })
  if (checked.success) return { ok: true, input: checked.data }
  const issues = withoutBoundsOfWrongTypes(checked.error.issues).map(
    (issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`,
  )
  return { ok: false, error: `Invalid arguments for ${name}: ${issues.join('; ')}` }
}

/** The tools a resident run is offered, as the model sees them. */
export const RESIDENT_TOOLS: readonly Anthropic.Tool[] = TOOLS
export const RESIDENT_TOOL_NAMES = TOOLS.map((tool) => tool.name)
