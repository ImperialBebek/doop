import type { AgentTask, DesignDecision, MemoryProposal, TaskFeedback } from '../../../shared/types.ts'
import { memoryLogsGate, evictMemoryLogs, hydrateMemoryLogs } from './memory.ts'
import { tasksGate, evictTasks, hydrateTaskLogs } from './taskLog.ts'

/** A test's fixture: these canvases' whole logs, as if read. Nothing is read at boot: a canvas's
 *  tasks, feedback, decisions and proposals are read when it opens (`logsKeeper`). */
export function hydrateLogs(data: {
  tasks?: Map<string, AgentTask[]>
  feedback?: Map<string, TaskFeedback[]>
  decisions?: Map<string, DesignDecision[]>
  proposals?: Map<string, MemoryProposal[]>
}) {
  const now = Date.now()
  hydrateTaskLogs(data, now)
  hydrateMemoryLogs(data, now)
}

/** Wired by server/bootstrap.ts: a canvas's tasks, feedback, decisions and proposals are read with its
 *  content and let go with it (store.keepPerCanvas). */
export const logsKeeper = {
  load(canvasId: string): Promise<void> | undefined {
    const tasksRead = tasksGate(canvasId)
    const logsRead = memoryLogsGate(canvasId)
    if (!tasksRead || !logsRead) return tasksRead ?? logsRead
    return Promise.all([tasksRead, logsRead]).then(() => undefined)
  },
  evict(idle: (canvasId: string, usedAt: number) => boolean) {
    evictTasks(idle)
    evictMemoryLogs(idle)
  },
}
