import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildMcpServer } from '../server/agents/mcp.ts'
import { store } from '../server/canvas/store.ts'
import type { Canvas, Frame } from '../shared/types.ts'

/* persistence is mocked: the tool's effect on the in-memory canvas is the contract */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const frame = (id: string, x: number): Frame => ({
  id,
  canvasId: 'mcp-thumb',
  pageId: 'one',
  name: id,
  x,
  y: 0,
  width: 100,
  height: 100,
  html: '<p>frame</p>',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Test',
})

let canvas: Canvas
let client: Client
let close: () => Promise<void>

beforeEach(async () => {
  canvas = {
    id: 'mcp-thumb',
    ownerId: 'test-owner-id',
    name: 'Thumb',
    pages: [{ id: 'one', name: 'One' }],
    frames: [frame('cover', 0), frame('best', 900)],
    createdAt: 0,
    updatedAt: 0,
  }
  store.init([canvas])
  const server = buildMcpServer('Test Owner', 'test-owner-id')
  client = new Client({ name: 'thumbnail-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  close = async () => {
    await client.close()
    await server.close()
  }
})

afterEach(async () => {
  store.canvases.delete(canvas.id)
  await close()
})

function payload(result: Awaited<ReturnType<Client['callTool']>>) {
  const [first] = result.content as { type: string; text: string }[]
  return JSON.parse(first!.text) as Record<string, unknown>
}

it('picks the canvas thumbnail through set_canvas_thumbnail, reports it in get_canvas and resets it', async () => {
  const missing = await client.callTool({
    name: 'set_canvas_thumbnail',
    arguments: { canvas_id: canvas.id, frame_id: 'nope', agent_name: 'A' },
  })
  expect(missing.isError).toBe(true)

  const picked = await client.callTool({
    name: 'set_canvas_thumbnail',
    arguments: { canvas_id: canvas.id, frame_id: 'best', agent_name: 'A' },
  })
  expect(payload(picked)).toMatchObject({ ok: true, thumbnailFrameId: 'best' })
  const read = await client.callTool({ name: 'get_canvas', arguments: { canvas_id: canvas.id, agent_name: 'A' } })
  expect(payload(read).thumbnailFrameId).toBe('best')

  const reset = await client.callTool({
    name: 'set_canvas_thumbnail',
    arguments: { canvas_id: canvas.id, frame_id: null, agent_name: 'A' },
  })
  expect(payload(reset)).toMatchObject({ ok: true, thumbnailFrameId: null })
  expect(canvas.thumbnailFrameId).toBeUndefined()
})
