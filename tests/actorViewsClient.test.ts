// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ActorView } from '../actors/actor'
import type { FrameView } from '../shared/frameViews'
import type { Frame, ServerMessage, WireCanvas, WireFrame } from '../shared/types'
import { getIdentity } from '../src/lib/identity'
import { beginLocalEdit, resetLocalEdits } from '../src/lib/localEdits'
import { useStore } from '../src/lib/store'
import { connect, disconnect } from '../src/lib/ws'
import { until } from './support/until'

/* A browser on a canvas kept in an actor reads its frames from that actor (src/lib/actorViews.ts), and from the
   server where the actor cannot show them. The room, the actor and the server are played by the test. */

type Sent = Record<string, unknown> & { type: string }

/** what the actor and the server each hold, as they answer it */
let held: Map<string, ActorView>
let served: Map<string, FrameView>
/** how the actor answers a read: with what it holds, not at all, or as one that does not know these reads */
let actorAnswers: 'views' | 'nothing' | 'error'
let rooms: FakeSocket[]
let actorSockets: FakeSocket[]
/** the frames each `frame-views` request asked the server for */
let serverReads: string[][]
/** how many tickets were asked for; `refused` answers with none */
let tickets: number
let refused: boolean

const view = (id: string, html: string, updatedAt = 1): ActorView => ({
  frameId: id,
  updatedAt,
  kind: 'expanded',
  html,
})
const meta = (id: string, updatedAt = 1) =>
  ({
    id,
    canvasId: 'c1',
    pageId: 'p1',
    name: id,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdAt: 1,
    updatedAt,
    updatedBy: 'Ada',
  }) as WireFrame

class FakeSocket {
  static OPEN = 1
  readyState = 1
  onopen?: () => void
  onerror?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void
  sent: Sent[] = []
  readonly url: string

  constructor(url: string) {
    this.url = url
    ;(url.endsWith('/ws') ? rooms : actorSockets).push(this)
    setTimeout(() => this.onopen?.(), 0)
  }
  send(data: string) {
    const message = JSON.parse(data) as Sent
    this.sent.push(message)
    if (message.type !== 'views' || actorAnswers === 'nothing') return
    const views = (message.ids as string[]).map((id) => held.get(id) ?? { frameId: id, kind: 'missing' as const })
    const answer =
      actorAnswers === 'views'
        ? { type: 'views-read', readId: message.readId, views }
        : { type: 'error', code: 'refused', message: 'This connection is read only' }
    setTimeout(() => this.deliver(answer), 0)
  }
  deliver(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }
}

const init = (frames: WireFrame[], frameStore?: 'actor'): ServerMessage => ({
  type: 'init',
  canvas: {
    id: 'c1',
    name: 'Canvas',
    ownerId: 'u1',
    frameStore,
    pages: [{ id: 'p1', name: 'One' }],
    frames,
    components: [],
    createdAt: 1,
    updatedAt: 1,
  } as unknown as WireCanvas,
  loadedPageIds: [],
  frameViews: { mode: 'source', version: 1 },
  presences: [],
  activity: [],
  tasks: [],
  feedback: [],
  comments: [],
  decisions: [],
  proposals: [],
  selfColor: '#000',
  serverBuild: 'dev',
})

const agent = { name: 'Agent', kind: 'agent' as const, color: '#000' }
const say = (message: ServerMessage) => rooms.at(-1)!.deliver(message)
const frameOf = (id: string) => useStore.getState().canvas?.frames.find((frame: Frame) => frame.id === id)
const htmlOf = (id: string) => (useStore.getState().pendingFrames[id] ? undefined : frameOf(id)?.html)
const actorReads = () => actorSockets.flatMap((s) => s.sent.filter((m) => m.type === 'views').map((m) => m.ids))

async function open({ onActor = true } = {}) {
  connect('c1')
  await until(() => !!rooms.at(-1)?.sent.some((m) => m.type === 'join'))
  say(
    init(
      [...held.keys()].map((id) => meta(id)),
      onActor ? 'actor' : undefined,
    ),
  )
}

beforeEach(() => {
  held = new Map(['a', 'b'].map((id) => [id, view(id, `<p>${id}</p>`)]))
  served = new Map(['a', 'b'].map((id) => [id, { ...view(id, `<p>${id} served</p>`), rendered: 0 } as FrameView]))
  actorAnswers = 'views'
  rooms = []
  actorSockets = []
  serverReads = []
  tickets = 0
  refused = false
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('fetch', async (url: string) => {
    const asked = new URL(url, 'https://example.org')
    if (asked.pathname.endsWith('/actor')) {
      tickets++
      if (refused) return Response.json({ error: 'canvas actor unavailable' }, { status: 503 })
      return Response.json({ websocketUrl: 'ws://actor-read', role: 'edit' })
    }
    const ids = asked.searchParams.getAll('frameId')
    serverReads.push(ids)
    return Response.json({ version: 1, views: ids.map((id) => served.get(id)) })
  })
  useStore.setState({ canvas: null, stalePages: {}, pendingFrames: {}, activePageId: null, streams: {} })
})

