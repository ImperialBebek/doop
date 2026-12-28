import { flush, init, signal } from '@glassray/signals'
import type { AgentFeedbackCategory } from '../../shared/agentFeedback.ts'
import { env } from '../env.ts'

/**
 * Glassray — where the AI agents' work goes wrong, and why.
 *
 * Two kinds of signal, told apart by `source`. From users: what a person
 * does with what an agent made (deletes it, restores an earlier version,
 * writes back to it) — these decide what is worth investigating. From
 * agents: what an agent says about its own work (a tool that failed, a
 * report to the Doop team) — these explain why.
 *
 * Both are linked by the work item, which here is always the canvas, and by
 * the person. No key in the environment and every call quietly does
 * nothing, so nothing below needs a guard; `signal()` returns at once and
 * never throws, so nothing below awaits it either.
 */

export function signalsEnabled(): boolean {
  return !!env.GLASSRAY_API_KEY
}

init({
  apiKey: env.GLASSRAY_API_KEY ?? '',
  endpoint: env.GLASSRAY_ENDPOINT,
  // The SDK also puts failed tools' result text into trace status messages
  // and recent calls on reports. Keep the outcome without the error body.
  beforeSendSpan(span) {
    return span.status ? { ...span, status: { code: span.status.code } } : span
  },
  beforeSend(report) {
    const calls = report.context?.recent_tool_calls
    if (!Array.isArray(calls)) return report
    const recent = calls.map(({ tool, ok, ms, at }) => ({ tool, ok, ms, at }))
    return { ...report, context: { ...report.context, recent_tool_calls: recent } }
  },
})

/** How soon after an agent's change an edit or a delete still counts as a
 *  reaction to it. Longer and every later tidy-up of an old design would
 *  read as one. Undo, revert and restore have no window: choosing to throw
 *  away exactly what the agent did is a reaction whenever it happens. */
export const AGENT_WORK_FRESH_MS = 30 * 60_000

/** What a person wrote is the point of a signal, but a pasted brief is not:
 *  long enough for any real note, short of a whole document. */
const MAX_MESSAGE_CHARS = 2000

/** The well-known kinds this server sends; each one carries its own sentiment.
 *  A `correction` says the agent's work was wrong. Asking for something more
 *  ("now add a footer") is no reaction to the work, and is not sent. */
type UserReactionKind = 'deleted_agent_work' | 'revert' | 'correction'

/** A person reacting to work an agent did on a canvas. Call it server-side,
 *  after the change has gone through. */
export function userReaction(
  kind: UserReactionKind,
  input: {
    canvasId: string
    userId: string
    /** the person's own words, when the action carries any */
    message?: string
    /** how many things one action covered, when it covered more than one */
    value?: number
    /** names the reaction, so one sent twice (a reply whose run is retried) is stored once */
    id?: string
    context?: Record<string, unknown>
  },
): void {
  signal({
    ...(input.id ? { id: input.id } : {}),
    source: 'user',
    kind,
    work_item: { type: 'canvas', id: input.canvasId },
    refs: { user: input.userId },
    ...(input.message ? { message: input.message.slice(0, MAX_MESSAGE_CHARS) } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.context ? { context: input.context } : {}),
  })
}

/** Something an agent hit while working: a tool that failed, a report it
 *  filed itself. `message` says what was tried and what happened. */
/** `tool_failure` is a resident run's failed tool call; the rest are the
 *  categories agents pick themselves in report_issue and share_feedback. */
export type AgentSignalKind = 'tool_failure' | AgentFeedbackCategory

export function agentReport(input: {
  kind: AgentSignalKind
  message: string
  /** for a kind Glassray has no sentiment of its own for */
  sentiment?: 'negative' | 'neutral' | 'positive'
  tool?: string
  /** how many times it happened, when one signal stands for several */
  value?: number
  canvasId?: string
  userId?: string
  context?: Record<string, unknown>
}): void {
  signal({
    source: 'agent',
    kind: input.kind,
    message: input.message.slice(0, MAX_MESSAGE_CHARS),
    ...(input.sentiment ? { sentiment: input.sentiment } : {}),
    ...(input.tool ? { tool: input.tool } : {}),
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.canvasId ? { work_item: { type: 'canvas' as const, id: input.canvasId } } : {}),
    ...(input.userId ? { refs: { user: input.userId } } : {}),
    ...(input.context ? { context: input.context } : {}),
  })
}

