import { socketText } from '../server/lib/socketText.ts'
import type { RouteAnswer } from '../shared/api'
import WebSocket from 'ws'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'
import type { ClientCanvas, CanvasGuide } from '../shared/types.ts'
import { MAX_GUIDES } from '../shared/guides.ts'

let server: Server
let owner: Client
let outsider: Client
beforeAll(async () => {
  server = await startServer()
  owner = new Client(server)
  await owner.signUp('guides-owner@test.dev', 'Guide Owner')
  outsider = new Client(server)
  await outsider.signUp('guides-outsider@test.dev', 'Outsider')
}, 60_000)
afterAll(() => server?.stop())

const put = (client: Client, canvasId: string, guide: CanvasGuide | Record<string, unknown>, id = guide.id) =>
  client.req(`/api/canvases/${canvasId}/guides/${String(id)}`, { method: 'PUT', body: JSON.stringify(guide) })

/** A room observer: resolves with the first `guide` message it sees. */
async function observe(canvasId: string) {
  const socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
  await new Promise<void>((resolve, reject) => {
    socket.on('error', reject)
    socket.on('open', () =>
      socket.send(
        JSON.stringify({ type: 'join', canvasId, clientId: 'guide-observer', name: 'Observer', kind: 'user' }),
      ),
    )
    socket.on('message', (data) => {
      if (JSON.parse(socketText(data)).type === 'init') resolve()
    })
  })
  const messages: { id: string; guide: CanvasGuide | null }[] = []
  socket.on('message', (data) => {
    const message = JSON.parse(socketText(data))
    if (message.type === 'guide') messages.push(message)
  })
  return { socket, messages }
}

it('stores guides per page, broadcasts them live, gates them by access and survives a restart', async () => {
  const canvas = await (await owner.post('/api/canvases', { name: 'Guides' })).json()
  const [first] = canvas.pages
  const vertical: CanvasGuide = { id: 'gv', pageId: first.id, axis: 'v', at: 120.004 }
  const horizontal: CanvasGuide = { id: 'gh', pageId: first.id, axis: 'h', at: -40 }

  expect((await put(outsider, canvas.id, vertical)).status).toBe(403)
  expect((await outsider.delete(`/api/canvases/${canvas.id}/guides/gv`)).status).toBe(403)
  expect((await put(owner, canvas.id, { ...vertical, axis: 'z' })).status).toBe(400)
  expect((await put(owner, canvas.id, { ...vertical, pageId: 'nope' })).status).toBe(400)
  expect((await put(owner, canvas.id, vertical, 'bad id!')).status).toBe(400)

  const room = await observe(canvas.id)
  try {
    const saved = await (await put(owner, canvas.id, vertical)).json()
    expect(saved).toEqual({ ...vertical, at: 120 })
    expect((await put(owner, canvas.id, horizontal)).status).toBe(200)
    /* moving keeps the id */
    expect((await put(owner, canvas.id, { ...horizontal, at: -60 })).status).toBe(200)
    await expect.poll(() => room.messages.length).toBe(3)
    expect(room.messages.map((m) => m.guide?.at)).toEqual([120, -40, -60])
    expect((await owner.delete(`/api/canvases/${canvas.id}/guides/gv`)).status).toBe(200)
    await expect.poll(() => room.messages.at(-1)).toEqual(expect.objectContaining({ id: 'gv', guide: null }))
    /* removing what is already gone is no error, and tells nobody */
    expect((await owner.delete(`/api/canvases/${canvas.id}/guides/gv`)).status).toBe(200)
  } finally {
    room.socket.close()
  }

  const current = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(current.guides).toEqual([{ ...horizontal, at: -60 }])

  await server.settleWrites()
  await server.stop({ keepData: true })
  server = await startServer({}, server.dataDir)
  const persisted = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(persisted.guides).toEqual([{ ...horizontal, at: -60 }])
}, 60_000)

