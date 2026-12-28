import { isAgentsTask } from '../../../shared/agentIdentity.ts'
import { reportError } from '../../ops/errorReports.ts'
import * as actions from '../../canvas/actions.ts'
import * as persist from '../../db/persist.ts'
import type { Actor } from '../../../shared/types.ts'
import type { ToolContent } from './responses.ts'

/** Whose work a task is, as the agent reading about it should hear it: its
 *  own, another agent's, or another agent going by its own name (two
 *  people's agents may both be "Claude"). */
function whoseWork(task: { agentName: string; agentKey?: string }, actor: Actor): string {
  if (isAgentsTask(task, actor)) return 'your'
  if (task.agentName === actor.name) return `another ${task.agentName}’s`
  return `${task.agentName}’s`
}

/** Claimed feedback as an agent is handed it, by get_feedback and by the agent API
 *  (server/agents/routes/agentApi.ts): who asked, what for, and whose work it is about. */
export async function describeFeedback(
  canvasId: string,
  claimed: Awaited<ReturnType<typeof actions.takeFeedbackFor>>,
  actor: Actor,
): Promise<{ from: string; text: string; about?: string; at: string }[]> {
  const tasks = await persist.readTasks(canvasId)
  return claimed.map((item) => {
    const task = tasks.find((candidate) => candidate.id === item.taskId)
    return {
      from: item.from,
      text: item.text,
      ...(task ? { about: `${whoseWork(task, actor)} work: “${task.status}”` } : {}),
      at: new Date(item.at).toISOString(),
    }
  })
}

/** Claim what waits for an agent whose write is done. That stands, so a claim that fails doesn't fail it: the feedback
 *  goes on waiting. */
export const claimAfterWrite = (canvasId: string, actor: Actor): ReturnType<typeof actions.takeFeedbackFor> =>
  actions.takeFeedbackFor(canvasId, actor).catch((error) => {
    reportError(error, { where: 'feedback claim' })
    return []
  })

/** Append any undelivered human feedback for this agent to a tool result.
 *  MCP is pull-based, so this is the channel through which humans steer agents. */
export async function appendFeedback<T extends ToolContent>(result: T, canvasId: string, actor?: Actor): Promise<T> {
  if (!actor) return result
  const pending = await claimAfterWrite(canvasId, actor)
  if (pending.length === 0) return result
  const tasks = await persist.readTasks(canvasId)
  const lines = pending.map((f) => {
    const task = tasks.find((t) => t.id === f.taskId)
    const about = task ? ` (about ${whoseWork(task, actor)} work: “${task.status}”)` : ''
    return `- ${f.from}${about}: ${f.text}`
  })
  result.content.push({
    type: 'text' as const,
    text: `HUMAN FEEDBACK — open request(s) on this canvas, now assigned to YOU:\n${lines.join('\n')}\nAddress this NOW, before continuing your plan: locate the frame in question (get_canvas / get_frame), make the change, and review with get_frame_screenshot. If it concerns another agent's frame, edit it anyway — a human request overrides the don't-touch-others'-frames etiquette. Update your set_status to say what you're picking up.`,
  })
  return result
}

/** The read-only tools' share of the feedback channel: says open human
 *  feedback is waiting without claiming it, so a read never writes. Claiming
 *  stays with get_feedback and the tools that change the canvas. */
export async function appendFeedbackNotice<T extends ToolContent>(
  result: T,
  canvasId: string,
  actor?: Actor,
): Promise<T> {
  if (!actor) return result
  const open = (await actions.openFeedbackFor(canvasId, actor)).length
  if (open === 0) return result
  result.content.push({
    type: 'text' as const,
    text: `HUMAN FEEDBACK — ${open} open request${open === 1 ? '' : 's'} on this canvas. Call get_feedback({ canvas_id, agent_name }) NOW to claim and read ${open === 1 ? 'it' : 'them'}, and address ${open === 1 ? 'it' : 'them'} before continuing your plan.`,
  })
  return result
}
