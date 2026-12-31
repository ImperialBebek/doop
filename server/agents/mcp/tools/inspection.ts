import * as actions from '../../../canvas/actions.ts'
import { store } from '../../../canvas/store.ts'
import { frameRulerGuides } from '../../../../shared/guides.ts'
import { framePageId } from '../../../../shared/pages.ts'
import { reportCaughtToolError } from '../diagnostics.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { frameScreenshotParameters, TOOL_SHAPES } from '../../agentToolShapes.ts'
import { inspectFrame } from '../../../render/screenshot.ts'
import { versionRead } from '../../../canvas/frames/frameRewrite.ts'
import { renderedHeight } from '../../../lib/renderLimits.ts'
import { stampRender } from '../../../canvas/frames/frameCompose.ts'
import { renderStamp } from '../../../canvas/frames/styleVersion.ts'
import { cacheCapture, frameScreenshot } from '../../../render/previews.ts'
import type { Frame } from '../../../../shared/types.ts'
import { text, err, attachPreview } from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

/** Tells the agent a very tall frame's screenshot stops short of its bottom. */
function croppedNote(frame: Frame, scale: number): string {
  const height = renderedHeight(frame, scale)
  return height < Math.round(frame.height) ? ` — cropped to the top ${height}px (pixel budget)` : ''
}

export function registerInspectionTools(server: McpServer, ctx: ToolContext): void {
  const { frameFor, noFrame, withRepoCardsNotice, arrive, previewMeta, embedsCard } = ctx

  server.registerTool(
    'inspect_frame',
    {
      title: 'Inspect a rendered frame',
      description:
        "Render a frame and read it as data rather than pixels: the design in use (colors, backgrounds, fonts, sizes, radii, shadows, CSS variables), an outline of its key elements with text, box (design px) and computed style, and `problems`: content past the frame's edge, text cut off by its box, and text or controls overlapping. Problems are candidates to check against the screenshot: a deliberate overlap (stacked avatars, a label on a photo) or a clipped preview is fine as it is. Pass selectors to report on those elements instead of the automatic outline (a data-doop-id, a class, any CSS selector). Use it with get_frame_screenshot to pin down what looks wrong, and before editing a large frame.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.inspect_frame,
        agent_name: agentName.optional(),
      },
    },
    async ({ frame_id, selectors, agent_name }) => {
      const f = await frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      arrive(f.canvasId, agent_name)
      try {
        const version = versionRead(f)
        const inspection = await inspectFrame({ ...f }, { selectors })
        const canvas = store.getCanvas(f.canvasId)
        const rulerGuides = canvas
          ? frameRulerGuides(canvas.guides ?? [], { ...f, pageId: framePageId(canvas, f) })
          : []
        return await withRepoCardsNotice(
          text({
            ...inspection,
            version,
            ...actions.frameStatusView(f),
            ...(rulerGuides.length ? { rulerGuides } : {}),
          }),
          f.canvasId,
        )
      } catch (e) {
        reportCaughtToolError(e)
        return err(e instanceof Error ? e.message : 'inspection failed')
      }
    },
  )

  server.registerTool(
    'get_frame_screenshot',
    {
      title: 'Screenshot a frame',
      _meta: previewMeta('Rendering the frame…', 'Frame rendered'),
      description:
        'Render a frame and return a screenshot of it (a JPEG) — this is how you SEE your design. Always review your work with this after creating or updating a frame, then fix what looks wrong (spacing, overflow, contrast, alignment) and check again. Iterate until it actually looks good, not just until the HTML seems right.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...frameScreenshotParameters.shape,
        scale: z
          .literal([1, 2])
          .optional()
          .describe('Device scale factor: 1 (default) or 2 for a retina-resolution image'),
        agent_name: agentName.optional(),
      },
    },
    async ({ frame_id, scale, delay_ms: delayMs, finish_animations: finishAnimations, agent_name }) => {
      const live = await frameFor(frame_id, 'view')
      if (!live) return noFrame(frame_id)
      arrive(live.canvasId, agent_name)
      /* a snapshot, so the picture and the text beside it are of one version: an edit landing
         while Chromium renders is not in either */
      const f = { ...live }
      try {
        const stamp = embedsCard && delayMs !== undefined ? stampRender(renderStamp(f), f) : undefined
        const image = await frameScreenshot(f, scale ?? 1, { finishAnimations, delayMs })
        const timing = delayMs === undefined ? '' : `, ${delayMs} ms delay`
        const result = await withRepoCardsNotice(
          {
            content: [
              { type: 'image' as const, data: image.toString('base64'), mimeType: 'image/jpeg' },
              {
                type: 'text' as const,
                text: `Screenshot of “${f.name}” (${f.width}×${f.height}@${scale ?? 1}x, html ${f.html.length} bytes${timing})${croppedNote(f, scale ?? 1)}`,
              },
            ],
          },
          f.canvasId,
        )
        if (!embedsCard) return result
        const response = attachPreview(result, f.canvasId, [f], finishAnimations === false ? 'link' : 'image')
        if (stamp) response.structuredContent.frames[0]!.image_url = cacheCapture(f, image, stamp)
        return response
      } catch (e) {
        reportCaughtToolError(e)
        return err(`screenshot failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    },
  )
}
