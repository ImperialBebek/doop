/** Two MCP agents can share a display name on the same canvas. */
export function agentKeyOf(agent: { name: string; agentKey?: string }): string {
  return agent.agentKey ?? agent.name
}

/** The identity of the agent a task belongs to (empty for an unclaimed card). */
export function taskAgentKey(task: { agentName: string; agentKey?: string }): string {
  return task.agentKey ?? task.agentName
}

/** True when the task is the work of that agent. */
export function isAgentsTask(
  task: { agentName: string; agentKey?: string },
  agent: { name: string; agentKey?: string },
): boolean {
  return !!task.agentName && taskAgentKey(task) === agentKeyOf(agent)
}
