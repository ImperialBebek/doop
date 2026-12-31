import { socketText } from '../server/lib/socketText.ts'
import WebSocket from 'ws'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas, CanvasPageInfo, Frame, ServerMessage, WireFrame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/* A canvas opens one page at a time: the room's init carries every frame's
   metadata but only the opening page's HTML, `page:load` reads another page,
   and the room sends a frame's HTML only to browsers that loaded its page.
   The server reads and drops frame HTML per page. Started after a restart so
   nothing is in memory, with a short CANVAS_IDLE_MS so the sweep runs often. */

let server: Server
let owner: Client
let canvas: Canvas
let home: CanvasPageInfo
let other: CanvasPageInfo
let onHome: Frame
let onOther: Frame

beforeAll(async () => {
  const env = { CANVAS_IDLE_MS: '1500' }
  const first = await startServer(env)
  owner = await new Client(first).signUp('pages-lazy@test.dev', 'Page Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Paged' })).json()
  home = canvas.pages![0]!
  other = { id: 'other', name: 'Other' }
  const saved = await owner.put(`/api/canvases/${canvas.id}/pages`, {
    pages: [home, other],
    expectedPages: canvas.pages,
  })
  expect(saved.status).toBe(200)
  onHome = await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Home card', html: '<p>home</p>' })
  ).json()
  onOther = await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, {
      name: 'Other card',
      pageId: other.id,
      html: '<p>other</p>',
    })
  ).json()
  await first.stop({ keepData: true })
  server = await startServer(env, first.dataDir)
  owner = new Client(server)
  const signIn = await owner.post('/api/auth/sign-in/email', {
    email: 'pages-lazy@test.dev',
    password: 'password12345',
  })
  expect(signIn.status).toBe(200)
}, 120_000)

afterAll(() => server?.stop())

/** One browser in the canvas's room: what the server sent it, in order. */
class Room {
  messages: ServerMessage[] = []
  private socket: WebSocket
  private waiters: (() => void)[] = []

  constructor(join: { pageId?: string; frameId?: string }, onDemand = true) {
    this.socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    this.socket.on('open', () =>
      this.send({
        type: 'join',
        canvasId: canvas.id,
        clientId: `c-${Math.random()}`,
        name: 'Owner',
        kind: 'user',
        ...(onDemand ? { pagesOnDemand: true } : {}),
        ...join,
      }),
    )
    this.socket.on('message', (data) => {
      this.messages.push(JSON.parse(socketText(data)) as ServerMessage)
      for (const wake of this.waiters.splice(0)) wake()
    })
  }

  send(message: unknown) {
    this.socket.send(JSON.stringify(message))
  }

  /** the first message (from the start) of this type that `matches` */
  async next<T extends ServerMessage['type']>(
    type: T,
    matches: (message: Extract<ServerMessage, { type: T }>) => boolean = () => true,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const deadline = Date.now() + 8000
    for (;;) {
      const found = this.messages.find(
        (message): message is Extract<ServerMessage, { type: T }> =>
          message.type === type && matches(message as Extract<ServerMessage, { type: T }>),
      )
      if (found) return found
      if (Date.now() > deadline) throw new Error(`no ${type} message`)
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
        setTimeout(resolve, 200)
      })
    }
  }

  close() {
    this.socket.close()
  }
}

const framesOf = (frames: readonly WireFrame[]) => Object.fromEntries(frames.map((frame) => [frame.name, frame.html]))

/** pages with frame HTML in memory, as /healthz/store reports it */
async function pagesInMemory(): Promise<number> {
  return ((await (await fetch(`${server.base}/healthz/store`)).json()) as { pages: number }).pages
}

it('loads only the pages requested by a matching canvas route', async () => {
  const base = `/api/canvases/${canvas.id}`
  await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(0)
  expect((await owner.get(`${base}/members/`)).status).toBe(200)
  expect((await owner.get(`${base}/unknown-route`)).status).toBe(404)
  expect((await owner.req(`${base}/activity`, { method: 'HEAD' })).status).toBe(200)
  expect(await pagesInMemory()).toBe(0)

  const stack = await owner.put(`${base}/stack`, { frames: [{ id: onOther.id, z: 2 }] })
  expect(stack.status).toBe(200)
  expect(await pagesInMemory()).toBe(1)

  const whole = await owner.get(base)
  expect(whole.status).toBe(200)
  expect(await pagesInMemory()).toBe(2)
  await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(0)
}, 30_000)

