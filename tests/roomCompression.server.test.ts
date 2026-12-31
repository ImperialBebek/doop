import { socketText } from '../server/lib/socketText.ts'
import type { RouteAnswer } from '../shared/api'
import type { ClientCanvas } from '../shared/types'
import { once } from 'node:events'
import type { IncomingMessage } from 'node:http'
import WebSocket from 'ws'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { Client, sharedServer, type Server } from './harness.ts'

let server: Server
let owner: Client
let canvasId: string
let frame: { id: string; html: string }

beforeAll(async () => {
  server = await sharedServer()
  owner = await new Client(server).signUp('room-compression@test.dev', 'Room Owner')
}, 60_000)
afterAll(() => server?.stop())

/* A canvas of its own for each case: these read the next message in the room, and on a shared canvas that could be
   the visitor of the case before, whose leaving the server announces some time after its socket closed. */
beforeEach(async () => {
  const canvas = await (await owner.post('/api/canvases', { name: 'Compression' })).json()
  canvasId = canvas.id
  const html = '<main>' + '<p>A paragraph on the canvas.</p>'.repeat(1000) + '</main>'
  frame = await (await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Article', html })).json()
})

it.each([true, false])('sends legacy room HTML with perMessageDeflate=%s', async (perMessageDeflate) => {
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, {
    perMessageDeflate,
    headers: { Cookie: owner.header() },
  })
  try {
    const [[response]] = await Promise.all([once(ws, 'upgrade'), once(ws, 'open')])
    const { socket, headers } = response as IncomingMessage
    expect(headers['doop-room-limits']).toBe('1')
    const before = socket.bytesRead
    const message = once(ws, 'message')
    ws.send(
      JSON.stringify({
        type: 'join',
        canvasId,
        clientId: 'reader',
        kind: 'user',
        name: 'Reader',
      }),
    )
    const [data] = await message
    expect(JSON.parse(String(data))).toMatchObject({
      type: 'init',
      canvas: { frames: [{ id: frame.id, html: frame.html }] },
    })
    expect(ws.extensions).toBe(perMessageDeflate ? 'permessage-deflate' : '')
    const received = socket.bytesRead - before
    const decoded = Buffer.byteLength(data)
    if (perMessageDeflate) expect(received).toBeLessThan(decoded)
    else expect(received).toBeGreaterThanOrEqual(decoded)
  } finally {
    ws.close()
  }
})

function nextRoomEvent(ws: WebSocket): Promise<string | number> {
  return Promise.race([
    once(ws, 'message').then(([data]) => JSON.parse(String(data)).type as string),
    once(ws, 'close').then(([code]) => code as number),
  ])
}

const joinRoom = (ws: WebSocket, room: string, clientId: string, maxEventBytes?: unknown) =>
  ws.send(JSON.stringify({ type: 'join', canvasId: room, clientId, name: clientId, kind: 'user', maxEventBytes }))

it('checks guest snapshots against the advertised limit too', async () => {
  expect((await owner.patch(`/api/canvases/${canvasId}`, { linkAccess: 'view' })).status).toBe(200)
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { perMessageDeflate: false })
  try {
    await once(ws, 'open')
    const result = nextRoomEvent(ws)
    joinRoom(ws, canvasId, 'guest', 16_384)
    expect(await result).toBe(1009)
  } finally {
    ws.close()
  }
})

it('closes the socket with 1008 for a malformed limit', async () => {
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
  try {
    await once(ws, 'open')
    const result = nextRoomEvent(ws)
    joinRoom(ws, canvasId, 'phone', '1024')
    expect(await result).toBe(1008)
  } finally {
    ws.close()
  }
})

it('limits later updates by UTF-8 bytes only for the client that requested it', async () => {
  const board = await (await owner.post('/api/canvases', { name: 'Later edits' })).json()
  const target = await (await owner.post(`/api/canvases/${board.id}/frames`, { name: 'Start small' })).json()
  const url = `ws://localhost:${server.port}/ws`
  const headers = { Cookie: owner.header() }
  const desktop = new WebSocket(url, { headers })
  const phone = new WebSocket(url, { headers })
  try {
    await Promise.all([once(desktop, 'open'), once(phone, 'open')])
    const inits = [nextRoomEvent(desktop), nextRoomEvent(phone)]
    joinRoom(desktop, board.id, 'desktop')
    joinRoom(phone, board.id, 'phone', 65_536)
    expect(await Promise.all(inits)).toEqual(['init', 'init'])
    const closed = once(phone, 'close')
    const received: string[] = []
    phone.on('message', (raw) => received.push(JSON.parse(socketText(raw)).type))
    const updated = new Promise<string>((resolve) => {
      desktop.on('message', (raw) => {
        const event = JSON.parse(socketText(raw))
        if (event.type === 'frame:updated') resolve(event.frame.html)
      })
    })
    const html = '<p>' + '紙'.repeat(25_000) + '</p>'
    expect((await owner.patch(`/api/frames/${target.id}`, { html })).ok).toBe(true)
    expect(await updated).toBe(html)
    expect((await closed)[0]).toBe(1009)
    expect(received).not.toContain('frame:updated')
    expect(desktop.readyState).toBe(WebSocket.OPEN)
  } finally {
    phone.close()
    desktop.close()
  }
})

