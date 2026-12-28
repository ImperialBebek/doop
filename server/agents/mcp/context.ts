import { resolveAgentBrand } from '../../../shared/agentBrand.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { store } from '../../canvas/store.ts'
import type { SharedToolName } from '../agentToolShapes.ts'
import { sharedToolHandler } from '../sharedToolHandlers.ts'
import * as actions from '../../canvas/actions.ts'
import { canvasRole } from '../../workspaces/access.ts'
import { roleAllows, type CanvasRole } from '../../../shared/canvasRole.ts'
import { embedsPreview, previewToolMeta } from '../chatgptApp.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { text, type ToolContent, appendStatusNudge, err, attachPreview } from './responses.ts'
import { appendFeedback, appendFeedbackNotice } from './feedback.ts'

export const agentName = z
  .string()
  .describe(
    'Your display name, shown live to everyone on the canvas (e.g. "Claude", "Codex"). Reuse the SAME name on every call so your work is attributed consistently.',
  )

/** An outside agent's identity (shared/agentIdentity.ts): its account and
 *  the name it goes by, hashed so it can be shown and stored. Two people's
 *  agents sharing a name are two agents.
 *
 *  Not the MCP session: clients start sessions far more often than an agent
 *  starts work (Codex and other OpenAI clients one per tool call, Claude Code
 *  in bursts), so a session-scoped key would split one agent into many. One
 *  person's two agents of one name are therefore one agent. */
export function mcpAgentKey(ownerId: string | undefined, name: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([ownerId ?? '', name]))
    .digest('base64url')
  return `mcp:${digest.slice(0, 22)}`
}

export type ToolContext = ReturnType<typeof createToolContext>

