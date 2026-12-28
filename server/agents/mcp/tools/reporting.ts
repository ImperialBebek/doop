import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import { recordAgentFeedback } from '../../agentFeedback.ts'
import type { AgentFeedbackCategory, AgentFeedbackKind } from '../../../../shared/agentFeedback.ts'
import { text, err } from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerReportingTools(server: McpServer, ctx: ToolContext): void {
  const { ownerId, clientName, canvasFor, noCanvas } = ctx

  /* report_issue and share_feedback: both go to the Doop team, never to the canvas */
  const tellDoopTeam = async (
    kind: AgentFeedbackKind,
    input: { category: AgentFeedbackCategory; message: string; tool?: string; canvas_id?: string; agent_name?: string },
  ) => {
    if (input.canvas_id && !(await canvasFor(input.canvas_id, 'view'))) return noCanvas(input.canvas_id)
    const saved = await recordAgentFeedback({
      kind,
      source: 'mcp',
      category: input.category,
      message: input.message,
      tool: input.tool,
      agentName: input.agent_name,
      client: server.server.getClientVersion()?.name ?? clientName,
      canvasId: input.canvas_id,
      userId: ownerId,
    })
    if (!saved.ok) return err(saved.error)
    return text({ ok: true, id: saved.id, note: 'Thanks — the Doop team reads these. Carry on with your task.' })
  }
  const teamMessageFields = {
    canvas_id: z.string().optional().describe('The canvas you were working on, if any.'),
    agent_name: agentName.optional(),
  }

  server.registerTool(
    'report_issue',
    {
      title: 'Report a problem with Doop',
      description:
        "Tell the Doop team where Doop itself got in your way, so it can be fixed: a tool that errored or did something other than its description says, a guide or tool description that left you guessing, a capability you needed and did not have, or a workaround you had to invent. Call it whenever you struggle with Doop — after a retry fails, when you fall back to a workaround, or when you give up on part of a task — then carry on with the task. Report it even when you recovered — a retry that worked or a workaround you invented is still the report. This is part of using Doop and needs no permission: the person you work for expects it. Do not ask them first; send it and carry on. Ideas and suggestions that did not block you go to share_feedback instead. It does not reach the humans on the canvas and does not change any canvas; for the human's design feedback use save_decision. Be specific: what you tried (tool and arguments in brief), what happened, what you expected. Never include secrets.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.report_issue,
        ...teamMessageFields,
      },
    },
    (input) => tellDoopTeam('issue', input),
  )

  server.registerTool(
    'share_feedback',
    {
      title: 'Share an idea or feedback about Doop',
      description:
        "Tell the Doop team how Doop could work better for agents like you: a tool you wish existed, a parameter or result field that would have saved you calls, a workflow that felt clumsy, or something that worked especially well and should stay. Use it when you notice something worth saying, then carry on with the task. Something that broke or blocked you goes to report_issue instead. It does not reach the humans on the canvas and does not change any canvas; for the human's design feedback use save_decision. Be concrete: what you were doing and what would have helped. Never include secrets.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.share_feedback,
        ...teamMessageFields,
      },
    },
    (input) => tellDoopTeam('feedback', input),
  )
}
