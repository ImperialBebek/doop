import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildMcpServer } from '../server/agents/mcp.ts'
import { store } from '../server/canvas/store.ts'
import type { Canvas, Frame } from '../shared/types.ts'

/* persistence is mocked: the tools' effect on the in-memory canvas is the contract */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const frame = (id: string, pageId: string, html: string): Frame => ({
  id,
  canvasId: 'mcp-proto',
  pageId,
  name: id.toUpperCase(),
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Test',
})

let canvas: Canvas
let client: Client
let close: () => Promise<void>

beforeEach(async () => {
  canvas = {
    id: 'mcp-proto',
    ownerId: 'test-owner-id',
    name: 'Proto',
    pages: [
      { id: 'one', name: 'One' },
      { id: 'two', name: 'Two' },
    ],
    frames: [
      frame('home', 'one', '<button data-doop-on="click" data-doop-action="navigate:detail">Open</button>'),
      frame('detail', 'one', '<a data-doop-on="click" data-doop-action="overlay:ghost">Help</a>'),
      frame('other', 'two', '<p>elsewhere</p>'),
    ],
    createdAt: 0,
    updatedAt: 0,
  }
  store.canvases.set(canvas.id, canvas)
  const server = buildMcpServer('Test Owner', 'test-owner-id')
  client = new Client({ name: 'prototype-test', version: '1.0.0' })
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

it('lists interactions and flags targets that are not on the canvas', async () => {
  const result = await client.callTool({ name: 'get_prototype', arguments: { canvas_id: canvas.id, agent_name: 'A' } })
  const data = payload(result) as {
    pages: { id: string; startFrameId: string | null }[]
    interactions: { frameId: string; action: string; targetName?: string | null; problem?: string }[]
  }
  expect(data.pages.map((p) => p.startFrameId)).toEqual(['home', 'other'])
  expect(data.interactions).toEqual([
    expect.objectContaining({ frameId: 'home', action: 'navigate:detail', targetName: 'DETAIL' }),
    expect.objectContaining({ frameId: 'detail', action: 'overlay:ghost', targetName: null }),
  ])
  expect(data.interactions[0]!.problem).toBeUndefined()
  expect(data.interactions[1]!.problem).toContain('ghost')
})

it('checks swap-overlay targets and reports overlay settings', async () => {
  const other = canvas.frames.find((f) => f.id === 'other')!
  other.html =
    '<button data-doop-on="click" data-doop-action="swap-overlay:home" data-doop-overlay-position="anchor" data-doop-overlay-offset="0,40">Menu</button>' +
    '<button data-doop-on="click" data-doop-action="swap-overlay:phantom">Gone</button>'
  const result = await client.callTool({ name: 'get_prototype', arguments: { canvas_id: canvas.id, agent_name: 'A' } })
  const data = payload(result) as {
    interactions: { frameId: string; action: string; targetName?: string | null; problem?: string; overlay?: unknown }[]
  }
  const swaps = data.interactions.filter((i) => i.frameId === 'other')
  expect(swaps).toEqual([
    expect.objectContaining({
      action: 'swap-overlay:home',
      targetName: 'HOME',
      overlay: { position: 'anchor', offset: '0,40' },
    }),
    expect.objectContaining({ action: 'swap-overlay:phantom', targetName: null }),
  ])
  expect(swaps[0]!.problem).toBeUndefined()
  expect(swaps[1]!.problem).toContain('phantom')
  /* a centred overlay at its defaults says nothing more */
  expect(data.interactions.find((i) => i.action === 'overlay:ghost')).not.toHaveProperty('overlay')
})

it('sets the flow start, validating the frame and its page', async () => {
  const unknown = await client.callTool({
    name: 'set_prototype_start',
    arguments: { canvas_id: canvas.id, frame_id: 'nope', agent_name: 'A' },
  })
  expect(unknown.isError).toBe(true)
  expect(JSON.stringify(unknown)).toContain('no frame nope')

  const wrongPage = await client.callTool({
    name: 'set_prototype_start',
    arguments: { canvas_id: canvas.id, pageId: 'two', frame_id: 'detail', agent_name: 'A' },
  })
  expect(wrongPage.isError).toBe(true)

  const ok = await client.callTool({
    name: 'set_prototype_start',
    arguments: { canvas_id: canvas.id, frame_id: 'detail', agent_name: 'A' },
  })
  expect(ok.isError, JSON.stringify(ok)).toBeFalsy()
  expect(canvas.pages![0]).toEqual({ id: 'one', name: 'One', startFrameId: 'detail' })

  /* a page-list save (rename) keeps the start; only the start tool moves it */
  await client.callTool({
    name: 'set_canvas_pages',
    arguments: {
      canvas_id: canvas.id,
      expectedPages: [
        { id: 'one', name: 'One' },
        { id: 'two', name: 'Two' },
      ],
      pages: [
        { id: 'one', name: 'Renamed' },
        { id: 'two', name: 'Two' },
      ],
      agent_name: 'A',
    },
  })
  expect(canvas.pages![0]).toEqual({ id: 'one', name: 'Renamed', startFrameId: 'detail' })

  await client.callTool({
    name: 'set_prototype_start',
    arguments: { canvas_id: canvas.id, pageId: 'one', frame_id: null, agent_name: 'A' },
  })
  expect(canvas.pages![0]).toEqual({ id: 'one', name: 'Renamed' })
})

it('links to the selected page through start changes, including an inferred page and a clear', async () => {
  const pageId = 'two & three/#?'
  canvas.pages![1]!.id = pageId
  canvas.frames[2]!.pageId = pageId
  const read = payload(
    await client.callTool({ name: 'get_prototype', arguments: { canvas_id: canvas.id, agent_name: 'A' } }),
  )
  const base = String(read.prototype_url)
  expect(base.endsWith('/c/mcp-proto/proto')).toBe(true)
  const url = `${base}?page=${encodeURIComponent(pageId)}`
  expect(read.pages).toMatchObject([{ prototype_url: `${base}?page=one` }, { prototype_url: url }])
  for (const args of [{ frame_id: 'other' }, { frame_id: null, pageId }]) {
    const result = await client.callTool({
      name: 'set_prototype_start',
      arguments: { canvas_id: canvas.id, agent_name: 'A', ...args },
    })
    expect(payload(result).prototype_url).toBe(url)
  }
})

it('paints a page through set_page_background and clears it again', async () => {
  const bad = await client.callTool({
    name: 'set_page_background',
    arguments: { canvas_id: canvas.id, page_id: 'two', color: 'red', agent_name: 'A' },
  })
  expect(bad.isError).toBe(true)
  const missing = await client.callTool({
    name: 'set_page_background',
    arguments: { canvas_id: canvas.id, page_id: 'nope', color: '#1e1e1e', agent_name: 'A' },
  })
  expect(missing.isError).toBe(true)
  const painted = await client.callTool({
    name: 'set_page_background',
    arguments: { canvas_id: canvas.id, page_id: 'two', color: '#1E1E1E', agent_name: 'A' },
  })
  expect(payload(painted).pages).toEqual([
    { id: 'one', name: 'One' },
    { id: 'two', name: 'Two', background: '#1e1e1e' },
  ])
  const cleared = await client.callTool({
    name: 'set_page_background',
    arguments: { canvas_id: canvas.id, color: null, agent_name: 'A' },
  })
  /* no page_id means the first page, which had no color: a no-op there */
  expect(payload(cleared).pages).toEqual([
    { id: 'one', name: 'One' },
    { id: 'two', name: 'Two', background: '#1e1e1e' },
  ])
})
