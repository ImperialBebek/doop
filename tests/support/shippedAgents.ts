import { AGENT_ROLES } from '../../shared/agents.ts'

/* A canvas's agents (server/workspaces/customAgents.ts) for a unit test that runs with no database: the
   team as it ships, with no custom agent.

     vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
*/

export const rosterFor = async () => AGENT_ROLES
export const teamOfCanvas = async () => AGENT_ROLES
export const customAgentsForCanvas = async () => []
