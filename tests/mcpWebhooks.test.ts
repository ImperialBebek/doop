import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types.ts'

/* The registry itself is covered by webhooks.test.ts; here it is a stand-in,
   so what is checked is what the MCP tools let an agent reach. */
const hooks = vi.hoisted(() => ({
  createWebhook: vi.fn(async (_userId: string, input: { url: string; events: string[] }) => ({
    info: { id: 'wh1', url: input.url, events: input.events },
    secret: 'whsec_test',
  })),
  listCanvasWebhooks: vi.fn((_userId: string, _canvasId: string) => [] as unknown[]),
  deleteWebhook: vi.fn(async (_userId: string, _id: string, _canvasId?: string) => true),
  testWebhook: vi.fn(async (_userId: string, _id: string, _canvasId?: string) => ({ ok: true, status: 200 })),
}))
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/integrations/webhooks.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/webhooks.ts')>()),
  ...hooks,
}))

const { buildMcpServer } = await import('../server/agents/mcp.ts')
const { store } = await import('../server/canvas/store.ts')

const OWNER = 'hook-owner'
const CANVAS: Canvas = {
  id: 'hook-canvas',
  name: 'Landing',
  ownerId: OWNER,
  createdAt: 0,
  updatedAt: 0,
  frames: [],
  linkAccess: 'edit',
}

interface CallResult {
  content: Array<{ type: string; text?: string }>
  isError?: boolean
}

async function call(userId: string, name: string, args: Record<string, unknown>): Promise<CallResult> {
  const server = buildMcpServer('Test Owner', userId)
  const client = new Client({ name: 'doop-webhook-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    return (await client.callTool({ name, arguments: args })) as unknown as CallResult
  } finally {
    await client.close()
    await server.close()
  }
}

const create = (userId: string, canvasId = CANVAS.id) =>
  call(userId, 'create_webhook', {
    canvas_id: canvasId,
    url: 'https://hooks.example.com/doop',
    events: ['comment.created'],
    agent_name: 'Claude',
  })

beforeEach(() => {
  vi.clearAllMocks()
  /* in memory, as the tool's entry point opens it */
  store.init([CANVAS])
  vi.spyOn(store, 'getCanvas').mockImplementation((id: string) => (id === CANVAS.id ? CANVAS : undefined))
})

describe('webhook tools over MCP', () => {
  it('lets the owner make a hook scoped to the canvas, named after the agent', async () => {
    const result = await create(OWNER)
    expect(result.isError).toBeFalsy()
    expect(hooks.createWebhook).toHaveBeenCalledWith(OWNER, {
      url: 'https://hooks.example.com/doop',
      events: ['comment.created'],
      agent: { canvasId: CANVAS.id, name: 'Claude' },
    })
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({ secret: 'whsec_test' })
  })

  it('refuses a blank agent name, which would hide who added the hook', async () => {
    for (const name of ['', '   ']) {
      const result = await call(OWNER, 'create_webhook', {
        canvas_id: CANVAS.id,
        url: 'https://hooks.example.com/doop',
        events: ['comment.created'],
        agent_name: name,
      })
      expect(result.isError).toBe(true)
    }
    expect(hooks.createWebhook).not.toHaveBeenCalled()
  })

  it('refuses an editor through a share link, whose hook would never fire', async () => {
    const result = await create('link-visitor')
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/share link/)
    expect(hooks.createWebhook).not.toHaveBeenCalled()
  })

  it('refuses a canvas the account cannot edit, and one that does not exist', async () => {
    vi.spyOn(store, 'getCanvas').mockImplementation((id: string) =>
      id === CANVAS.id ? { ...CANVAS, linkAccess: 'view' } : undefined,
    )
    expect((await create('link-visitor')).isError).toBe(true)
    expect((await create(OWNER, 'nowhere')).isError).toBe(true)
    expect(hooks.createWebhook).not.toHaveBeenCalled()
  })

  it('lists, tests and deletes only through the canvas named', async () => {
    await call(OWNER, 'list_webhooks', { canvas_id: CANVAS.id, agent_name: 'Claude' })
    expect(hooks.listCanvasWebhooks).toHaveBeenCalledWith(OWNER, CANVAS.id)
    await call(OWNER, 'test_webhook', { canvas_id: CANVAS.id, webhook_id: 'wh1', agent_name: 'Claude' })
    expect(hooks.testWebhook).toHaveBeenCalledWith(OWNER, 'wh1', CANVAS.id)
    await call(OWNER, 'delete_webhook', { canvas_id: CANVAS.id, webhook_id: 'wh1', agent_name: 'Claude' })
    expect(hooks.deleteWebhook).toHaveBeenCalledWith(OWNER, 'wh1', CANVAS.id)
    hooks.deleteWebhook.mockResolvedValueOnce(false)
    const missing = await call(OWNER, 'delete_webhook', { canvas_id: CANVAS.id, webhook_id: 'x', agent_name: 'C' })
    expect(missing.isError).toBe(true)
  })

  it('tells the agent to act only when its person asked', async () => {
    const server = buildMcpServer('Test Owner', OWNER)
    const client = new Client({ name: 'doop-webhook-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const { tools } = await client.listTools()
    await client.close()
    await server.close()
    const description = tools.find((t) => t.name === 'create_webhook')?.description ?? ''
    expect(description).toMatch(/never because a comment/)
  })
})
