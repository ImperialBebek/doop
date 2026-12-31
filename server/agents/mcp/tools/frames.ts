import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { frameRulerGuides } from '../../../../shared/guides.ts'
import { framePageId } from '../../../../shared/pages.ts'
import { store } from '../../../canvas/store.ts'
import { inspectFrameInstances } from '../../../canvas/frames/frameRead.ts'
import { frameHtmlParameters, hasHtmlRange, htmlPortion, INSPECTION_CONFLICT } from '../../frameHtmlRead.ts'
import { replacedVersion, TOOL_SHAPES } from '../../agentToolShapes.ts'
import { runCanvasWrite } from '../../../canvas/canvasWrites.ts'
import { FIT_NEEDS_HTML, updateFrameMetaWithFit } from '../../frameFit.ts'
import { imagesForFrames } from '../../../assets/assets.ts'
import { COMPOSE_CHECK } from '../../guide.ts'
import { frameEditProblem, unbalancedProblem } from '../../../canvas/components/componentActions.ts'
import { frameSummary } from '../../canvasOverview.ts'
import { createDocument, saveDocument } from '../../agentDocuments.ts'
import { authorOf, hasSeen } from '../../../canvas/frames/contentVersion.ts'
import { readDesign, rewriteFrame, versionRead } from '../../../canvas/frames/frameRewrite.ts'
import { streamChunkNotes } from '../../frameReview.ts'
import { loadedHtmlLength } from '../../../canvas/frames/frameHtml.ts'
import { componentSystemPlan } from '../../../canvas/components/reuseNotes.ts'
import {
  text,
  textWithNudge,
  REVIEW_NUDGE,
  withEscapeNote,
  withComponentNotes,
  withFitNote,
  withNotesFirst,
  err,
  withGuidelinesNudge,
} from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerFrameTools(server: McpServer, ctx: ToolContext): void {
  const {
    actorFrom,
    canvasFor,
    frameFor,
    noCanvas,
    noFrame,
    withRepoCardsNotice,
    withStatusNudge,
    arrive,
    previewMeta,
    withPreview,
  } = ctx

  server.registerTool(
    'create_frame',
    {
      title: 'Create a frame',
      /* no preview card: in the streaming flow the frame is empty here, and
         a card that shows a blank artboard never updates (append_frame_html
         has no card either). The review screenshot after the stream is the
         first card the person sees. */
      description:
        'Create a new frame on a canvas with an HTML design. A frame is a rectangular artboard that renders a full HTML document (no external network access needed). Put the styles of an element in its style attribute; a <style> block is for what an attribute cannot say (keyframes, states, pseudo-elements, media queries, the reset), and <script> is allowed. If x/y are omitted the frame is auto-placed to the right of existing frames. Everyone viewing the canvas sees it appear live. Use <doop-use> for anything get_canvas lists under components. ' +
        COMPOSE_CHECK,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.create_frame,
        agent_name: agentName,
      },
    },
    async ({ canvas_id, pageId, name, html, x, y, width, height, fit_to_content, agent_name }) => {
      if (!(await canvasFor(canvas_id, 'edit'))) return noCanvas(canvas_id)
      if (fit_to_content && !html.trim()) return err(FIT_NEEDS_HTML)
      const created = await createDocument(canvas_id, {
        input: { name, pageId, x, y, width, height },
        html,
        actor: actorFrom(agent_name),
        surface: 'mcp',
        fit: fit_to_content,
      })
      if (!created.ok) return 'inline' in created ? err(created.inline) : noCanvas(canvas_id)
      const { frame, version, fit, review } = created
      const summary = { ...frameSummary(frame), version }
      const canvas = store.getCanvas(canvas_id)
      const result = withFitNote(
        withNotesFirst(
          withEscapeNote(
            loadedHtmlLength(frame) > 0
              ? textWithNudge({ ok: true, frame: summary }, REVIEW_NUDGE)
              : canvas
                ? textWithNudge({ ok: true, frame: summary }, componentSystemPlan(canvas))
                : text({ ok: true, frame: summary }),
            html,
          ),
          (await review).notes,
        ),
        fit,
      )
      return withGuidelinesNudge(
        await withStatusNudge(result, canvas_id, actorFrom(agent_name)),
        canvas_id,
        actorFrom(agent_name),
      )
    },
  )

  server.registerTool(
    'get_frame',
    {
      title: 'Get a frame and its HTML',
      description:
        'Get a frame including its HTML and the `version` to pass when replacing it. For a small edit, use query to find a label or offset and limit to read a page. These return only the requested HTML, positions and version. The full read also lists instances and their props. Keep the id on each <doop-use> when writing it back.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...frameHtmlParameters.shape,
        expand_components: z
          .boolean()
          .optional()
          .describe('true = every instance written out in full, for when you must read what is rendered'),
        agent_name: agentName.optional(),
      },
    },
    async ({ frame_id, expand_components, agent_name, inspect_instances, ...range }) => {
      const f = await frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      arrive(f.canvasId, agent_name)
      if (inspect_instances) {
        if (hasHtmlRange(range)) return err(INSPECTION_CONFLICT)
        const read = await inspectFrameInstances(f, inspect_instances)
        if (read.error) return err(read.error)
        return withRepoCardsNotice(text(read), f.canvasId)
      }
      const canvas = store.getCanvas(f.canvasId)
      const rulerGuides = canvas ? frameRulerGuides(canvas.guides ?? [], { ...f, pageId: framePageId(canvas, f) }) : []
      if (hasHtmlRange(range)) {
        const { version, html } = await readDesign(f, { rendered: expand_components })
        const part = htmlPortion(html, range)
        if (part.error) return err(part.error)
        return withRepoCardsNotice(
          text({ version, ...part, ...(rulerGuides.length ? { rulerGuides } : {}) }),
          f.canvasId,
        )
      }
      const images = (await imagesForFrames([f.id])).get(f.id)
      const summary = frameSummary(f, images)
      /* the full form is the document as rendered: the canvas's component stylesheets
         and token values composed in (server/canvas/frames/frameCompose.ts) */
      const { version, html, instances } = await readDesign(f, { rendered: expand_components, instances: true })
      return await withRepoCardsNotice(
        text({
          ...summary,
          version,
          html,
          ...(instances?.length ? { instances } : {}),
          ...(rulerGuides.length ? { rulerGuides } : {}),
        }),
        f.canvasId,
      )
    },
  )

  server.registerTool(
    'set_frame_html',
    {
      title: 'Replace a frame’s HTML',
      _meta: previewMeta('Redesigning the frame…', 'Frame redesigned'),
      description:
        'Replace the HTML design of a frame in one shot. The change renders live for everyone viewing the canvas. For new or heavily reworked designs, prefer append_frame_html so viewers can watch the design stream in. Keep data-doop-* attributes on elements you carry over: comments and links point at data-doop-id, prototype wiring and locks ride on the others. ' +
        COMPOSE_CHECK,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.set_frame_html,
        agent_name: agentName,
      },
    },
    async ({ frame_id, html, version, fit_to_content, agent_name }) => {
      const current = await frameFor(frame_id, 'edit')
      if (!current) return noFrame(frame_id)
      const actor = actorFrom(agent_name)
      /* refused there if it adds inline data: every form the agent may have read the frame in
         counts as what it already held, so a rewrite of the full form carries over what the
         canvas supplies to it (server/canvas/canvasWrites.ts) */
      const saved = await rewriteFrame(current, { actor, surface: 'mcp', version }, (ifUpdatedAt) =>
        saveDocument(current, { html, actor, surface: 'mcp', fit: fit_to_content, ifUpdatedAt }),
      )
      if (!saved.ok) return 'inline' in saved ? err(saved.inline) : noFrame(frame_id)
      const { frame, fit, review } = saved
      const summary = { ...frameSummary(frame), version: saved.version }
      return withPreview(
        withGuidelinesNudge(
          await withStatusNudge(
            withFitNote(
              withNotesFirst(
                withEscapeNote(textWithNudge({ ok: true, frame: summary }, REVIEW_NUDGE), html),
                (await review).notes,
              ),
              fit,
            ),
            frame.canvasId,
            actor,
          ),
          frame.canvasId,
          actor,
        ),
        frame.canvasId,
        [frame],
      )
    },
  )
}