export function createToolContext(owner?: string, ownerId?: string, clientName?: string) {
  const actorFrom = (agent_name?: string) => {
    const actor = actions.resolveActor({
      name: agent_name,
      kind: 'agent',
      owner,
      brand: resolveAgentBrand(clientName, agent_name),
    })
    return { ...actor, agentKey: mcpAgentKey(ownerId, actor.name) }
  }

  /* Canvas access for agents mirrors the web UI: the OAuth user's id runs
     through the same canvasRole gate as browser sessions, so an agent
     connected by someone holding a view or comment link reads but cannot
     write. Every tool that takes a canvas or frame id resolves it through
     these, naming the role it needs: 'view' to read, 'comment' for comment
     threads, 'edit' for everything that changes the canvas. */
  /* Each gate reads the role from the database; what it read is kept, so the tool's feedback and
     notes go by what its own gate decided without reading again. */
  const roles = new Map<string, CanvasRole | null>()
  const roleOn = async (canvasId: string) => {
    const c = store.getCanvas(canvasId)
    const role = c ? await canvasRole(ownerId, c) : null
    roles.set(canvasId, role)
    return role
  }
  /** the role this request already read for the canvas; none until its gate ran */
  const knownRole = (canvasId: string) => roles.get(canvasId) ?? null
  const canvasFor = async (canvasId: string, need: CanvasRole) =>
    roleAllows(await roleOn(canvasId), need) ? store.getCanvas(canvasId) : undefined
  const frameFor = async (frameId: string, need: CanvasRole) => {
    const f = store.getFrame(frameId)
    return f && (await canvasFor(f.canvasId, need)) ? store.getFrame(frameId) : undefined
  }
  /* a canvas the account can read but not change says so, instead of
     claiming the canvas is not there */
  const readOnlyNote = (canvasId: string | undefined) => {
    const role = canvasId ? knownRole(canvasId) : null
    return role ? ` with the access this task needs — this account can only ${role} on that canvas` : ''
  }
  const noCanvas = (id: string) => err(`no canvas with id ${id} accessible to this account${readOnlyNote(id)}`)
  const noFrame = (id: string) =>
    err(`no frame with id ${id} accessible to this account${readOnlyNote(store.getFrame(id)?.canvasId)}`)

  /* Feedback is claimed, and set_status nudged, only for agents that may
     act on it: claiming assigns a human's request to this agent, which a
     read-only agent could never carry out. */
  const withFeedback = async <T extends ToolContent>(result: T, canvasId: string, actor?: Actor): Promise<T> =>
    roleAllows(knownRole(canvasId), 'edit') ? appendFeedback(result, canvasId, actor) : result
  const withFeedbackNotice = async <T extends ToolContent>(result: T, canvasId: string, actor?: Actor): Promise<T> =>
    roleAllows(knownRole(canvasId), 'edit')
      ? appendRepoCardsNotice(await appendFeedbackNotice(result, canvasId, actor), canvasId)
      : result
  /* repo import cards this account queued for its own agent (no Doop Agent plan) */
  const appendRepoCardsNotice = async <T extends ToolContent>(result: T, canvasId: string): Promise<T> => {
    const mine = await actions.waitingOutsideCards(canvasId, ownerId)
    if (!mine.length) return result
    const repos = [...new Set(mine.map((c) => c.payload?.repo))].join(', ')
    result.content.push({
      type: 'text' as const,
      text: `REPO IMPORT — ${mine.length} card${mine.length === 1 ? '' : 's'} from ${repos} queued for you on this canvas (your person imported a GitHub repo and asked you to build it). Call take_repo_cards({ canvas_id, agent_name }) to take and build them.`,
    })
    return result
  }
  const withStatusNudge = async <T extends ToolContent>(result: T, canvasId: string, actor?: Actor): Promise<T> =>
    roleAllows(knownRole(canvasId), 'edit') ? appendStatusNudge(result, canvasId, actor) : result

  /* Reads count as arrival: presence (and with it every "your agent is
     connected" confirmation in the UI) must appear on an agent's FIRST
     canvas-scoped call, not only once it mutates something. */
  const arrive = (canvasId: string, agent_name?: string) => {
    if (agent_name) actions.heartbeatAgent(canvasId, actorFrom(agent_name))
  }

  /** A tool's shared handler (server/agents/sharedToolHandlers.ts) behind what MCP does around any call: the account's
   *  access to the canvas, the agent's presence, and the feedback waiting for it. */
  const sharedHandler = (name: SharedToolName) => {
    const handler = sharedToolHandler(name)
    if (!handler) throw new Error(`${name} has no shared handler`)
    return async (args: { canvas_id: string; agent_name?: string } & Record<string, unknown>) => {
      const canvas = await canvasFor(args.canvas_id, handler.access)
      if (!canvas) return noCanvas(args.canvas_id)
      arrive(args.canvas_id, args.agent_name)
      const actor = actorFrom(args.agent_name)
      const outcome = await handler.run(args, { canvas, actor, userId: ownerId, surface: 'mcp' })
      if (!outcome.ok) return err(outcome.error)
      return handler.access === 'view'
        ? await withFeedbackNotice(text(outcome.data), canvas.id, args.agent_name ? actor : undefined)
        : await withFeedback(text(outcome.data), canvas.id, actor)
    }
  }

  /* only for a client that shows the card inside the conversation (embedsPreview) */
  const embedsCard = embedsPreview(clientName)
  const previewMeta = (invoking: string, invoked: string) =>
    embedsCard ? previewToolMeta(invoking, invoked) : undefined
  const withPreview = <T extends { content: unknown[] }>(
    result: T,
    canvasId: string,
    frames: Frame[],
    mode?: 'image' | 'link',
  ) => (embedsCard ? attachPreview(result, canvasId, frames, mode) : result)

  return {
    owner,
    ownerId,
    clientName,
    actorFrom,
    roleOn,
    canvasFor,
    frameFor,
    noCanvas,
    noFrame,
    withFeedback,
    withFeedbackNotice,
    withStatusNudge,
    arrive,
    sharedHandler,
    previewMeta,
    embedsCard,
    withPreview,
  }
}