it('copies guides with a page or canvas and drops them with a deleted page', async () => {
  const canvas: ClientCanvas = await (await owner.post('/api/canvases', { name: 'Guide pages' })).json()
  const first = canvas.pages![0]!
  const second = { id: 'second', name: 'Second' }
  const pages = await owner.req(`/api/canvases/${canvas.id}/pages`, {
    method: 'PUT',
    body: JSON.stringify({ pages: [first, second], expectedPages: canvas.pages }),
  })
  expect(pages.status).toBe(200)
  expect((await put(owner, canvas.id, { id: 'a', pageId: first.id, axis: 'v', at: 10 })).status).toBe(200)
  expect((await put(owner, canvas.id, { id: 'b', pageId: second.id, axis: 'h', at: 20 })).status).toBe(200)

  const copy: RouteAnswer<'POST /api/canvases/:id/pages/:pageId/duplicate'> = await (
    await owner.post(`/api/canvases/${canvas.id}/pages/${first.id}/duplicate`)
  ).json()
  const withCopy: ClientCanvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  const copied = withCopy.guides!.filter((g) => g.pageId === copy.page.id)
  expect(copied).toEqual([{ id: expect.any(String), pageId: copy.page.id, axis: 'v', at: 10 }])
  expect(copied[0]!.id).not.toBe('a')

  const duplicate = await (await owner.post(`/api/canvases/${canvas.id}/duplicate`)).json()
  expect(duplicate.guides).toEqual(withCopy.guides)

  const remove = await owner.req(`/api/canvases/${canvas.id}/pages`, {
    method: 'PUT',
    body: JSON.stringify({ pages: [first, copy.page], expectedPages: withCopy.pages }),
  })
  expect(remove.status).toBe(200)
  const after: ClientCanvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(after.guides!.map((g) => g.pageId).sort((a: string, b: string) => a.localeCompare(b))).toEqual(
    [copy.page.id, first.id].sort((a, b) => a.localeCompare(b)),
  )
}, 60_000)

it('tells the room which guides left with a deleted page', async () => {
  const canvas = await (await owner.post('/api/canvases', { name: 'Guide page delete' })).json()
  const [first] = canvas.pages
  const second = { id: 'gone', name: 'Gone' }
  await owner.req(`/api/canvases/${canvas.id}/pages`, {
    method: 'PUT',
    body: JSON.stringify({ pages: [first, second], expectedPages: canvas.pages }),
  })
  expect((await put(owner, canvas.id, { id: 'leaves', pageId: second.id, axis: 'v', at: 5 })).status).toBe(200)
  const room = await observe(canvas.id)
  try {
    const remove = await owner.req(`/api/canvases/${canvas.id}/pages`, {
      method: 'PUT',
      body: JSON.stringify({ pages: [first], expectedPages: [first, second] }),
    })
    expect(remove.status).toBe(200)
    await expect.poll(() => room.messages).toEqual([expect.objectContaining({ id: 'leaves', guide: null })])
  } finally {
    room.socket.close()
  }
}, 60_000)

it('refuses a page copy whose guides would pass the canvas limit', async () => {
  const canvas = await (await owner.post('/api/canvases', { name: 'Guide limit' })).json()
  const [first] = canvas.pages
  const half = Math.ceil(MAX_GUIDES / 2) + 1
  for (let i = 0; i < half; i++)
    expect((await put(owner, canvas.id, { id: `g${i}`, pageId: first.id, axis: 'v', at: i })).status).toBe(200)
  const copy = await owner.post(`/api/canvases/${canvas.id}/pages/${first.id}/duplicate`)
  expect(copy.status).toBe(400)
  expect((await copy.json()).error).toBe(`A canvas holds at most ${MAX_GUIDES} guides.`)
  const after = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(after.pages).toHaveLength(1)
  expect(after.guides).toHaveLength(half)
}, 60_000)

it('keeps the frame a guide belongs to', async () => {
  const canvas: ClientCanvas = await (await owner.post('/api/canvases', { name: 'Frame guides' })).json()
  const first = canvas.pages![0]!
  const frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Card', pageId: first.id })).json()

  const framed = { id: 'fg', pageId: first.id, axis: 'v' as const, at: 48, frameId: frame.id }
  expect((await put(owner, canvas.id, framed)).status).toBe(200)
  const plain = { id: 'cg', pageId: first.id, axis: 'h' as const, at: 12 }
  expect((await put(owner, canvas.id, plain)).status).toBe(200)

  const reloaded: ClientCanvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(reloaded.guides![0]).toEqual(framed)
  expect(reloaded.guides![1]).toEqual(plain)
  expect('frameId' in reloaded.guides![1]!).toBe(false)
}, 60_000)

