import { randomBytes, randomUUID } from 'node:crypto'
import type Anthropic from '@anthropic-ai/sdk'
import {
  CLI_AGENT_NAMES,
  type LocalAgentJob,
  type LocalAgentKind,
  type LocalAgentResult,
} from '../../shared/localAgent.ts'

export interface LocalHarnessRequest {
  canvasId: string
  prompt: string
  system: string
  tools: Anthropic.Tool[]
  maxTurns: number
  /** Stops this canvas run without canceling other work for the account. */
  isCanceled?: () => boolean
  /** fires when the run's work is stopped, so the run ends now rather than
   *  on the next expiry sweep */
  signal?: AbortSignal
  execute: (block: Anthropic.ToolUseBlockParam) => Promise<Anthropic.ToolResultBlockParam>
}

interface Run {
  userId: string
  deviceId?: string
  job: LocalAgentJob
  request: LocalHarnessRequest
  lastSeen: number
  startedAt: number
  closing: boolean
  tail: Promise<unknown>
  resolve: (result: LocalAgentResult) => void
}

/** What a run is started with: which of the desktop's agents carries it out
 *  (Claude Code unless said), and the model and effort it is given. */
export interface LocalRunSpec {
  agent?: LocalAgentKind
  model: string
  effort?: LocalAgentJob['effort']
}

/** What a desktop that names no agents can run: every page before CLI agents. */
const CLAUDE_ONLY: readonly LocalAgentKind[] = ['claude']

const agentOf = (job: LocalAgentJob): LocalAgentKind => job.agent ?? 'claude'

/** A single server process owns each live canvas sweep, as with resident.ts.
 * Tokens expire with the run. No Claude or provider credentials pass through this relay. */
export class LocalAgentRuns {
  private runs = new Map<string, Run>()
  private devices = new Map<string, { id: string; at: number; agents: readonly LocalAgentKind[] }>()

  /** Whether the person's desktop is polling now and can run this agent
   *  there (it is installed and connected on that computer). */
  online(userId: string, agent: LocalAgentKind = 'claude', now = Date.now()) {
    const device = this.devices.get(userId)
    return !!device && now - device.at < 30_000 && device.agents.includes(agent)
  }

  /** The desktop is polling, whatever it can run. */
  private present(userId: string, now: number) {
    return now - (this.devices.get(userId)?.at ?? 0) < 30_000
  }

  /** One device per account answers polls. Another is kept out only while the
   *  current one is online and running a job, which it must not lose. An idle
   *  one gives way at once: a reloaded page polls under a new id, and a task
   *  queued meanwhile would otherwise sit unclaimable until the old id went
   *  offline and the sweep ended it as disconnected. */
  poll(
    userId: string,
    deviceId: string,
    now = Date.now(),
    agents: readonly LocalAgentKind[] = CLAUDE_ONLY,
  ): LocalAgentJob | null {
    const device = this.devices.get(userId)
    if (device && device.id !== deviceId && this.present(userId, now) && this.running(userId, device.id)) return null
    this.devices.set(userId, { id: deviceId, at: now, agents })
    /* a run this device already has, else the oldest one it can carry out */
    const open = [...this.runs.values()].filter((r) => r.userId === userId && !r.closing && !r.request.isCanceled?.())
    const run =
      open.find((r) => r.deviceId === deviceId) ?? open.find((r) => !r.deviceId && agents.includes(agentOf(r.job)))
    if (!run) return null
    run.deviceId = deviceId
    run.lastSeen = now
    return run.job
  }

  private running(userId: string, deviceId: string) {
    return [...this.runs.values()].some((r) => r.userId === userId && r.deviceId === deviceId)
  }

  start(
    userId: string,
    { agent, model, effort }: LocalRunSpec,
    request: LocalHarnessRequest,
  ): Promise<LocalAgentResult> {
    // Match the desktop runners' UTF-8 byte limit before sending the job to the device.
    if (Buffer.byteLength(request.prompt) + Buffer.byteLength(request.system) > 1_000_000)
      return Promise.resolve({
        success: false,
        fromDoop: true,
        text: 'Doop could not start this request. The request and its canvas context exceed the desktop limit of 1 MB.',
      })
    const id = randomUUID()
    return new Promise((resolve) => {
      const run: Run = {
        userId,
        request,
        resolve,
        lastSeen: Date.now(),
        startedAt: Date.now(),
        closing: false,
        tail: Promise.resolve(),
        job: {
          id,
          ...(agent && agent !== 'claude' ? { agent } : {}),
          token: randomBytes(32).toString('hex'),
          model,
          ...(effort ? { effort } : {}),
          prompt: request.prompt,
          system: request.system,
          maxTurns: request.maxTurns,
        },
      }
      this.runs.set(id, run)
      request.signal?.addEventListener(
        'abort',
        () => void this.close(run, { success: false, text: 'Task stopped.', fromDoop: true }),
        {
          once: true,
        },
      )
    })
  }

