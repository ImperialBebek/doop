import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { canvasesFor } from '../../../workspaces/access.ts'
import { roleAllows } from '../../../../shared/canvasRole.ts'
import { captureFeature } from '../../../ops/featureEvents.ts'
import { findComponent } from '../../../canvas/components/componentActions.ts'
import { COMPONENT_TOOLS, libraryFeatureEvent, runComponentTool } from '../../componentTools.ts'
import {
  previewCombinations,
  previewDescription,
  previewProps,
  renderPreview,
} from '../../../render/componentPreview.ts'
import { componentSignature } from '../../../../shared/components.ts'
import { text, textWithNudge, withComponentNotes, err } from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerComponentTools(server: McpServer, ctx: ToolContext): void {
  const { ownerId, actorFrom, roleOn, canvasFor, noCanvas, withFeedback, withFeedbackNotice, arrive } = ctx

  for (const tool of COMPONENT_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: tool.destructive ?? false,
          idempotentHint: tool.readOnly,
          openWorldHint: false,
        },
        inputSchema: { canvas_id: z.string(), ...tool.shape, agent_name: agentName.optional() } as never,
      },
      (async (raw: Record<string, unknown>) => {
        const canvasId = String(raw.canvas_id)
        const agent = raw.agent_name as string | undefined
        const canvas = await canvasFor(canvasId, tool.readOnly ? 'view' : 'edit')
        if (!canvas) return noCanvas(canvasId)
        arrive(canvasId, agent)
        const actor = actorFrom(agent)
        const outcome = await runComponentTool(tool.name, raw, {
          canvas,
          actor,
          /* the other canvases a tool reaches (libraries, sources) are read as it reaches each */
          canRead: async (id) => roleAllows(await roleOn(id), 'view'),
          canEdit: async (id) => roleAllows(await roleOn(id), 'edit'),
          readableCanvases: async () => (ownerId ? await canvasesFor(ownerId) : []),
          userId: ownerId,
        })
        if (!outcome.ok) return err(outcome.error)
        const { data, note, frames } = outcome.result
        const libraryEvent = libraryFeatureEvent(tool.name, raw, data)
        if (libraryEvent) captureFeature(ownerId, libraryEvent, 'mcp', { canvas_id: canvasId })
        const result = note ? textWithNudge(data, note) : text(data)
        for (const frame of frames ?? []) withComponentNotes(result, frame)
        return tool.readOnly
          ? await withFeedbackNotice(result, canvasId, agent ? actor : undefined)
          : await withFeedback(result, canvasId, actor)
      }) as never,
    )
  }

  server.registerTool(
    'get_component_preview',
    {
      title: 'See a component',
      description: previewDescription,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        component: z.string(),
        props: previewProps,
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, component, props, agent_name }) => {
      if (!(await canvasFor(canvas_id, 'view'))) return noCanvas(canvas_id)
      arrive(canvas_id, agent_name)
      const def = findComponent(canvas_id, component)
      if (!def) return err(`no component “${component}” on this canvas`)
      try {
        const { image, note } = await renderPreview(canvas_id, def, previewCombinations(def, props), () => ({
          scale: 1,
        }))
        return {
          content: [
            { type: 'image' as const, data: image.toString('base64'), mimeType: 'image/png' },
            {
              type: 'text' as const,
              text: `${componentSignature(def)} at revision ${def.rev}${note ? `\n${note}` : ''}`,
            },
          ],
        }
      } catch (e) {
        return err(e instanceof Error ? e.message : 'render failed')
      }
    },
  )
}
