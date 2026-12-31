import { socketText } from '../server/lib/socketText.ts'
import WebSocket from 'ws'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { FrameViewPage } from '../shared/frameViews.ts'
import type { Canvas, Frame, ServerMessage } from '../shared/types.ts'
import { viewDigest } from '../shared/viewDigest.ts'
import { Client, startServer, type Server } from './harness.ts'

/* A large frame of components is held as its references (server/canvas/frames/frameMaps.ts). Whoever is in
   its canvas is sent it like any other: whole, and composed for a client that does not compose. */

let server: Server
let owner: Client
let canvas: Canvas
let frame: Frame
let componentId: string

const framePath = () =>
  `/api/canvases/${canvas.id}/frame-views?frameId=${frame.id}&mode=source&version=1&renderer=worker`

/** Is the frame held as its references by now? Only such a one is answered with its spans. */
async function held() {
  const page = (await (await owner.get(framePath())).json()) as FrameViewPage
  const [view] = page.views
  return view?.kind === 'source' && !!view.spans
}

beforeAll(async () => {
  /* its frames are parsed against the clock, which a busy machine runs down */
  server = await startServer({ DOOP_WORK_BUDGET_MS: '0' })
  owner = await new Client(server).signUp('large-room@test.dev', 'Ada')
  canvas = await (await owner.post('/api/canvases', { name: 'Large' })).json()
  const html = '<b class="tag" data-doop-prop="label">New</b>'
  const made = await owner.post(`/api/canvases/${canvas.id}/components`, { name: 'Tag', html, css: '.tag{color:teal}' })
  componentId = ((await made.json()) as { component: { id: string } }).component.id
  const rows = Array.from({ length: 400 }, (_, at) => `<doop-use component="Tag" label="Row ${at}"></doop-use>`)
  const body = `<!doctype html><html><head></head><body><p>before</p>${rows.join('')}</body></html>`
  frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Screen', html: body })).json()
}, 120_000)

afterAll(() => server?.stop())

async function join(composesFrames: boolean) {
  const messages: ServerMessage[] = []
  const socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
  socket.on('message', (data) => messages.push(JSON.parse(socketText(data)) as ServerMessage))
  await new Promise((resolve) => socket.once('open', resolve))
  const who = { clientId: `room-${Math.random()}`, name: 'Ada', kind: 'user' }
  socket.send(JSON.stringify({ type: 'join', canvasId: canvas.id, ...who, composesFrames }))
  /** the frame as this client was last sent it */
  const shown = () => {
    const sent = messages.flatMap((message) => {
      if (message.type === 'init') return message.canvas.frames
      return message.type === 'frame:updated' ? [message.frame] : []
    })
    return sent.filter(({ id, html }) => id === frame.id && html !== undefined).at(-1)?.html ?? ''
  }
  return { shown, close: () => socket.close() }
}

it.each([
  { client: 'composes', composes: true, edit: 'first', style: 'one' },
  { client: 'does not compose', composes: false, edit: 'second', style: 'two' },
])(
  'sends the frame, its edits and its component changes to a client that $client',
  async (given) => {
    const soon = { timeout: 15_000 }
    await expect.poll(held, soon).toBe(true)
    const client = await join(given.composes)
    try {
      await expect.poll(client.shown, soon).toMatch(/>Row 0<.*>Row 399</s)
      expect(client.shown().includes('{color:teal}')).toBe(!given.composes)

      const { frames } = (await (await owner.get(`/api/canvases/${canvas.id}`)).json()) as Canvas
      const edited = `<p>${given.edit}</p>`
      const html = frames.find(({ id }) => id === frame.id)!.html.replace(/<p>\w+<\/p>/, edited)
      expect((await owner.patch(`/api/frames/${frame.id}`, { html })).status).toBe(200)
      await expect.poll(client.shown, soon).toContain(edited)
      await expect.poll(held, soon).toBe(true)

      const template = { find: 'class="tag', replace: `class="tag ${given.style}` }
      const changed = await owner.patch(`/api/canvases/${canvas.id}/components/${componentId}`, template)
      expect(changed.status).toBe(200)
      await expect.poll(client.shown, soon).toContain(`class="tag ${given.style}`)
      expect(client.shown()).toContain(edited)
      expect(client.shown().includes('{color:teal}')).toBe(!given.composes)
    } finally {
      client.close()
    }
  },
  90_000,
)

/* More text than the server keeps written out (`largeViews`, server/canvas/frames/frameHtml.ts): some of these frames are held as
   their references alone. The test server refuses to write one out where it answers a request. */
it('opens frames nobody has read since they were written', async () => {
  const wide: Canvas = await (await owner.post('/api/canvases', { name: 'Wide' })).json()
  const path = `/api/canvases/${wide.id}`
  const text = '.'.repeat(100_000)
  const component = await owner.post(`${path}/components`, { name: 'Text', html: `<p>${text}</p>` })
  expect(await component.json()).toMatchObject({ component: { name: 'Text' } })
  const make = async (_: unknown, at: number) => {
    /* the first is longer than any one view may be */
    const uses = '<doop-use component="Text"></doop-use>'.repeat(at ? 50 : 90)
    const html = `<!doctype html><html><head></head><body><h1>Frame ${at}</h1>${uses}</body></html>`
    const answer = await owner.post(`${path}/frames`, { name: `Frame ${at}`, html })
    const frame = (await answer.json()) as Frame
    expect(frame).toMatchObject({ name: `Frame ${at}` })
    return frame
  }
  const made = await Promise.all(Array.from({ length: 8 }, make))
  await server.settleWrites()

  const open = async (query: string) => {
    const views: FrameViewPage['views'] = []
    while (views.length < made.length) {
      const ids = made.slice(views.length).map(({ id }) => `frameId=${id}`)
      const answer = await owner.get(`${path}/frame-views?${ids.join('&')}&version=1&${query}`)
      expect(answer.status).toBe(200)
      views.push(...((await answer.json()) as FrameViewPage).views)
    }
    return views
  }
  const sources = await open('mode=source&renderer=worker')
  const whole = await open('mode=source&renderer=server')
  const composed = await open('mode=composed')
  for (const [at, view] of sources.entries()) {
    const expanded = whole[at]!
    if (!at) {
      expect([view.kind, expanded.kind, composed[at]!.kind]).toEqual(['source', 'too-large', 'too-large'])
      continue
    }
    if (view.kind !== 'source' || expanded.kind !== 'expanded') throw new Error(`${view.kind}, ${expanded.kind}`)
    expect(view.digest).toBe(viewDigest(expanded.html))
    expect(expanded.html).toContain(`<h1>Frame ${at}</h1>`)
    expect(composed[at]).toMatchObject({ kind: 'composed', frameId: made[at]!.id })
  }
}, 90_000)