  authorized(id: string, token: string): Run | undefined {
    const run = this.runs.get(id)
    return run && !run.closing && !run.request.isCanceled?.() && run.deviceId && token === run.job.token
      ? run
      : undefined
  }

  async execute(id: string, token: string, name: string, input: Record<string, unknown>) {
    const run = this.authorized(id, token)
    if (!run || !run.request.tools.some((tool) => tool.name === name)) throw new Error('Run or tool unavailable')
    const result = run.tail.then(() => {
      if (run.closing || run.request.isCanceled?.()) throw new Error('Run ended')
      return run.request.execute({ type: 'tool_use', id: randomUUID(), name, input })
    })
    run.tail = result.catch(() => {})
    return result
  }

  async finish(id: string, userId: string, deviceId: string, result: LocalAgentResult) {
    const run = this.runs.get(id)
    if (!run || run.userId !== userId || run.deviceId !== deviceId || run.closing) return false
    await this.close(run, shellResult(result))
    return true
  }

  private async close(run: Run, result: LocalAgentResult) {
    if (run.closing) return
    run.closing = true
    await run.tail
    this.runs.delete(run.job.id)
    run.resolve(result)
  }

  /** Ends the person's runs: all of them, the desktop forgotten until it
   *  polls again, or one agent's, which leaves the desktop's other work alone
   *  and only stops counting that agent as online there. */
  async cancel(userId: string, agent?: LocalAgentKind) {
    const device = this.devices.get(userId)
    if (!agent) this.devices.delete(userId)
    else if (device) this.devices.set(userId, { ...device, agents: device.agents.filter((a) => a !== agent) })
    await Promise.all(
      [...this.runs.values()]
        .filter((r) => r.userId === userId && !r.closing && (!agent || agentOf(r.job) === agent))
        .map((r) => this.close(r, { success: false, text: `Local ${agentName(r.job)} run stopped.`, fromDoop: true })),
    )
  }

  async expire(now = Date.now()) {
    await Promise.all(
      [...this.runs.values()]
        .filter((r) => !r.closing && (r.request.isCanceled?.() || this.away(r, now) || now - r.startedAt > 30 * 60_000))
        .map((r) => this.close(r, expiry(r, this.away(r, now)))),
    )
    for (const [userId, device] of this.devices) if (now - device.at > 60_000) this.devices.delete(userId)
  }

  /** The desktop carrying a run out stopped polling, or no desktop that could
   *  carry it out is polling. */
  private away(run: Run, now: number) {
    return run.deviceId ? now - run.lastSeen > 45_000 : !this.online(run.userId, agentOf(run.job), now)
  }
}

function agentName(job: LocalAgentJob): string {
  const agent = agentOf(job)
  return agent === 'claude' ? 'Claude' : CLI_AGENT_NAMES[agent]
}

/** Why an expired run ended. A run past its 30 minutes reached its limit and
 *  is judged by its work, like any run a limit stopped. */
function expiry(run: Run, away: boolean): LocalAgentResult {
  if (run.request.isCanceled?.()) return { success: false, text: 'Task stopped.', fromDoop: true }
  if (away) return { success: false, text: 'Desktop disconnected. Retry the task.', fromDoop: true }
  return { success: false, text: 'The run reached its 30-minute limit.', fromDoop: true, limitReached: true }
}

/** What older desktop shells send when Claude Code's result has no text: they
 *  read only `result`, which an `error_*` run leaves out. */
const NO_RESULT_TEXT = 'Claude did not complete the task. Check your login and usage limits, then retry.'

/** A desktop shell from before the model aliases refuses them with a bare
 *  "Invalid model"; say what the person can do about it. A shell from before
 *  `limitReached` reports a run stopped at its turn limit only as the text it
 *  falls back to, which the other `error_*` endings (rare) share; it is taken
 *  as the turn limit, so delivered work is judged rather than called a crash. */
export function shellResult(result: LocalAgentResult): LocalAgentResult {
  if (result.success) return result
  if (/^invalid model$/i.test(result.text.trim()))
    return {
      success: false,
      text: 'The Doop desktop app on this device is too old for that model. Update it, or pick a pinned model id in Settings.',
      fromDoop: true,
    }
  if (result.limitReached === undefined && result.text.trim() === NO_RESULT_TEXT)
    return { ...result, limitReached: true }
  return result
}

export const localAgentRuns = new LocalAgentRuns()

let cleanup: NodeJS.Timeout | undefined

export function startLocalAgentExpiry(): void {
  cleanup ??= setInterval(() => {
    void localAgentRuns.expire()
  }, 5_000).unref()
}