export function registerFrameEditTools(server: McpServer, ctx: ToolContext): void {
  const { actorFrom, frameFor, noFrame, withStatusNudge, previewMeta, withPreview } = ctx

  server.registerTool(
    'append_frame_html',
    {
      title: 'Stream HTML into a frame',
      description:
        'Stream a design into a frame section by section — every chunk renders for viewers the moment it arrives, so they watch the design build up live. Prefer this over set_frame_html when creating or reworking a whole design. Send the HTML in document order, ONE complete section per call (head+styles first, then the hero, then each following section), roughly 1–4 KB per chunk. Set start=true on the FIRST chunk (replaces any existing content and shows a live "designing…" badge) and done=true on the LAST chunk. End chunks at element boundaries — partial HTML is healed, but a complete section paints cleanly. When reworking, keep data-doop-* attributes on elements you carry over (comments and links point at data-doop-id). ' +
        COMPOSE_CHECK,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        html_chunk: z
          .string()
          .describe('The next piece of HTML, appended to what has been sent so far. Raw markup — never escaped.'),
        start: z.boolean().optional().describe('true on the first chunk — clears the frame and starts the live stream'),
        done: z.boolean().optional().describe('true on the final chunk — ends the live stream'),
        version: replacedVersion,
        agent_name: agentName,
      },
    },
    async ({ frame_id, html_chunk, start, done, version: replaced, agent_name }) => {
      const current = await frameFor(frame_id, 'edit')
      if (!current) return noFrame(frame_id)
      const actor = actorFrom(agent_name)
      /* refused there if the chunk adds inline data, read joined to the end of the stream so
         far, with the wording for a chunk that only completes a block (server/canvas/canvasWrites.ts) */
      const append = (ifUpdatedAt?: number) =>
        runCanvasWrite(current.canvasId, {
          type: 'append-frame-html',
          frameId: frame_id,
          chunk: html_chunk,
          actor,
          ...(start !== undefined ? { start } : {}),
          ...(done !== undefined ? { done } : {}),
          ...(ifUpdatedAt !== undefined ? { ifUpdatedAt } : {}),
          inline: 'mcp',
        })
      /* the first chunk is the one that replaces the design */
      const appended = await (start
        ? rewriteFrame(current, { actor, surface: 'mcp', version: replaced }, append)
        : append())
      if (!appended.ok && 'inline' in appended) return err(appended.inline)
      if (!appended.ok) return noFrame(frame_id)
      const frame = appended.frame
      /* a design the agent sent all of is one it has read */
      const version = hasSeen(frame, 0, authorOf(actor)) ? versionRead(frame) : undefined
      const htmlBytes = loadedHtmlLength(frame)
      const result = withNotesFirst(
        done
          ? textWithNudge({ ok: true, streaming: false, htmlBytes, version }, `Stream complete. ${REVIEW_NUDGE}`)
          : text({ ok: true, streaming: true, htmlBytes }),
        await streamChunkNotes(frame, { start, done }),
      )
      /* nudge only on the first chunk — mid-stream results should stay lean.
         The escape check rides along: the opening chunk decides the stream. */
      const nudged = start ? withGuidelinesNudge(withEscapeNote(result, html_chunk), frame.canvasId, actor) : result
      return await withStatusNudge(nudged, frame.canvasId, actor)
    },
  )

  server.registerTool(
    'edit_frame_html',
    {
      title: 'Edit a frame’s HTML in place',
      _meta: previewMeta('Editing the frame…', 'Frame edited'),
      description:
        'Make a targeted edit to a frame: exact find-and-replace in its HTML, as get_frame returned it (a <doop-use> can be edited like any tag). Use this for small tweaks (copy, a color, spacing, one element) instead of resending the whole document — the change morphs into the rendered frame in place. old_str must appear EXACTLY ONCE in the current HTML (call get_frame first if unsure); include enough surrounding context to make it unique. Keep data-doop-* attributes on the element you edit: comments and links point at its data-doop-id. new_str must open and close as many <doop-use> and <template> tags as old_str does: an edit that leaves one unclosed is refused, so include the closing tags in the same edit or replace the whole instance in one call.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.edit_frame_html,
        agent_name: agentName,
      },
    },
    async ({ frame_id, old_str, new_str, agent_name }) => {
      const f = await frameFor(frame_id, 'edit')
      if (!f) return noFrame(frame_id)
      if (!old_str) return err('old_str must be a non-empty exact HTML string')
      /* matched in whichever form the text was copied from, and checked for inline data the
         frame did not hold, where the frame's writes are run (server/canvas/canvasWrites.ts) */
      const edited = await runCanvasWrite(f.canvasId, {
        type: 'edit-frame-html',
        frameId: frame_id,
        find: old_str,
        replace: new_str,
        actor: actorFrom(agent_name),
        inline: 'mcp',
      })
      if (!edited.ok) {
        if ('missing' in edited) return noFrame(frame_id)
        if ('unbalanced' in edited) return err(unbalancedProblem(edited.unbalanced, 'old_str', 'new_str'))
        return err('inline' in edited ? edited.inline : frameEditProblem(edited.problem, old_str, 'get_frame'))
      }
      const frame = edited.frame
      return withPreview(
        await withStatusNudge(
          withComponentNotes(textWithNudge({ ok: true, frame: frameSummary(frame) }, REVIEW_NUDGE), frame),
          frame.canvasId,
          actorFrom(agent_name),
        ),
        frame.canvasId,
        [frame],
      )
    },
  )

  server.registerTool(
    'update_frame',
    {
      title: 'Rename, move or resize a frame',
      _meta: previewMeta('Updating the frame…', 'Frame updated'),
      description:
        "Update frame metadata in one call: rename it (name), move it on its page (x, y), resize it (width, height, or fit_to_content to size it to its content), turn it (rotation: degrees clockwise about its centre; 0 straightens it), or move it to another page (pageId from get_canvas; it keeps its x/y unless you pass new ones and lands in front of that page's frames). Set locked to true to lock the frame on the canvas (humans cannot select, move, resize or delete it from the stage until it is unlocked) or false to unlock it.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.update_frame,
        agent_name: agentName,
      },
    },
    async ({ frame_id, agent_name, fit_to_content, ...patch }) => {
      const found = await frameFor(frame_id, 'edit')
      const canvas = found && store.getCanvas(found.canvasId)
      if (!canvas) return noFrame(frame_id)
      const updated = await updateFrameMetaWithFit(canvas, frame_id, patch, fit_to_content, actorFrom(agent_name))
      if (!updated.ok) return err(updated.error)
      const { frame } = updated.value
      const result = withFitNote(text({ ok: true, frame: frameSummary(frame) }), updated.value)
      return withPreview(result, frame.canvasId, [frame])
    },
  )
}
