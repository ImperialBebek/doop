import { beforeEach, expect, it, vi } from 'vitest'
import type { AgentTask } from '../shared/types.ts'
import type { AgentTurnRequest } from '../server/models/agentModel.ts'

/* The resident agent reads PostHog with the requester's connection, whoever
   pays for the model: a free-tier run (no model account of the requester's)
   still gets the tools when the requester connected PostHog. */
const mocks = vi.hoisted(() => ({ pickModel: vi.fn(), getConnection: vi.fn() }))

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/models/agentModel.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/models/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))
/* a server with a free tier: its key pays for runs of people without an account */
vi.mock('../server/workspaces/allowance.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/workspaces/allowance.ts')>()),
  RESIDENT_TASK_LIMIT: 100,
}))
vi.mock('../server/integrations/posthog/connection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/posthog/connection.ts')>()),
  getConnection: mocks.getConnection,
}))

vi.mock('../server/integrations/posthog/insights.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/posthog/insights.ts')>()),
  topPages: async () => [{ url: 'https://shop.example/' }],
  pageInsights: async () => ({ page: 'https://shop.example/', traffic: { pageviews: 42 } }),
}))

const actions = await import('../server/canvas/actions.ts')
const resident = await import('../server/agents/resident.ts')

let n = 0

function card(userId: string): AgentTask {
  return {
    id: `c${++n}`,
    agentName: '',
    color: '#000',
    status: 'redesign the pricing page',
    startedAt: 1000,
    queuedBy: 'Ann',
    queuedByUserId: userId,
    stage: 0,
  }
}

/** Queue one card for `userId` and resolve with the tool names the model is offered. */
async function toolsOffered(canvasId: string, userId: string): Promise<string[]> {
  actions.hydrateLogs({
    tasks: new Map([[canvasId, [card(userId)]]]),
    feedback: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
  let offered: string[] | undefined
  const run = vi.fn(async (req: AgentTurnRequest) => {
    offered = (req.tools ?? []).map((tool) => tool.name)
    throw new Error('stop after the first turn')
  })
  /* the server's key pays: no userId on the model */
  mocks.pickModel.mockResolvedValue({ provider: 'anthropic', label: 'Free tier', run })
  resident.onFeedback(canvasId)
  await vi.waitFor(() => expect(offered).toBeDefined())
  return offered!
}

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  mocks.pickModel.mockReset()
  mocks.getConnection.mockReset()
  mocks.getConnection.mockImplementation(async (userId: string) =>
    userId === 'ann'
      ? { apiBase: 'https://us.posthog.com', apiKey: 'phx_x', projectId: '1', projectName: 'Shop' }
      : undefined,
  )
})

it('offers PostHog to a free-tier run when the requester connected it', async () => {
  const tools = await toolsOffered('canvas-posthog-ann', 'ann')
  expect(tools).toEqual(expect.arrayContaining(['get_page_insights', 'list_posthog_pages']))
  expect(mocks.getConnection).toHaveBeenCalledWith('ann')
})

it('leaves the tools out when the requester has no connection', async () => {
  const tools = await toolsOffered('canvas-posthog-bob', 'bob')
  expect(tools).not.toContain('get_page_insights')
  expect(tools).not.toContain('list_posthog_pages')
  expect(tools).toContain('screenshot_frame')
})

it('can answer a review without editing after reading PostHog', async () => {
  const state = resident.newRunState({ requesterId: 'ann', noChange: {} })
  const actor = actions.resolveActor({ name: 'Reviewer', kind: 'agent' })
  const run = (name: string, input: Record<string, unknown>) =>
    resident.execTool({ type: 'tool_use', id: name, name, input }, 'canvas-review', actor, state)
  expect((await run('list_posthog_pages', {})).is_error).toBeFalsy()
  expect((await run('get_page_insights', { url: 'https://shop.example/' })).is_error).toBeFalsy()
  const answer = 'The page had 42 views.'
  expect((await run('finish_without_changes', { reason: 'review', answer })).is_error).toBeFalsy()
  expect(state.noChange?.answer).toBe(answer)
})