it('reads no frame HTML for a route that needs none', async () => {
  const quiet: Canvas = await (await owner.post('/api/canvases', { name: 'Quiet' })).json()
  const base = `/api/canvases/${quiet.id}`
  const [first] = quiet.pages!
  expect((await owner.post(`${base}/frames`, { name: 'Card', html: '<p>card</p>' })).status).toBe(200)
  const { secret } = (await (await owner.post(`${base}/sync-keys`, { name: 'App' })).json()) as { secret: string }
  const synced = await fetch(`${server.base}/ingest/${secret}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      page: '/orders',
      title: 'Orders',
      url: 'https://app.example/orders',
      html: '<p>orders</p>',
    }),
  })
  expect(synced.status).toBe(200)
  await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(0)

  const cold = async (request: Promise<Response>) => {
    const answer = await request
    expect(answer.status, `${answer.url}: ${await answer.clone().text()}`).toBe(200)
    expect(await pagesInMemory(), answer.url).toBe(0)
    return answer
  }
  for (const path of ['people', 'skills', 'tokens', 'styleguide.md', 'guidelines/brand/history', 'github'])
    await cold(owner.get(`${base}/${path}`))
  expect(await (await cold(owner.get(`${base}/sync-keys`))).json()).toMatchObject([{ name: 'App', frames: 1 }])
  await cold(owner.get(`${base}/sync-flow`))
  await cold(owner.patch(base, { name: 'Renamed' }))
  await cold(owner.put(`${base}/guidelines/brand`, { markdown: '# Brand' }))
  await cold(owner.put(`${base}/pages`, { pages: [first, { id: 'two', name: 'Two' }], expectedPages: [first] }))
  await cold(owner.put(`${base}/publish`, { category: 'other', description: '' }))
  await cold(owner.delete(`${base}/publish`))
  await cold(owner.delete(base))
}, 30_000)

it('duplicates a canvas from what is stored, its prototype links following into its components', async () => {
  const source: Canvas = await (await owner.post('/api/canvases', { name: 'Linked' })).json()
  const base = `/api/canvases/${source.id}`
  const target: Frame = await (await owner.post(`${base}/frames`, { name: 'Target', html: '<p>there</p>' })).json()
  const html = `<nav><a data-doop-on="click" data-doop-action="navigate:${target.id}">Go</a></nav>`
  expect((await owner.post(`${base}/components`, { name: 'Nav', html })).status).toBe(200)
  const uses = '<main><doop-use component="Nav"></doop-use></main>'
  expect((await owner.post(`${base}/frames`, { name: 'Start', html: uses })).status).toBe(200)
  await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(0)

  const answer = await owner.post(`${base}/duplicate`, {})
  expect(answer.status).toBe(200)
  const { id } = (await answer.json()) as Canvas
  expect(await pagesInMemory()).toBe(0)

  const copy = (await (await owner.get(`/api/canvases/${id}`)).json()) as Canvas
  const copied = (name: string) => copy.frames.find((frame) => frame.name === name)!
  expect(copied('Start').html).toContain(`navigate:${copied('Target').id}"`)
  expect(JSON.stringify([copy.frames, copy.components])).not.toContain(target.id)
  await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(0)
}, 30_000)

it('sends the HTML of the opening page only, then reads another page on page:load', async () => {
  const room = new Room({ pageId: other.id })
  try {
    const init = await room.next('init')
    expect(init.loadedPageIds).toEqual([other.id])
    expect(framesOf(init.canvas.frames)).toEqual({ 'Home card': undefined, 'Other card': '<p>other</p>' })
    /* every frame's metadata comes along, the unloaded page's too */
    expect(init.canvas.frames.find((frame) => frame.id === onHome.id)).toMatchObject({ pageId: home.id, x: onHome.x })
    expect(init.canvas.frames.find((frame) => frame.id === onOther.id)?.pageId).toBe(other.id)
    expect(await pagesInMemory()).toBe(1)

    room.send({ type: 'page:load', pageId: home.id })
    const page = await room.next('page:frames')
    expect(page.pageId).toBe(home.id)
    expect(framesOf(page.frames)).toEqual({ 'Home card': '<p>home</p>' })
    expect(await pagesInMemory()).toBe(2)
  } finally {
    room.close()
  }
})

it('ignores actor reads on a canvas not kept in an actor: the room sends the HTML as before', async () => {
  const room = new Room({ pageId: other.id, actorReads: true, composesFrames: true } as { pageId: string })
  try {
    const init = await room.next('init')
    expect(init.actorReads).toBeUndefined()
    expect(init.loadedPageIds).toEqual([other.id])
    expect(framesOf(init.canvas.frames)).toMatchObject({ 'Other card': '<p>other</p>' })
  } finally {
    room.close()
  }
})

it('opens on the page of the frame a link names', async () => {
  const room = new Room({ frameId: onHome.id, pageId: other.id })
  try {
    const init = await room.next('init')
    expect(init.loadedPageIds).toEqual([home.id])
    expect(framesOf(init.canvas.frames)).toEqual({ 'Home card': '<p>home</p>', 'Other card': undefined })
  } finally {
    room.close()
  }
})

it('sends a frame without its HTML to a browser that has not loaded its page', async () => {
  const onlyOther = new Room({ pageId: other.id })
  const both = new Room({ pageId: other.id })
  try {
    await onlyOther.next('init')
    await both.next('init')
    both.send({ type: 'page:load', pageId: home.id })
    await both.next('page:frames')

    const edited = await owner.patch(`/api/frames/${onHome.id}`, { html: '<p>home, edited</p>' })
    expect(edited.status).toBe(200)
    const toBoth = await both.next('frame:updated', (message) => message.frame.id === onHome.id)
    expect(toBoth.frame.html).toBe('<p>home, edited</p>')
    const toOther = await onlyOther.next('frame:updated', (message) => message.frame.id === onHome.id)
    expect(toOther.frame.html).toBeUndefined()
    expect(toOther.frame.name).toBe('Home card')

    /* loading the page later reads the frame as it is now */
    onlyOther.send({ type: 'page:load', pageId: home.id })
    const page = await onlyOther.next('page:frames')
    expect(framesOf(page.frames)).toEqual({ 'Home card': '<p>home, edited</p>' })
  } finally {
    onlyOther.close()
    both.close()
  }
})

it('sends the frames of a page made after the join with their HTML', async () => {
  const room = new Room({ pageId: other.id })
  try {
    const init = await room.next('init')
    const fresh = { id: 'fresh', name: 'Fresh' }
    const saved = await owner.put(`/api/canvases/${canvas.id}/pages`, {
      pages: [...init.canvas.pages!, fresh],
      expectedPages: init.canvas.pages,
    })
    expect(saved.status).toBe(200)
    const made: Frame = await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, {
        name: 'Fresh card',
        pageId: fresh.id,
        html: '<p>new</p>',
      })
    ).json()
    const created = await room.next('frame:created', (message) => message.frame.id === made.id)
    expect(created.frame.html).toBe('<p>new</p>')
  } finally {
    room.close()
  }
})

