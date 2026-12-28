import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { store } from '../../../canvas/store.ts'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import { listedFrameVersions } from '../../sharedToolHandlers.ts'
import { runCanvasWrite } from '../../../canvas/canvasWrites.ts'
import { canApproveCanvas } from '../../../workspaces/access.ts'
import { captureFeature } from '../../../ops/featureEvents.ts'
import { frameSummary } from '../../canvasOverview.ts'
import { text, textWithNudge, REVIEW_NUDGE, err } from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerFrameLifecycleTools(server: McpServer, ctx: ToolContext): void {
  const { owner, ownerId, actorFrom, frameFor, noFrame, withFeedback, arrive } = ctx

  server.registerTool(
    'set_frame_approval',
    {
      title: 'Set a frame’s status',
      description:
        'Set a frame\'s status for the person you work for: one of the canvas\'s frameStatuses (get_canvas), named by its name (e.g. "Ready for review", "Approved", "Implemented") or category (draft, review, approved, done; "ready_for_dev" reads as approved). Entering an approved or done status signs off the current design for implementation. Only when a human asks you to: never sign off or move your own designs on your own initiative, and never to get past a review. The status is recorded as theirs, set through you (approval.approvedBy is the person, approval.approvedVia your agent_name), and it starts any status automations on the canvas just as a human change does. Editing the HTML or size of a signed-off frame afterwards moves it to the first review status.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.set_frame_approval,
        agent_name: agentName,
      },
    },
    async ({ frame_id, status, agent_name }) => {
      if (!ownerId || !owner) return err('this connection is not signed in to a Doop account')
      const found = await frameFor(frame_id, 'edit')
      if (!found) return noFrame(frame_id)
      const approving = store.getCanvas(found.canvasId)
      if (!approving || !(await canApproveCanvas(ownerId, approving)))
        return err(
          'only approvers may approve frames in this folder, and this account is not one: ask an approver to sign it off',
        )
      const actor = actorFrom(agent_name)
      arrive(found.canvasId, agent_name)
      const result = await runCanvasWrite(found.canvasId, {
        type: 'agent-approval',
        frameId: frame_id,
        status,
        user: { id: ownerId, name: owner },
        actor,
      })
      if (!result.ok) return err(result.error)
      return await withFeedback(
        text({ ok: true, status: result.status.name, frame: frameSummary(result.frame) }),
        result.frame.canvasId,
        actor,
      )
    },
  )

  server.registerTool(
    'list_frame_versions',
    {
      title: 'List a frame’s version history',
      description:
        'List the earlier states of a frame, newest first: every design a replace, stream or restore overwrote, with who authored it and when. HTML is not included — restore_frame_version brings a state back, get_frame shows the current one.',
      inputSchema: { ...TOOL_SHAPES.list_frame_versions, agent_name: agentName.optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ frame_id, agent_name }) => {
      const f = await frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      arrive(f.canvasId, agent_name)
      return text({ frame: frameSummary(f), versions: await listedFrameVersions(frame_id) })
    },
  )

  server.registerTool(
    'restore_frame_version',
    {
      title: 'Restore an earlier version of a frame',
      description:
        'Put a frame back to one of its earlier states (from list_frame_versions): its HTML and size are restored, name and position stay. The design being replaced is filed as a version first, so a restore can itself be undone. Use it when a human asks for the previous version, or when your own rework turned out worse than what was there.',
      inputSchema: { ...TOOL_SHAPES.restore_frame_version, agent_name: agentName },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ frame_id, version_id, agent_name }) => {
      const current = await frameFor(frame_id, 'edit')
      if (!current) return noFrame(frame_id)
      const restored = await runCanvasWrite(current.canvasId, {
        type: 'restore-version',
        frameId: frame_id,
        versionId: version_id,
        actor: actorFrom(agent_name),
      })
      if (restored === null) return err(`no version ${version_id} on frame ${frame_id} — call list_frame_versions`)
      if (!restored) return noFrame(frame_id)
      captureFeature(ownerId, 'frame_version_restored', 'mcp', { canvas_id: restored.frame.canvasId })
      return await withFeedback(
        textWithNudge({ ok: true, frame: frameSummary(restored.frame) }, REVIEW_NUDGE),
        restored.frame.canvasId,
        actorFrom(agent_name),
      )
    },
  )

  server.registerTool(
    'delete_frame',
    {
      title: 'Delete a frame',
      description: 'Delete a frame from its canvas.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { frame_id: z.string(), agent_name: agentName },
    },
    async ({ frame_id, agent_name }) => {
      const current = await frameFor(frame_id, 'edit')
      if (!current) return noFrame(frame_id)
      const frame = await runCanvasWrite(current.canvasId, {
        type: 'delete-frame',
        frameId: frame_id,
        actor: actorFrom(agent_name),
      })
      if (!frame) return noFrame(frame_id)
      return text({ ok: true, deleted: frame.name })
    },
  )
}
