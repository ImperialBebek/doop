import { socketText } from '../server/lib/socketText.ts'
import WebSocket from 'ws'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas, Frame, ServerMessage } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/* A canvas whose frames of components are more than the server keeps written out. Whoever is sent
   it whole, copies it, or renames a token in all of it, gets every frame, and no turn of the event loop writes out more than a
   few of them: the harness makes that an error (DOOP_WRITE_OUT_GUARD, server/canvas/frames/writeOutGuard.ts), so
   a pass that does fails the join, the page, the copy or the rename here. */

const FRAMES = 54

let server: Server
let owner: Client
let canvas: Canvas
let frames: Frame[]
const sockets: WebSocket[] = []

beforeAll(async () => {
  server = await startServer()
  owner = await new Client(server).signUp('large-canvas@test.dev', 'Ada')
  canvas = await (await owner.post('/api/canvases', { name: 'Large' })).json()
  const component = async (name: string, html: string) =>
    expect((await owner.post(`/api/canvases/${canvas.id}/components`, { name, html })).status).toBe(200)
  await component('Tag', '<b class="tag"><i class="dot"></i><span data-doop-prop="label">New</span></b>')
  await component('Cell', '<div class="cell"><p>Title</p><doop-use component="Tag" label="in cell"></doop-use></div>')
  await component('Row', `<section>${'<doop-use component="Cell"></doop-use>'.repeat(8)}</section>`)
  const rows = '<doop-use component="Row"></doop-use>'.repeat(190)
  const make = async (n: number) => {
    const html = `<!doctype html><html><head><style>p{color:var(--ink)}</style></head><body><p>frame ${n}</p>${rows}</body></html>`
    const made = await owner.post(`/api/canvases/${canvas.id}/frames`, { name: `Screen ${n}`, html })
    expect(made.status).toBe(200)
    return (await made.json()) as Frame
  }
  const first = await make(0)
  const rest = Array.from({ length: FRAMES - 1 }, (_, at) => at + 1)
  frames = [first]
  while (rest.length) frames.push(...(await Promise.all(rest.splice(0, 6).map(make))))
  /* more characters than server/canvas/frames/frameHtml.ts keeps written out */
  expect(frames.reduce((length, { html }) => length + html.length, 0)).toBeGreaterThan(32 * 1024 * 1024)
  await server.settleWrites()
}, 120_000)

afterAll(async () => {
  for (const socket of sockets) socket.close()
  await server?.stop()
})

/** Join the canvas, and answer what waits for a message of a type. */
async function join(as: object) {
  const socket = new WebSocket(`ws://localhost:${server.port}/ws`, {
    headers: { Cookie: owner.header() },
    maxPayload: 0,
  })
  sockets.push(socket)
  const messages: ServerMessage[] = []
  const all = <Type extends ServerMessage['type']>(type: Type) =>
    messages.filter((message): message is Extract<ServerMessage, { type: Type }> => message.type === type)
  socket.on('message', (data) => messages.push(JSON.parse(socketText(data)) as ServerMessage))
  await new Promise((resolve) => socket.once('open', resolve))
  const who = { clientId: `large-${Math.random()}`, name: 'Ada', kind: 'user' }
  socket.send(JSON.stringify({ type: 'join', canvasId: canvas.id, ...who, ...as }))
  return {
    all,
    ask: (message: object) => socket.send(JSON.stringify(message)),
    async next<Type extends ServerMessage['type']>(type: Type) {
      const find = () => all(type)[0]
      await expect
        .poll(() => find() !== undefined || socket.readyState !== WebSocket.OPEN, { timeout: 25_000 })
        .toBe(true)
      const message = find()
      if (!message) throw new Error(`the socket closed before ${type}`)
      return message
    },
  }
}

function expectWhole(sent: readonly { id: string; html?: string }[]) {
  const html = new Map(sent.map((frame) => [frame.id, frame.html ?? '']))
  frames.forEach(({ id, html: made }, n) => {
    expect(html.get(id)).toContain(`<p>frame ${n}</p>`)
    expect(html.get(id)!.length).toBeGreaterThanOrEqual(made.length)
  })
}

it('opens whole for clients from before page loading, several at once', async () => {
  const joined = await Promise.all([join({}), join({}), join({ composesFrames: true })])
  for (const client of joined) expectWhole((await client.next('init')).canvas.frames)
}, 60_000)