it('sends the whole canvas to a join from before page loading (the native apps, an older tab)', async () => {
  const legacy = new Room({}, false)
  const paged = new Room({ pageId: home.id })
  try {
    const init = await legacy.next('init')
    expect(init.loadedPageIds).toEqual(init.canvas.pages!.map((page) => page.id))
    expect(framesOf(init.canvas.frames)).toMatchObject({
      'Home card': '<p>home, edited</p>',
      'Other card': '<p>other</p>',
    })
    expect(init.canvas.frames.every((frame) => typeof frame.html === 'string')).toBe(true)
    await paged.next('init')

    const edited = await owner.patch(`/api/frames/${onOther.id}`, { html: '<p>other, edited</p>' })
    expect(edited.status).toBe(200)
    const toLegacy = await legacy.next('frame:updated', (message) => message.frame.id === onOther.id)
    expect(toLegacy.frame.html).toBe('<p>other, edited</p>')
    const toPaged = await paged.next('frame:updated', (message) => message.frame.id === onOther.id)
    expect(toPaged.frame.html).toBeUndefined()
  } finally {
    legacy.close()
    paged.close()
  }
})

it('drops idle pages but keeps the page a browser is looking at', async () => {
  const room = new Room({ pageId: other.id })
  try {
    await room.next('init')
    room.send({ type: 'page:load', pageId: home.id })
    await room.next('page:frames')
    /* reading a page is not showing it: the home page goes idle, the one shown stays */
    await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(1)
    await room.next('page:dropped', (message) => message.pageId === home.id)
    expect(room.messages.some((message) => message.type === 'page:dropped' && message.pageId === other.id)).toBe(false)
  } finally {
    room.close()
  }
  await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(0)
}, 30_000)

it('keeps every page a browser shows, and lets go of one it stops showing', async () => {
  const room = new Room({ pageId: other.id })
  try {
    await room.next('init')
    room.send({ type: 'page:load', pageId: home.id })
    await room.next('page:frames')
    /* a prototype screen on the home page beside the editor's page: both stay */
    room.send({ type: 'pages:shown', pageIds: [other.id, home.id] })
    await new Promise((resolve) => setTimeout(resolve, 4000))
    expect(await pagesInMemory()).toBe(2)
    expect(room.messages.some((message) => message.type === 'page:dropped')).toBe(false)

    room.send({ type: 'pages:shown', pageIds: [other.id] })
    await room.next('page:dropped', (message) => message.pageId === home.id)
    expect(await pagesInMemory()).toBe(1)
  } finally {
    room.close()
  }
  await expect.poll(pagesInMemory, { timeout: 10_000, interval: 250 }).toBe(0)
}, 30_000)