it('refuses a frame that is not on the canvas', async () => {
  const canvas: ClientCanvas = await (await owner.post('/api/canvases', { name: 'Host canvas' })).json()
  const other: ClientCanvas = await (await owner.post('/api/canvases', { name: 'Other canvas' })).json()
  const first = canvas.pages![0]!
  const otherFrame = await (await owner.post(`/api/canvases/${other.id}/frames`, { name: 'Foreign' })).json()

  const missing = await put(owner, canvas.id, { id: 'g1', pageId: first.id, axis: 'v', at: 10, frameId: 'nope' })
  expect(missing.status).toBe(400)
  expect((await missing.json()).error).toBe('frame not found')

  const foreign = await put(owner, canvas.id, {
    id: 'g2',
    pageId: first.id,
    axis: 'v',
    at: 10,
    frameId: otherFrame.id,
  })
  expect(foreign.status).toBe(400)
  expect((await foreign.json()).error).toBe('frame not found')
}, 60_000)

it("removes a deleted frame's guides", async () => {
  const canvas: ClientCanvas = await (await owner.post('/api/canvases', { name: 'Delete frame guides' })).json()
  const first = canvas.pages![0]!
  const frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Card', pageId: first.id })).json()

  expect(
    (await put(owner, canvas.id, { id: 'fg', pageId: first.id, axis: 'v', at: 48, frameId: frame.id })).status,
  ).toBe(200)
  expect((await put(owner, canvas.id, { id: 'cg', pageId: first.id, axis: 'h', at: 20 })).status).toBe(200)

  expect((await owner.delete(`/api/frames/${frame.id}`)).status).toBe(200)

  const after: ClientCanvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(after.guides).toEqual([{ id: 'cg', pageId: first.id, axis: 'h', at: 20 }])
}, 60_000)

it('copies frame guides with a page and a canvas', async () => {
  const canvas: ClientCanvas = await (await owner.post('/api/canvases', { name: 'Copy frame guides' })).json()
  const first = canvas.pages![0]!
  const frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Card', pageId: first.id })).json()
  expect(
    (await put(owner, canvas.id, { id: 'fg', pageId: first.id, axis: 'v', at: 48, frameId: frame.id })).status,
  ).toBe(200)

  const pageCopy: RouteAnswer<'POST /api/canvases/:id/pages/:pageId/duplicate'> = await (
    await owner.post(`/api/canvases/${canvas.id}/pages/${first.id}/duplicate`)
  ).json()
  const copiedFrame = pageCopy.frames[0]!
  const withPageCopy: ClientCanvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  const copiedPageGuides = withPageCopy.guides!.filter((g) => g.pageId === pageCopy.page.id)
  expect(copiedPageGuides).toEqual([
    { id: expect.any(String), pageId: pageCopy.page.id, axis: 'v', at: 48, frameId: copiedFrame.id },
  ])

  const duplicate: ClientCanvas = await (await owner.post(`/api/canvases/${canvas.id}/duplicate`)).json()
  const sourceFrameIds = new Set(withPageCopy.frames.map((f) => f.id))
  const duplicateFrameIds = new Set(duplicate.frames.map((f) => f.id))
  expect(duplicate.guides).toHaveLength(2)
  for (const guide of duplicate.guides!) {
    expect(guide.at).toBe(48)
    expect(guide.frameId).toBeDefined()
    expect(sourceFrameIds.has(guide.frameId!)).toBe(false)
    expect(duplicateFrameIds.has(guide.frameId!)).toBe(true)
  }
}, 60_000)

