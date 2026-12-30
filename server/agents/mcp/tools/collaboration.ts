import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { store } from '../../../canvas/store.ts'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import * as actions from '../../../canvas/actions.ts'
import * as persist from '../../../db/persist.ts'
import { mentionedRole } from '../../../../shared/agents.ts'
import { checkCommentRecipients } from '../../../canvas/canvasPeople.ts'
import * as allowance from '../../../workspaces/allowance.ts'
import { text, err } from '../responses.ts'
import { agentName, type ToolContext } from '../context.ts'

export function registerCollaborationTools(server: McpServer, ctx: ToolContext): void {
  const { ownerId, actorFrom, canvasFor, frameFor, noCanvas, noFrame, arrive, sharedHandler } = ctx

  const noComment = (id: string) => err(`no comment with id ${id} on this canvas`)

  server.registerTool(
    'set_status',
    {
      title: 'Set your live status',
      description:
        'Broadcast a one-line status of what you are working on right now — everyone viewing the canvas sees it live next to your name (e.g. "Sketching a mobile onboarding flow", "Fixing contrast on the pricing table"). Set it when you START a task, update it whenever your focus shifts to something new, and clear it with an empty string when you are done. Keep it under ~80 characters, present tense, specific.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.set_status,
        agent_name: agentName,
      },
    },
    sharedHandler('set_status'),
  )

  server.registerTool(
    'get_comments',
    {
      title: 'Read comments',
      description:
        'Read comments and replies on a canvas, newest first, including author, text, parentId thread links, and claim/failure/resolution metadata. An element comment carries its frameId, its elementId (the data-doop-id attribute of the element in the frame HTML) and an HTML snippet from when it was left; a comment on a frame as a whole has no elementId and x, y (design px from the frame top-left) where it was left; a canvas comment is pinned to a point on the canvas instead and carries pageId, x and y (world coordinates) with no frame. Includes resolved comments by default so complete conversations remain readable; set include_resolved to false for unresolved comments only. Returns the retained comment history (up to 100 entries per canvas), not an archive. Reading does not claim comments or mark them resolved.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        frame_id: z
          .string()
          .optional()
          .describe(
            'Only element comments on this frame (canvas comments are left out); it must belong to the canvas.',
          ),
        include_resolved: z.boolean().default(true).describe('Include resolved comments and replies. Default true.'),
        agent_name: agentName.optional(),
      },
    },
    async ({ canvas_id, frame_id, include_resolved, agent_name }) => {
      if (!(await canvasFor(canvas_id, 'view'))) return noCanvas(canvas_id)
      if (frame_id !== undefined) {
        const frame = await frameFor(frame_id, 'view')
        if (!frame || frame.canvasId !== canvas_id) return noFrame(frame_id)
      }
      arrive(canvas_id, agent_name)
      const comments = (await persist.readComments(canvas_id))
        .filter((comment) => frame_id === undefined || comment.frameId === frame_id)
        .filter((comment) => include_resolved || comment.resolvedAt === undefined)
      return text(comments)
    },
  )

  server.registerTool(
    'reply_to_comment',
    {
      title: 'Reply to a comment',
      description:
        'Reply inside an element-comment thread on a canvas. The reply inherits the root comment’s element anchor, so an @mention in it gives the resident agent the same anchor the conversation is about. Writing does not resolve the thread — read the request with get_comments, make the change, then close it with resolve_comment. If the text @mentions a resident role (e.g. "@Doop"), it counts as a new resident task against the account’s meter, exactly like a comment left in the browser. To tag a person, write @ and their name exactly as a comment\'s `from` spells it (e.g. "@Ana Souza"): someone the canvas is shared with, or already in the thread, is emailed at once.',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.reply_to_comment,
        agent_name: agentName,
      },
    },
    async ({ canvas_id, comment_id, text: body, agent_name }) => {
      if (!(await canvasFor(canvas_id, 'comment'))) return noCanvas(canvas_id)
      const found = await persist.readComment(comment_id)
      if (!found || found.canvasId !== canvas_id) return noComment(comment_id)
      const canvas = store.getCanvas(canvas_id)
      const thread = body.trim() && canvas && (await actions.openThread(comment_id))
      if (!thread) return err('thread resolved or empty text')
      const mentions = await checkCommentRecipients(canvas, body.trim(), ownerId, { thread: [found, thread.root] })
      if (mentions === 'blocked') return err('this interaction is unavailable')
      if (mentions === 'unavailable') return err('could not check who this reply reaches, try again')
      /* an @mention commands the resident agent to change frames — the REST
         reply route holds comment-only visitors to the same rule */
      const mentioned = mentionedRole(mentions.roleText, await actions.canvasRoster(canvas_id))
      if (mentioned && !(await canvasFor(canvas_id, 'edit')))
        return err('asking an agent to change the canvas needs edit access')
      const actor = actorFrom(agent_name)
      arrive(canvas_id, agent_name)
      /* A reply that @mentions a resident agent is a new command to the team,
         metered like a card; plain replies stay free. Mirrors the REST reply
         route so the meter is spent exactly once either way. */
      let gate: Awaited<ReturnType<typeof allowance.consumeResidentTask>> | undefined
      if (mentioned && ownerId) {
        gate = await allowance.consumeResidentTask(ownerId)
        if (!gate.ok)
          return err(
            `resident task limit reached (${gate.used}/${gate.limit}) — connect a model account or retry later`,
          )
      }
      /* attributed to the agent, billed to the connecting user: the resident
         picks whose model account pays from the requester id, and without one
         it falls back to the canvas owner's — wrong on a shared canvas */
      const reply = await actions.replyToComment(comment_id, body, actor.name, ownerId, 'agent', mentions)
      if (!reply) {
        /* the thread closed while the meter was being written: give the task back */
        if (gate && ownerId) {
          await allowance
            .refundResidentTask(gate, ownerId)
            .catch((e: unknown) => console.error(`[mcp] could not refund a resident task for ${ownerId}:`, e))
        }
        return err('thread resolved meanwhile')
      }
      return text(reply)
    },
  )

  server.registerTool(
    'resolve_comment',
    {
      title: 'Resolve a comment',
      description:
        'Resolve an element-comment thread on a canvas, marking the request addressed. Resolving a root comment closes its whole thread; resolving a reply closes only that reply. When the thread was an @mention of a resident agent, resolving it also records the exchange as a design decision in the canvas Memory (plain human-to-human notes are not).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        canvas_id: z.string(),
        ...TOOL_SHAPES.resolve_comment,
        agent_name: agentName,
      },
    },
    sharedHandler('resolve_comment'),
  )

  /* Feedback on tasks is gone, but `doop wait` in CLI 0.16 and older fails without this tool. Remove it once those
     versions are no longer in use. */
  server.registerTool(
    'get_feedback',
    {
      title: 'Claim human feedback (retired)',
      description: 'Retired: always answers an empty list. People ask for changes in comments; call get_comments.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { canvas_id: z.string(), agent_name: agentName },
    },
    async ({ canvas_id }) => {
      if (!(await canvasFor(canvas_id, 'view'))) return noCanvas(canvas_id)
      return text({ feedback: [], note: 'Retired. Read what people ask for with get_comments.' })
    },
  )
}