afterEach(() => {
  disconnect()
  resetLocalEdits()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it("reads a visit's first frames from the server, and from the actor after that", async () => {
  await onActor()
  expect(serverReads).toEqual([['a', 'b']])
  tell('a', 2)
  await until(() => htmlOf('a') === '<p>a 2</p>')
  expect(actorReads()).toEqual([['a']])
  expect(serverReads).toHaveLength(1)
  expect(tickets).toBe(1)
})

it('reads from the server on a canvas that is not kept in an actor', async () => {
  await open({ onActor: false })
  await until(() => htmlOf('a') === '<p>a served</p>')
  expect(tickets).toBe(0)
})

it('asks the server for the one frame the actor cannot show, and keeps the rest', async () => {
  await onActor()
  tell('a', 2)
  tell('b', 2)
  held.set('a', { frameId: 'a', kind: 'unavailable' })
  await until(() => htmlOf('a') === '<p>a served 2</p>' && htmlOf('b') === '<p>b 2</p>')
  expect(actorReads()).toEqual([['a', 'b']])
  expect(serverReads.at(-1)).toEqual(['a'])
})

it('leaves a frame being written to the server, and reads it from the actor once it is done', async () => {
  await onActor()
  served.set('a', {
    frameId: 'a',
    updatedAt: 1,
    rendered: 0,
    kind: 'fallback',
    html: '<p>half',
    readOnly: true,
    streaming: true,
  })
  say({ type: 'frame:streaming', frameId: 'a', active: true, actor: agent })
  await until(() => frameOf('a')?.html === '<p>half')
  expect(actorReads()).toEqual([])

  tell('a', 2)
  say({ type: 'frame:streaming', frameId: 'a', active: false, actor: agent })
  await until(() => htmlOf('a') === '<p>a 2</p>')
})

it('shows a version the actor has first only when the room tells of it', async () => {
  await onActor()
  tell('a', 2)
  held.set('a', view('a', '<p>a 3</p>', 3))
  await until(() => actorReads().length === 1)
  tell('b', 2)
  await until(() => htmlOf('b') === '<p>b 2</p>')
  expect(htmlOf('a')).toBeUndefined()
  tell('a', 3)
  await until(() => htmlOf('a') === '<p>a 3</p>')
  expect(frameOf('a')?.updatedAt).toBe(3)
  expect(serverReads).toHaveLength(1)
})

it("reads this tab's own save again from the actor, and leaves the frame open for edits meanwhile", async () => {
  await onActor()
  useStore.getState().patchFrameLocal('a', { html: '<p>typed</p>' })
  const answered = beginLocalEdit('a')
  tell('a', 2, { clientId: getIdentity().clientId })
  answered(2)
  expect(htmlOf('a')).toBe('<p>typed</p>')
  await until(() => htmlOf('a') === '<p>a 2</p>')
  expect(actorReads()).toEqual([['a']])
  expect(serverReads).toHaveLength(1)
})

it('reads from the server when there is no socket to be had, and stops asking after the second time', async () => {
  refused = true
  await open()
  await until(() => htmlOf('a') === '<p>a served</p>')
  for (const at of [2, 3, 4]) await servedAt(at)
  expect(tickets).toBe(2)
  expect(actorSockets).toEqual([])
})

it('reads from the server when the actor does not know these reads', async () => {
  actorAnswers = 'error'
  await onActor()
  await servedAt(2)
  expect(actorReads()).toHaveLength(1)
})

it('reads from the server when the actor stops answering, and stops asking after the second time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  actorAnswers = 'nothing'
  connect('c1')
  await settled(() => !!rooms.at(-1)?.sent.some((m) => m.type === 'join'))
  say(init([meta('a'), meta('b')], 'actor'))
  await settled(() => htmlOf('a') === '<p>a served</p>')
  for (const at of [2, 3, 4]) await servedAt(at, settled)
  expect(actorReads()).toHaveLength(2)
  expect(actorSockets.every((s) => s.readyState === 3)).toBe(true)
})

it('opens a socket the actor closed again', async () => {
  await onActor()
  actorSockets[0]!.close()
  await servedAt(2)
  await until(() => actorSockets.length === 2)
  tell('a', 3)
  await until(() => htmlOf('a') === '<p>a 3</p>')
  expect(serverReads).toHaveLength(2)
})

it('closes the actor socket with the canvas', async () => {
  await onActor()
  disconnect()
  expect(actorSockets[0]!.readyState).toBe(3)
})

/** Open the canvas and wait for its first frames, and then for the socket to its actor. */
async function onActor() {
  await open()
  await until(() => htmlOf('a') === '<p>a served</p>' && htmlOf('b') === '<p>b served</p>')
  await until(() => !!actorSockets[0]?.onmessage)
}

/** The room tells of a new version of a frame, which the actor and the server both hold. */
function tell(id: string, at: number, by: object = agent) {
  held.set(id, view(id, `<p>${id} ${at}</p>`, at))
  served.set(id, { ...view(id, `<p>${id} served ${at}</p>`, at), rendered: 0 } as FrameView)
  say({ type: 'frame:updated', frame: meta(id, at), actor: { ...agent, ...by } })
}

/** A new version that is shown as the server has it. */
async function servedAt(at: number, shown: (done: () => boolean) => Promise<unknown> = until) {
  tell('a', at)
  await shown(() => htmlOf('a') === `<p>a served ${at}</p>`)
}

/** `until` on faked timers. */
const settled = (done: () => boolean) =>
  vi.waitUntil(async () => (await vi.advanceTimersByTimeAsync(500), done()), { interval: 1, timeout: 5000 })