/* One signal for one thing that happened. A person who selects forty frames
   and deletes them did one thing, though the browser sends forty requests;
   an agent whose tool fails six times in a retry loop hit one problem. Both
   are gathered here and sent once, with `value` saying how many. */

/** Deletes by one person on one canvas this close together are one sweep. */
export const DELETE_SWEEP_MS = 3_000
/** How many of a sweep's frames are named in the signal. */
const MAX_NAMED_FRAMES = 20

interface DeleteSweep {
  canvasId: string
  userId: string
  count: number
  frames: { id: string; name: string }[]
  timer: ReturnType<typeof setTimeout>
}
const deleteSweeps = new Map<string, DeleteSweep>()

function sendDeleteSweep(key: string): void {
  const sweep = deleteSweeps.get(key)
  if (!sweep) return
  deleteSweeps.delete(key)
  clearTimeout(sweep.timer)
  const [first] = sweep.frames
  if (!first) return
  userReaction('deleted_agent_work', {
    canvasId: sweep.canvasId,
    userId: sweep.userId,
    ...(sweep.count > 1 ? { value: sweep.count } : {}),
    context: sweep.count > 1 ? { frames: sweep.frames } : { frame: first.id, name: first.name },
  })
}

/** A person deleted a frame an agent had just made. Deletes that follow
 *  within DELETE_SWEEP_MS join it, and the lot goes out as one signal. */
export function deletedAgentWork(input: {
  canvasId: string
  userId: string
  frame: { id: string; name: string }
}): void {
  const key = JSON.stringify([input.userId, input.canvasId])
  const open = deleteSweeps.get(key)
  if (open) clearTimeout(open.timer)
  const frames = open?.frames ?? []
  if (frames.length < MAX_NAMED_FRAMES) frames.push(input.frame)
  const timer = setTimeout(() => sendDeleteSweep(key), DELETE_SWEEP_MS)
  timer.unref()
  deleteSweeps.set(key, {
    canvasId: input.canvasId,
    userId: input.userId,
    frames,
    count: (open?.count ?? 0) + 1,
    timer,
  })
}

/** Sends every sweep still gathering: for shutdown, and for tests. */
export function flushDeletedAgentWork(): void {
  for (const key of [...deleteSweeps.keys()]) sendDeleteSweep(key)
}

/** Before the process exits: sends the sweeps still gathering, then waits for
 *  every queued signal to leave. Never throws; the caller bounds how long it waits. */
export async function flushSignals(): Promise<void> {
  flushDeletedAgentWork()
  await flush().catch(() => {})
}

/** The same failure whatever it was about: the quoted text, ids and numbers
 *  taken out, so "no frame with id a1" and "no frame with id b2" are one. */
function failureShape(message: string): string {
  return message
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '"…"')
    .replace(/\b[\w-]*\d[\w-]*\b/g, '#')
    .slice(0, 200)
}

/** The tool failures of one agent run, sent as one signal per distinct
 *  failure when the run ends. Error text can echo prompts and provider
 *  responses, so use it only to group failures here. */
export class ToolFailures {
  private readonly seen = new Map<string, { tool: string; count: number }>()

  add(tool: string, message: string): void {
    const key = `${tool}:${failureShape(message)}`
    const known = this.seen.get(key)
    if (known) known.count += 1
    else this.seen.set(key, { tool, count: 1 })
  }

  send(about: { canvasId: string; userId?: string }): void {
    for (const failure of this.seen.values())
      agentReport({
        kind: 'tool_failure',
        tool: failure.tool,
        message: 'Resident tool failed',
        ...(failure.count > 1 ? { value: failure.count } : {}),
        canvasId: about.canvasId,
        ...(about.userId ? { userId: about.userId } : {}),
      })
    this.seen.clear()
  }
}
