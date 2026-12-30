import { store } from '../store.ts'
import { DEFAULT_ROLE_ID, DEFAULT_ROLE_NAME, roleByAgentName, roleName, type Roster } from '../../../shared/agents.ts'
import { rosterFor } from '../../workspaces/customAgents.ts'
import type { AgentTask } from '../../../shared/types.ts'

/* ------------------------------------------------------------------ */
/* Agent routing: a card carries an ordered pipeline of roles and       */
/* is only ever visible to the role at its current stage. Comments and  */
/* element comments carry a target agent instead. Untargeted work stays */
/* open to anyone — that's what outside MCP agents pick up.             */
/* ------------------------------------------------------------------ */

/** The pipeline of a card, tolerating cards queued before pipelines existed. */
export function pipelineOf(task: AgentTask): string[] {
  return task.pipeline?.length ? task.pipeline : [DEFAULT_ROLE_ID]
}

/** The roster a canvas's work is addressed with: the built-in team plus its
 *  custom agents. */
export function canvasRoster(canvasId: string): Promise<Roster> {
  return rosterFor(store.getCanvas(canvasId))
}

/** The resident agent a comment or reply is for, by the name it was addressed
 *  to: that agent while the canvas still has it, else the default agent (a
 *  custom agent deleted with work still waiting on it). Unset stays unset. */
export function addressee(target: string | undefined, roster: Roster): string | undefined {
  if (!target) return undefined
  return roleByAgentName(target, roster)?.name ?? DEFAULT_ROLE_NAME
}

/** The agent whose turn it is on this card. */
export function stageAgent(task: AgentTask, roster: Roster): string {
  const pipeline = pipelineOf(task)
  return roleName(pipeline[Math.min(task.stage ?? 0, pipeline.length - 1)], roster)
}