it('keeps a frame guide when its frame has left the page the guide was made on', async () => {
  const canvas: ClientCanvas = await (await owner.post('/api/canvases', { name: 'Moved frame guide' })).json()
  const first = canvas.pages![0]!
  const second = { id: 'second', name: 'Second' }
  expect(
    (
      await owner.req(`/api/canvases/${canvas.id}/pages`, {
        method: 'PUT',
        body: JSON.stringify({ pages: [first, second], expectedPages: canvas.pages }),
      })
    ).status,
  ).toBe(200)

  const frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Card', pageId: first.id })).json()
  expect(
    (await put(owner, canvas.id, { id: 'fg', pageId: first.id, axis: 'v', at: 48, frameId: frame.id })).status,
  ).toBe(200)

  expect(
    (await owner.req(`/api/frames/${frame.id}`, { method: 'PATCH', body: JSON.stringify({ pageId: second.id }) }))
      .status,
  ).toBe(200)

  expect(
    (
      await owner.req(`/api/canvases/${canvas.id}/pages`, {
        method: 'PUT',
        body: JSON.stringify({ pages: [second], expectedPages: [first, second] }),
      })
    ).status,
  ).toBe(200)

  const after: ClientCanvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(after.guides).toEqual([{ id: 'fg', pageId: first.id, axis: 'v', at: 48, frameId: frame.id }])

  const restored = await put(owner, canvas.id, { id: 'fg', pageId: first.id, axis: 'v', at: 64, frameId: frame.id })
  expect(restored.status).toBe(200)
  expect(await restored.json()).toEqual({ id: 'fg', pageId: second.id, axis: 'v', at: 64, frameId: frame.id })

  const updated: ClientCanvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
  expect(updated.guides).toEqual([{ id: 'fg', pageId: second.id, axis: 'v', at: 64, frameId: frame.id }])

  const staleCanvasGuide = await put(owner, canvas.id, { id: 'cg', pageId: first.id, axis: 'h', at: 20 })
  expect(staleCanvasGuide.status).toBe(400)
  expect((await staleCanvasGuide.json()).error).toBe('page not found')
}, 60_000)

it('reports ruler guides to MCP agents on get_canvas and get_frame', async () => {
  const { secret } = await (await owner.post('/api/agent-keys', { name: 'Guides MCP' })).json()
  const mcp = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await fetch(`http://localhost:${server.port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const body = (await res.json()) as { result: { content: { text: string }[] } }
    return JSON.parse(body.result.content[0]!.text) as Record<string, unknown>
  }

  const canvas: ClientCanvas = await (await owner.post('/api/canvases', { name: 'MCP guides' })).json()
  const first = canvas.pages![0]!
  const second = { id: 'second', name: 'Second' }
  expect(
    (
      await owner.req(`/api/canvases/${canvas.id}/pages`, {
        method: 'PUT',
        body: JSON.stringify({ pages: [first, second], expectedPages: canvas.pages }),
      })
    ).status,
  ).toBe(200)

  const frame = await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, {
      name: 'Card',
      pageId: first.id,
      x: 100,
      y: 50,
      width: 400,
      height: 300,
      html: '<!doctype html><html><body><p>Hello guides</p></body></html>',
    })
  ).json()

  const empty = await mcp('get_canvas', { canvas_id: canvas.id })
  expect('rulerGuides' in empty).toBe(false)
  expect('rulerGuides' in (empty.frames as Record<string, unknown>[])[0]!).toBe(false)

  expect(
    (await put(owner, canvas.id, { id: 'fg', pageId: first.id, axis: 'v', at: 48, frameId: frame.id })).status,
  ).toBe(200)
  expect((await put(owner, canvas.id, { id: 'cg', pageId: first.id, axis: 'h', at: 90 })).status).toBe(200)
  expect((await put(owner, canvas.id, { id: 'cg2', pageId: second.id, axis: 'v', at: 300 })).status).toBe(200)

  const full = await mcp('get_canvas', { canvas_id: canvas.id })
  expect(full.rulerGuides).toEqual([
    { y: 90, pageId: first.id },
    { x: 300, pageId: second.id },
  ])
  expect((full.frames as Record<string, unknown>[])[0]!.rulerGuides).toEqual([{ x: 48 }])

  const layout = await mcp('get_canvas', { canvas_id: canvas.id, view: 'layout', page_id: first.id })
  expect(layout.rulerGuides).toEqual([{ y: 90, pageId: first.id }])
  expect((layout.frames as Record<string, unknown>[])[0]!.rulerGuides).toEqual([{ x: 48 }])

  const pages = await mcp('get_canvas', { canvas_id: canvas.id, view: 'pages' })
  expect('rulerGuides' in pages).toBe(false)

  const frameFull = await mcp('get_frame', { frame_id: frame.id })
  expect(frameFull.rulerGuides).toEqual([{ x: 48 }, { y: 40, canvas: true }])

  const frameQuery = await mcp('get_frame', { frame_id: frame.id, query: 'Hello' })
  expect(frameQuery.rulerGuides).toEqual([{ x: 48 }, { y: 40, canvas: true }])
}, 60_000)
