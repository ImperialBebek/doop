import { Router } from 'express'
import { AGENT_ROLES, DEFAULT_ROLE_ID } from '../../../shared/agents.ts'
import type { AgentScope } from '../../../shared/customAgents.ts'
import { refuse, routesOn } from '../../http/apiRoute.ts'
import { library } from '../../http/middleware/gates.ts'
import {
  createCustomAgent,
  deleteCustomAgent,
  listBuiltInAgents,
  listCustomAgents,
  resetBuiltInAgent,
  updateBuiltInAgent,
  updateCustomAgent,
} from '../customAgents.ts'
import { broadcastCustomAgents } from '../../canvas/actions.ts'
import { detached } from '../../db/writes/journal.ts'
import { reportError } from '../../ops/errorReports.ts'
import { captureFeature } from '../../ops/featureEvents.ts'

/** /api/agents: the custom agents Settings and Workspace manage, and under
 *  /api/agents/builtin the same team's changes to the built-in agents. `?workspace=`
 *  names a workspace's (members only); without it they are the signed-in
 *  person's own, used on their personal canvases. The /api session gate
 *  upstream means impersonating admins can look but not change anything. */
export const customAgentsRouter = Router()
const on = routesOn(customAgentsRouter, '/api/agents')

/** At once: the change is stored already, whatever becomes of the request. */
function announce(scope: AgentScope, userId: string) {
  detached(() => broadcastCustomAgents('workspaceId' in scope ? scope : { ownerId: userId })).catch((error: unknown) =>
    reportError(error, { where: 'agents.announce' }),
  )
}

on('GET /api/agents', library, ({ scope, user }) => listCustomAgents(scope, user.id))

on('POST /api/agents', library, async ({ scope, user, body }) => {
  const agent = await createCustomAgent(scope, user.id, body)
  announce(scope, user.id)
  captureFeature(user.id, 'custom_agent_created', 'ui', {
    scope: 'workspaceId' in scope ? 'workspace' : 'personal',
    reviewer: body.reviewer,
  })
  return agent
})

on('PATCH /api/agents/:handle', library, async ({ scope, user, params, body }) => {
  const agent = await updateCustomAgent(scope, user.id, params.handle, body)
  if (!agent) return refuse(404, 'agent not found')
  announce(scope, user.id)
  return agent
})

on('DELETE /api/agents/:handle', library, async ({ scope, user, params }) => {
  if (!(await deleteCustomAgent(scope, user.id, params.handle))) return refuse(404, 'agent not found')
  announce(scope, user.id)
  return { ok: true }
})

on('GET /api/agents/builtin', library, ({ scope, user }) => listBuiltInAgents(scope, user.id))

on('PATCH /api/agents/builtin/:id', library, async ({ scope, user, params: { id }, body }) => {
  if (!AGENT_ROLES.some((role) => role.id === id)) return refuse(400, 'no such built-in agent')
  /* everything addressed to no one, and to an agent that is off, goes to it */
  if (body.disabled && id === DEFAULT_ROLE_ID)
    return refuse(400, 'Doop is the default agent and stays on: work addressed to no one goes to it')
  const agent = await updateBuiltInAgent(scope, user.id, id, body)
  if (!agent) return refuse(404, 'agent not found')
  announce(scope, user.id)
  if (body.disabled !== undefined)
    captureFeature(user.id, 'builtin_agent_toggled', 'ui', { role: id, enabled: !body.disabled })
  return agent
})

on('DELETE /api/agents/builtin/:id', library, async ({ scope, user, params }) => {
  const agent = await resetBuiltInAgent(scope, user.id, params.id)
  if (!agent) return refuse(404, 'agent not found')
  announce(scope, user.id)
  return agent
})