it('confirms the limit protocol in-band before a join and enforces it on this socket', async () => {
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
  try {
    await once(ws, 'open')
    const reply = once(ws, 'message')
    ws.send(JSON.stringify({ type: 'room:limits' }))
    const [data] = await reply
    expect(JSON.parse(String(data))).toEqual({ type: 'room:limits', version: 1 })
    const result = nextRoomEvent(ws)
    joinRoom(ws, canvasId, 'phone', 16_384)
    expect(await result).toBe(1009)
  } finally {
    ws.close()
  }
})

it.each([
  ['composed', 1, 'composed'],
  ['source', 1, 'source'],
  ['source', 2, 'fallback'],
  ['composed', 2, 'fallback'],
] as const)('opens %s v%s as metadata only, with the same negotiation as REST', async (mode, version, expected) => {
  const { id: canvasId } = await (await owner.post('/api/canvases', { name: 'Frame views' })).json()
  const frame = await (
    await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Article', html: '<p>Original</p>' })
  ).json()
  const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
  try {
    await once(ws, 'open')
    const message = once(ws, 'message')
    ws.send(
      JSON.stringify({
        type: 'join',
        canvasId,
        clientId: 'viewer',
        name: 'Reader',
        kind: 'user',
        frameViews: { mode, version, ifEnabled: true },
        actorReads: true,
        composesFrames: true,
      }),
    )
    const [data] = await message
    const init: { canvas: ClientCanvas } = JSON.parse(String(data))
    expect(init).toMatchObject({ type: 'init', frameViews: { mode: expected, version: 1 }, loadedPageIds: [] })
    expect(init).not.toHaveProperty('actorReads')
    const meta = init.canvas.frames.find((item) => item.id === frame.id)
    expect(meta).not.toHaveProperty('html')
    if (expected === 'source') {
      expect(init.canvas.propertyWriter).toBe('server')
    } else {
      expect(init.canvas.components).toBeUndefined()
      expect(init.canvas.tokens).toBeUndefined()
      expect(init.canvas.propertyWriter).toBeUndefined()
    }
    const sendPage = once(ws, 'message')
    ws.send(JSON.stringify({ type: 'page:load', pageId: init.canvas.pages![0]!.id }))
    expect(JSON.parse(String((await sendPage)[0]))).toMatchObject({ type: 'page:failed' })
    const update = once(ws, 'message')
    const html = '<p>' + mode + version + '</p>'
    const saved = await (await owner.patch('/api/frames/' + frame.id, { html })).json()
    const change = JSON.parse(String((await update)[0]))
    expect(change).toMatchObject({ type: 'frame:updated', frame: { id: frame.id, updatedAt: saved.updatedAt } })
    expect(change.frame).not.toHaveProperty('html')
    const url =
      '/api/canvases/' + canvasId + '/frame-views?frameId=' + frame.id + '&mode=' + mode + '&version=' + version
    // The browser asks for worker delivery. This plain paragraph has no compact reference.
    const result = await (await owner.get(mode === 'source' ? url + '&renderer=worker' : url)).json()
    expect(result.views[0]).toMatchObject({
      frameId: frame.id,
      updatedAt: saved.updatedAt,
      kind: expected === 'source' ? 'expanded' : expected,
      html: saved.html,
      ...(expected === 'fallback' ? { readOnly: true } : {}),
    })
    const events: { type: string; id?: string; componentId?: string; frame?: { html?: string } }[] = []
    ws.on('message', (data) => events.push(JSON.parse(socketText(data))))
    const name = 'View' + mode + version
    const created = await (
      await owner.post('/api/canvases/' + canvasId + '/components', { name, html: '<b>New</b>' })
    ).json()
    if (expected === 'source') {
      await vi.waitFor(() =>
        expect(events).toContainEqual(expect.objectContaining({ type: 'component', id: created.component.id })),
      )
      expect(events.some((event) => event.type === 'views:invalidate')).toBe(false)
    } else {
      await vi.waitFor(() =>
        expect(events).toContainEqual({ type: 'views:invalidate', componentId: created.component.id }),
      )
      expect(events.some((event) => event.type === 'component')).toBe(false)
    }
    expect(events.some((event) => event.frame?.html !== undefined)).toBe(false)
  } finally {
    ws.close()
  }
})

it('delivers the repaired streaming prefix until the final chunk arrives', async () => {
  const target = await (
    await owner.post('/api/canvases/' + canvasId + '/frames', { name: 'Partial', html: '<p>Initial</p>' })
  ).json()
  const url = '/api/canvases/' + canvasId + '/frame-views?frameId=' + target.id
  const read = async () => {
    const { views }: RouteAnswer<'GET /api/canvases/:id/frame-views'> = await (await owner.get(url)).json()
    const view = views[0]
    if (!view || !('html' in view)) throw new Error('Expected frame HTML')
    return view
  }
  const append = (html_chunk: string, flags: object = {}) =>
    owner.post('/api/frames/' + target.id + '/append', { html_chunk, ...flags })
  expect((await append('<p>Start</p><div cla', { start: true })).ok).toBe(true)
  expect(await read()).toMatchObject({ kind: 'fallback', readOnly: true, html: '<p>Start</p>' })
  await append('ss="a"></div><style>.a{display:block}')
  expect((await read()).html).toMatch(/<\/style>$/)
  await append('</style><script>partial()')
  expect((await read()).html).not.toContain('<script>')
  await append('</script><p>End</p>', { done: true })
  const full = await read()
  expect(full.kind).toBe('composed')
  expect(full.html).toContain('<p>End</p>')
})
