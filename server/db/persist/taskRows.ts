import { parseRunnerPick } from '../../../shared/agentRunner.ts'
import { parseCardScope } from '../../../shared/cardScope.ts'
import type { AgentTask, RepoCardKind, RepoCardPayload } from '../../../shared/types.ts'
import * as t from '../schema.ts'

/** A task (`AgentTask`) as its row, and back. */

/** The frame/element a prompt card was scoped to, or nothing when the row
 *  carries none or it no longer parses. */
function scopeField(scope: string | null): Pick<AgentTask, 'scope'> {
  if (!scope) return {}
  try {
    const parsed = parseCardScope(JSON.parse(scope))
    return parsed ? { scope: parsed } : {}
  } catch {
    return {}
  }
}

/** The connection a card was sent to, or nothing when the row carries none
 *  or it no longer parses (the card then runs on the Settings default). */
export function runnerField(runner: string | null): Pick<AgentTask, 'runner'> {
  if (!runner) return {}
  try {
    const parsed = parseRunnerPick(JSON.parse(runner))
    return parsed ? { runner: parsed } : {}
  } catch {
    return {}
  }
}

/** A structured card's kind + payload, or nothing when the row is a prompt
 *  card or its payload no longer parses (the card then reads as a plain one). */
export function repoCardFields(kind: string | null, payload: string | null): Pick<AgentTask, 'kind' | 'payload'> {
  if (!kind || !payload) return {}
  try {
    return { kind: kind as RepoCardKind, payload: JSON.parse(payload) as RepoCardPayload }
  } catch {
    return {}
  }
}

export function taskRow(canvasId: string, task: AgentTask): typeof t.tasks.$inferInsert {
  return {
    id: task.id,
    canvasId,
    agentName: task.agentName,
    agentKey: task.agentKey ?? null,
    owner: task.owner ?? null,
    color: task.color,
    status: task.status,
    startedAt: task.startedAt,
    runStartedAt: task.runStartedAt ?? null,
    endedAt: task.endedAt ?? null,
    auto: task.auto ?? false,
    progressDone: task.progress?.done ?? null,
    progressTotal: task.progress?.total ?? null,
    queuedBy: task.queuedBy ?? null,
    queuedByUserId: task.queuedByUserId ?? null,
    claimedAt: task.claimedAt ?? null,
    failedAt: task.failedAt ?? null,
    failureReason: task.failureReason ?? null,
    pipeline: task.pipeline?.join(',') ?? null,
    stage: task.stage ?? null,
    attachments: task.attachments?.join(',') ?? null,
    kind: task.kind ?? null,
    payload: task.payload ? JSON.stringify(task.payload) : null,
    scope: task.scope ? JSON.stringify(task.scope) : null,
    frameIds: task.frameIds?.join(',') ?? null,
    runner: task.runner ? JSON.stringify(task.runner) : null,
    reply: task.reply ?? null,
    ranOn: task.ranOn ?? null,
  }
}

export function taskFromRow(row: typeof t.tasks.$inferSelect): AgentTask {
  return {
    id: row.id,
    agentName: row.agentName,
    ...(row.agentKey != null ? { agentKey: row.agentKey } : {}),
    ...(row.owner != null ? { owner: row.owner } : {}),
    color: row.color,
    status: row.status,
    startedAt: row.startedAt,
    ...(row.runStartedAt != null ? { runStartedAt: row.runStartedAt } : {}),
    ...(row.endedAt != null ? { endedAt: row.endedAt } : {}),
    ...(row.auto ? { auto: true } : {}),
    ...(row.progressDone != null && row.progressTotal != null
      ? { progress: { done: row.progressDone, total: row.progressTotal } }
      : {}),
    ...(row.queuedBy != null ? { queuedBy: row.queuedBy } : {}),
    ...(row.queuedByUserId != null ? { queuedByUserId: row.queuedByUserId } : {}),
    ...(row.claimedAt != null ? { claimedAt: row.claimedAt } : {}),
    ...(row.failedAt != null ? { failedAt: row.failedAt } : {}),
    ...(row.failureReason != null ? { failureReason: row.failureReason } : {}),
    ...(row.pipeline ? { pipeline: row.pipeline.split(',').filter(Boolean) } : {}),
    ...(row.stage != null ? { stage: row.stage } : {}),
    ...(row.attachments ? { attachments: row.attachments.split(',').filter(Boolean) } : {}),
    ...repoCardFields(row.kind, row.payload),
    ...scopeField(row.scope),
    ...(row.frameIds ? { frameIds: row.frameIds.split(',').filter(Boolean) } : {}),
    ...runnerField(row.runner),
    ...(row.reply != null ? { reply: row.reply } : {}),
    ...(row.ranOn != null ? { ranOn: row.ranOn } : {}),
  }
}
