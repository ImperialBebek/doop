import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTask } from '../shared/types'
import { isAgentsTask } from '../shared/agentIdentity'

/* Tasks mirror into Postgres and broadcast; these tests read the log itself. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const { mcpAgentKey } = await import('../server/agents/mcp.ts')

/**
 * Two outside agents may go by one name: two people's Claude Code on a shared
 * canvas. Each is its own agent: its own presence, its own tasks, which
 * another agent's status or disconnect never ends. shared/agentIdentity.ts
 */

let canvasId: string
let touched: { name: string; agentKey?: string }[]

beforeEach(() => {
  touched = []
  actions.wire(
    () => {},
    (_canvasId, agent) => touched.push({ name: agent.name, agentKey: agent.agentKey }),
  )
  canvasId = store.createCanvas('identity', 'kevin').id
})

const claude = (agentKey: string, owner: string) => ({
  ...actions.resolveActor({ name: 'Claude', kind: 'agent', owner }),
  agentKey,
})
const open = async (key: string) => (await persist.readTasks(canvasId)).filter((t) => t.agentKey === key && !t.endedAt)

describe('mcpAgentKey', () => {
  it('is one agent only when account and name both match', () => {
    const key = mcpAgentKey('user-a', 'Claude')
    expect(mcpAgentKey('user-a', 'Claude')).toBe(key)
    expect(mcpAgentKey('user-b', 'Claude')).not.toBe(key)
    expect(mcpAgentKey('user-a', 'Codex')).not.toBe(key)
    expect(mcpAgentKey(undefined, 'Claude')).not.toBe(key)
  })

  it('names nobody: an opaque, short id', () => {
    const key = mcpAgentKey('user-a', 'Claude')
    expect(key).toMatch(/^mcp:[\w-]{22}$/)
    expect(key).not.toContain('user-a')
  })
})

describe('tasks of agents sharing a name', () => {
  it('one agent posting a status leaves the other one’s task open', async () => {
    const ana = claude('mcp:ana', 'Ana')
    const ben = claude('mcp:ben', 'Ben')
    await actions.setAgentStatus(canvasId, ana, 'Drawing the hero')
    await actions.setAgentStatus(canvasId, ben, 'Writing the pricing page')
    await actions.setAgentStatus(canvasId, ana, 'Reviewing the hero')

    expect((await open('mcp:ana')).map((t) => t.status)).toEqual(['Reviewing the hero'])
    expect((await open('mcp:ben')).map((t) => t.status)).toEqual(['Writing the pricing page'])
    expect(touched.map((t) => t.agentKey)).toEqual(['mcp:ana', 'mcp:ben', 'mcp:ana'])
  })

  it('one agent going away ends only its own tasks', async () => {
    const ana = claude('mcp:ana', 'Ana')
    const ben = claude('mcp:ben', 'Ben')
    await actions.setAgentStatus(canvasId, ana, 'Drawing the hero')
    await actions.setAgentStatus(canvasId, ben, 'Writing the pricing page')

    await actions.endAgentTasks(canvasId, ana)

    expect(await open('mcp:ana')).toEqual([])
    expect((await open('mcp:ben')).map((t) => t.status)).toEqual(['Writing the pricing page'])
  })

  it('an outside agent named like a resident role leaves the role’s work alone', async () => {
    const resident = actions.resolveActor({ name: 'Doop', kind: 'agent' })
    const outside = { ...resident, agentKey: 'mcp:outsider' }
    await actions.setAgentStatus(canvasId, resident, 'Polishing the nav')
    await actions.endAgentTasks(canvasId, outside)
    expect((await persist.readTasks(canvasId)).filter((t) => !t.endedAt && !t.agentKey)).toHaveLength(1)
  })
})

describe('isAgentsTask', () => {
  const task = (fields: Partial<AgentTask>) => ({ agentName: 'Claude', ...fields })

  it('matches by key where the task has one, else by name', () => {
    expect(isAgentsTask(task({ agentKey: 'mcp:a' }), { name: 'Claude', agentKey: 'mcp:a' })).toBe(true)
    expect(isAgentsTask(task({ agentKey: 'mcp:a' }), { name: 'Claude', agentKey: 'mcp:b' })).toBe(false)
    expect(isAgentsTask(task({ agentKey: 'mcp:a' }), { name: 'Claude' })).toBe(false)
    expect(isAgentsTask(task({}), { name: 'Claude' })).toBe(true)
  })

  it('never matches an unclaimed card', () => {
    expect(isAgentsTask({ agentName: '' }, { name: '' })).toBe(false)
  })
})
