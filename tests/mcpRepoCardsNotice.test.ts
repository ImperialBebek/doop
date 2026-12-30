import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, expect, it, vi } from 'vitest'
import * as actions from '../server/canvas/actions.ts'
import * as persist from '../server/db/persist.ts'
import { buildMcpServer } from '../server/agents/mcp.ts'
import { store } from '../server/canvas/store.ts'
import type { AgentTask, Canvas, Frame } from '../shared/types.ts'

/* A read tells an agent of the repo import cards waiting for it, and leaves them for take_repo_cards to claim. */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: () => {} }))

const OWNER_ID = 'owner-1'

const FRAME: Frame = {
  id: 'f1',
  canvasId: 'c1',
  name: 'Hero',
  html: '<h1>Hi</h1>',
  x: 0,
  y: 0,
  width: 640,
  height: 480,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
}

const CANVAS: Canvas = { id: 'c1', name: 'Cards', ownerId: OWNER_ID, createdAt: 0, updatedAt: 0, frames: [FRAME] }

const CARD: AgentTask = {
  id: 't1',
  agentName: '',
  color: '#000',
  status: 'Build the pricing page',
  startedAt: 1,
  payload: { repo: 'acme/site', outside: true } as AgentTask['payload'],
}

async function connect() {
  const server = buildMcpServer('Test Owner', OWNER_ID)
  const client = new Client({ name: 'doop-repo-cards-notice-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[] }
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}

beforeEach(() => {
  vi.restoreAllMocks()
  /* in memory, as the tool's entry point opens it */
  store.init([CANVAS])
  vi.spyOn(store, 'getCanvas').mockImplementation((id: string) => (id === CANVAS.id ? CANVAS : undefined))
  vi.spyOn(store, 'getFrame').mockImplementation((id: string) => (id === FRAME.id ? FRAME : undefined))
  vi.spyOn(actions, 'heartbeatAgent').mockImplementation(() => {})
  vi.spyOn(persist, 'readTasks').mockResolvedValue([])
})

it.each([
  ['get_canvas', { canvas_id: CANVAS.id, agent_name: 'Claude' }],
  ['get_frame', { frame_id: FRAME.id, agent_name: 'Claude' }],
])('%s announces waiting repo cards without taking them', async (tool, args) => {
  vi.spyOn(actions, 'waitingOutsideCards').mockResolvedValue([CARD])
  const take = vi.spyOn(actions, 'takeOutsideRepoCards')
  const { client, close } = await connect()
  try {
    const raw = await callText(client, tool, args)
    expect(raw).toContain('REPO IMPORT — 1 card from acme/site')
    expect(take).not.toHaveBeenCalled()
  } finally {
    await close()
  }
})

it('get_feedback, which older doop CLIs call while they wait, always answers an empty list', async () => {
  const { client, close } = await connect()
  try {
    const raw = await callText(client, 'get_feedback', { canvas_id: CANVAS.id, agent_name: 'Claude' })
    expect(JSON.parse(raw)).toMatchObject({ feedback: [], note: expect.stringContaining('get_comments') })
  } finally {
    await close()
  }
})