it('opens on its page, and sends the page again when asked', async () => {
  const client = await join({ pagesOnDemand: true, composesFrames: true })
  const { canvas: opened, loadedPageIds } = await client.next('init')
  expectWhole(opened.frames)
  client.ask({ type: 'page:load', pageId: loadedPageIds![0] })
  expectWhole((await client.next('page:frames')).frames)
}, 60_000)

/** The copies are these frames under other ids. */
function expectCopied(copies: readonly Frame[], sources: readonly Frame[]) {
  expect(copies.map(({ html }) => html).sort()).toEqual(sources.map(({ html }) => html).sort())
  expect(copies.filter(({ id }) => sources.some((frame) => frame.id === id))).toEqual([])
}

it('copies the whole canvas, answered without the HTML nobody reads there', async () => {
  const answer = await owner.post(`/api/canvases/${canvas.id}/duplicate`, {})
  expect(answer.status).toBe(200)
  const copy = (await answer.json()) as Canvas
  expect(copy.frames.filter(({ html }) => html !== undefined)).toEqual([])
  /* the frames, and its components' own */
  const framesOf = async (id: string) => ((await (await owner.get(`/api/canvases/${id}`)).json()) as Canvas).frames
  expectCopied(await framesOf(copy.id), await framesOf(canvas.id))
}, 60_000)

it('copies its page: viewers hear of the frames and read the page, older ones are sent them whole', async () => {
  const page = canvas.pages![0]!
  const [viewer, older] = await Promise.all([join({ pagesOnDemand: true, composesFrames: true }), join({})])
  await Promise.all([viewer.next('init'), older.next('init')])
  const answer = await owner.post(`/api/canvases/${canvas.id}/pages/${page.id}/duplicate`, { pagesOnDemand: true })
  expect(answer.status).toBe(200)
  const copy = (await answer.json()) as { page: { id: string }; frames: { id: string; html?: string }[] }
  expect(copy.frames).toHaveLength(FRAMES)
  expect(copy.frames.filter(({ html }) => html !== undefined)).toEqual([])

  await expect.poll(() => viewer.all('frame:created').length, { timeout: 25_000 }).toBe(FRAMES)
  expect(viewer.all('frame:created').filter(({ frame }) => frame.html !== undefined)).toEqual([])
  viewer.ask({ type: 'page:load', pageId: copy.page.id })
  expectCopied((await viewer.next('page:frames')).frames, frames)

  await expect.poll(() => older.all('frame:updated').length, { timeout: 25_000 }).toBe(FRAMES)
  const words = older.all('frame:updated').map(({ frame }) => /<p>(frame \d+)<\/p>/.exec(frame.html ?? '')?.[1])
  expect(new Set(words)).toEqual(new Set(frames.map((_, n) => `frame ${n}`)))
}, 90_000)

it('answers a tab on an older bundle with every copied frame whole', async () => {
  const page = canvas.pages![0]!
  const answer = await owner.post(`/api/canvases/${canvas.id}/pages/${page.id}/duplicate`, {})
  expect(answer.status).toBe(200)
  const copy = (await answer.json()) as { frames: Frame[] }
  expect(copy.frames).toHaveLength(FRAMES)
  const words = copy.frames.map(({ html }) => /<p>(frame \d+)<\/p>/.exec(html)?.[1])
  expect(new Set(words)).toEqual(new Set(frames.map((_, n) => `frame ${n}`)))
}, 60_000)

it('renames a token in every frame', async () => {
  const ink = { name: '--ink', type: 'color', value: '#111111' }
  expect((await owner.post(`/api/canvases/${canvas.id}/tokens`, { tokens: [ink] })).status).toBe(200)
  const renamed = await owner.put(`/api/canvases/${canvas.id}/tokens/--ink`, { newName: '--text' })
  expect(renamed.status, await renamed.text()).toBe(200)
  const now = (await (await owner.get(`/api/canvases/${canvas.id}`)).json()) as Canvas
  expectWhole(now.frames)
  for (const { html } of now.frames.filter(({ id }) => frames.some((frame) => frame.id === id)))
    expect(html).toContain('p{color:var(--text)}')
}, 60_000)
