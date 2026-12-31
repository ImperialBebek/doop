// @vitest-environment happy-dom
import { expectText } from './support/expectText.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ActorFrame, CommittedWrite, FramesIndex, FramesRead } from '../actors/actor'
import type { Frame, ServerMessage, WireCanvas, WireFrame } from '../shared/types'
import { useCamera } from '../src/lib/camera'
import { beginLocalEdit } from '../src/lib/localEdits'
import { connect, disconnect, loadPages, loadFramePages } from '../src/lib/ws'
import { resetActorReads, setActorReadDeadline } from '../src/lib/actorReads'
import { resetActorConnection } from '../src/lib/actorFrames'
import { changeInstance } from '../src/lib/components'
import { openEditorSession } from '../src/lib/editorSession'
import { api } from '../src/lib/api'
import { frameHtmlReady } from '../src/lib/pages'
import { useStore } from '../src/lib/store'
import { until } from './support/until'

/* A browser that reads frames' HTML from the canvas's actor (src/lib/actorReads.ts,
   .context/reference/actor-writes.md), with the room and the actor played by the test: the room
   sends frames without HTML, the actor's reads bring it; other people's and agents' writes come
   as the actor's events and are read; page switches, reconnects, components and streams. */

type Sent = Record<string, unknown>

const PAGES = [
  { id: 'p1', name: 'One' },
  { id: 'p2', name: 'Two' },
]

function frame(id: string, pageId: string, html: string, updatedAt = 1): ActorFrame {
  return {
    id,
    canvasId: 'c1',
    pageId,
    name: id,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    html,
    createdAt: 1,
    updatedAt,
    updatedBy: 'Ada',
  }
}

/** what the actor holds */
let held: Map<string, ActorFrame>
let streaming: Set<string>
let lost: Set<string>
/** the canvas's components as the room's init carries them */
let components: (typeof BUTTON & { rev: number; renderRev?: number })[]
const BUTTON = {
  id: 'btn',
  name: 'Button',
  template: '',
  css: '',
  rawCss: '',
  head: [] as string[],
  props: [],
  slots: [],
  mainFrameId: null,
}
/** sockets an edit opened (src/lib/actorFrames.ts), and how the actor answers an edit there */
let editSockets: FakeSocket[]
let editAnswer: ((command: Sent) => unknown) | undefined
let room: FakeSocket | undefined
let actor: FakeSocket | undefined
let actorSockets: FakeSocket[]
let roomSockets: FakeSocket[]
let tickets: string[]
/** reads the actor holds back instead of answering */
let holdReads: boolean
let heldReads: { readId: string; ids: string[] }[]

function meta({ html: _html, ...rest }: ActorFrame): WireFrame {
  return rest
}

function canvas(): WireCanvas {
  return {
    id: 'c1',
    name: 'Canvas',
    ownerId: 'u1',
    frameStore: 'actor',
    pages: PAGES,
    frames: [...held.values()].map(meta),
    components,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as WireCanvas
}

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

    if (url.endsWith('/ws')) {
      roomSockets.push(this)
      room = roomSockets.at(-1)
    } else if (url.endsWith('actor-edit')) {
      editSockets.push(this)
    } else {
      actorSockets.push(this)
      actor = actorSockets.at(-1)
    }
    setTimeout(() => {
      this.onopen?.()
      /* the actor's first message, its index, comes as a task of its own */
      if (this === actor) setTimeout(() => this.deliver(index()), 0)
    }, 0)
  }
  send(data: string) {
    const message = JSON.parse(data) as Sent
    this.sent.push(message)
    if (this === actor && message.type === 'read') {
      const read = { readId: message.readId as string, ids: message.ids as string[] }
      if (holdReads) heldReads.push(read)
      else setTimeout(() => this.deliver(answer(read)), 0)
    }
    if (this === actor && message.type === 'index') setTimeout(() => this.deliver(index()), 0)
    if (editSockets.includes(this) && message.type === 'edit') {
      const reply = editAnswer?.(message)
      if (reply) setTimeout(() => this.deliver(reply), 0)
    }
  }
  deliver(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }
  close() {
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }
}

function index(): FramesIndex {
  return {
    type: 'frames-index',
    revision: 1,
    frames: [...held.values()].map((f) => ({ id: f.id, updatedAt: f.updatedAt, htmlLength: f.html.length })),
  }
}

function answer({ readId, ids }: { readId: string; ids: string[] }): FramesRead {
  const frames = ids.flatMap((id) => held.get(id) ?? [])
  return {
    type: 'frames-read',
    readId,
    revision: 1,
    frames,
    remaining: [],
    streaming: frames.filter((f) => streaming.has(f.id)).map((f) => f.id),
    failed: [],
    lost: frames.filter((f) => lost.has(f.id)).map((f) => f.id),
    components: 1,
  }
}

function event(frames: CommittedWrite['frames'], by?: string, requestId = 'r'): unknown {
  const source: CommittedWrite['source'] = by
    ? { kind: 'browser', requestId, by: { name: by, kind: 'user', color: '#000', clientId: by } }
    : { kind: 'command', requestId: 'r' }
  const committed: CommittedWrite = {
    type: 'committed-write',
    revision: 2,
    source,
    frames,
    designChanged: [],
    activity: [],
  }
  return { type: 'state_update', changes: { committed } }
}

function roomSays(message: ServerMessage) {
  room!.deliver(message)
}

function init(actorReads: boolean): ServerMessage {
  return {
    type: 'init',
    canvas: canvas(),
    loadedPageIds: [],
    ...(actorReads ? { actorReads: true as const } : {}),
    presences: [],
    activity: [],
    tasks: [],
    feedback: [],
    comments: [],
    decisions: [],
    proposals: [],
    selfColor: '#000',
    serverBuild: 'dev',
  }
}

/* The fake sockets answer on a 0 ms timer. Timers of the same delay run in the order they were set, so two
   0 ms turns let a message the client sends now be answered and handled: not a guess at how long that takes. */
const tick = async () => {
  for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
}
const htmlOf = (id: string) => useStore.getState().canvas?.frames.find((f) => f.id === id)?.html
const reads = () => actorSockets.flatMap((s) => s.sent).filter((m) => m.type === 'read')

async function open(actorReads = true) {
  connect('c1')
  await until(() => !!room?.sent.some((m) => m.type === 'join'))
  roomSays(init(actorReads))
}

beforeEach(() => {
  held = new Map([
    ['a', frame('a', 'p1', '<p>a</p>')],
    ['b', frame('b', 'p1', '<p>b</p>')],
    ['c', frame('c', 'p2', '<p>c</p>')],
  ])
  streaming = new Set()
  lost = new Set()
  components = []
  editSockets = []
  editAnswer = undefined
  room = actor = undefined
  actorSockets = []
  roomSockets = []
  tickets = []
  holdReads = false
  heldReads = []
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      tickets.push(url)
      const websocketUrl = url.includes('read=1') ? 'ws://actor-read' : 'ws://actor-edit'
      return Response.json({ websocketUrl, role: 'edit' })
    }),
  )
  useStore.setState({ canvas: null, stalePages: {}, pendingFrames: {}, activePageId: null, streams: {} })
})

afterEach(() => {
  disconnect()
  resetActorReads()
  resetActorConnection()
  setActorReadDeadline()
  vi.unstubAllGlobals()
})

it('asks for actor reads, opens on frames without HTML, and reads the page shown from the actor', async () => {
  await open()
  expect(room!.sent.find((m) => m.type === 'join')).toMatchObject({ actorReads: true, pagesOnDemand: true })
  await until(() => htmlOf('a') === '<p>a</p>' && htmlOf('b') === '<p>b</p>')
  const s = useStore.getState()
  expect(s.stalePages.p1).toBeUndefined()
  /* the page not shown is not read, and the room was asked for no page */
  expect(s.stalePages.p2).toBe(true)
  expect(reads().flatMap((m) => m.ids as string[])).toEqual(['a', 'b'])
  expect(room!.sent.some((m) => m.type === 'page:load')).toBe(false)
  /* the ticket asks to read: the server loads no frame for it */
  expect(tickets[0]).toContain('read=1')
})

it('reads another page when it is shown, and a page something waits on', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  await loadPages(['p2'])
  expect(htmlOf('c')).toBe('<p>c</p>')
  expect(room!.sent.some((m) => m.type === 'page:load')).toBe(false)
})

it('reads a frame another person or an agent changed, and leaves its own edits and field changes', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  const before = reads().length
  held.set('a', frame('a', 'p1', '<p>agent</p>', 2))
  actor!.deliver(event([{ id: 'a', change: 'updated', updatedAt: 2, htmlChanged: true }]))
  await until(() => htmlOf('a') === '<p>agent</p>')
  /* the room's metadata keeps that HTML */
  roomSays({
    type: 'frame:updated',
    frame: meta(frame('a', 'p1', '', 2)),
    actor: { name: 'x', kind: 'agent', color: '#000' },
  })
  expect(htmlOf('a')).toBe('<p>agent</p>')
  expect(useStore.getState().stalePages.p1).toBeUndefined()

  held.set('b', frame('b', 'p1', '<p>person</p>', 3))
  actor!.deliver(event([{ id: 'b', change: 'updated', updatedAt: 3, htmlChanged: true }], 'someone-else'))
  await until(() => htmlOf('b') === '<p>person</p>')
  const after = reads().length
  expect(after).toBe(before + 2)
  /* a move (fields alone) reads nothing */
  actor!.deliver(event([{ id: 'a', change: 'updated', updatedAt: 4, htmlChanged: false }]))
  await tick()
  expect(reads().length).toBe(after)
})

it('reads an edit another tab of this browser made: same clientId, another request id', async () => {
  await open()
  await until(() => htmlOf('b') === '<p>b</p>')
  const me = (room!.sent.find((m) => m.type === 'join') as { clientId: string }).clientId
  held.set('b', frame('b', 'p1', '<p>other tab</p>', 5))
  actor!.deliver(event([{ id: 'b', change: 'updated', updatedAt: 5, htmlChanged: true }], me, 'another-tabs-request'))
  await until(() => htmlOf('b') === '<p>other tab</p>')
})

it('never lays a read over this tab’s own edit on its way, and does not read the edit back', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  let sentEdit: Sent | undefined
  editAnswer = (command) => {
    sentEdit = command
    return undefined
  }
  useStore.getState().patchFrameLocal('a', { html: '<p>mine</p>' })
  const saving = api.updateFrame('a', { html: '<p>mine</p>' })
  await until(() => !!sentEdit)
  /* an agent's write lands meanwhile, and its read answers before the edit's own answer */
  held.set('a', frame('a', 'p1', '<p>agent</p>', 2))
  actor!.deliver(event([{ id: 'a', change: 'updated', updatedAt: 2, htmlChanged: true }]))
  await until(() => reads().some((m) => (m.ids as string[]).includes('a')) && !!actor!.sent.length)
  await tick()
  expect(htmlOf('a')).toBe('<p>mine</p>')
  /* the edit commits on top; its own event is not read back */
  held.set('a', frame('a', 'p1', '<p>mine</p>', 3))
  const readsBefore = reads().length
  actor!.deliver(
    event([{ id: 'a', change: 'updated', updatedAt: 3, htmlChanged: true }], 'Me', sentEdit!.requestId as string),
  )
  editSockets[0]!.deliver({ type: 'edited', requestId: sentEdit!.requestId, revision: 3, frame: held.get('a') })
  const saved = await saving
  expect(saved).toMatchObject({ html: '<p>mine</p>', updatedAt: 3 })
  await tick()
  expect(reads().length).toBe(readsBefore)
  expect(htmlOf('a')).toBe('<p>mine</p>')
})

it('keeps a local edit still waiting on its debounce over a read answer, and then saves it', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  /* the change is in the store; its save has not started yet */
  useStore.getState().patchFrameLocal('a', { html: '<p>typing</p>' })
  held.set('a', frame('a', 'p1', '<p>agent</p>', 2))
  actor!.deliver(event([{ id: 'a', change: 'updated', updatedAt: 2, htmlChanged: true }]))
  await until(() => reads().some((m) => (m.ids as string[]).includes('a')))
  await tick()
  expect(htmlOf('a')).toBe('<p>typing</p>')
  /* the debounce fires: the edit is saved as typed */
  let sentEdit: Sent | undefined
  editAnswer = (command) => {
    sentEdit = command
    const committed = frame('a', 'p1', '<p>typing</p>', 3)
    held.set('a', committed)
    return { type: 'edited', requestId: command.requestId, revision: 3, frame: committed }
  }
  const saved = await api.updateFrame('a', { html: '<p>typing</p>' })
  expect(sentEdit).toMatchObject({ type: 'edit', frameId: 'a', patch: { html: '<p>typing</p>' } })
  expect(saved).toMatchObject({ html: '<p>typing</p>', updatedAt: 3 })
  await tick()
  expect(htmlOf('a')).toBe('<p>typing</p>')
})

it('makes a page being read wait again for a frame a commit changed after its answer', async () => {
  holdReads = true
  await open()
  await until(() => heldReads.length === 1)
  const first = heldReads.shift()!
  /* the answer has room for one frame: the other comes next */
  actor!.deliver({ ...answer({ readId: first.readId, ids: ['a'] }), remaining: ['b'] })
  await until(() => heldReads.length === 1)
  /* a commit to the frame already answered, while the page is still read */
  held.set('a', frame('a', 'p1', '<p>a, newer</p>', 2))
  actor!.deliver(event([{ id: 'a', change: 'updated', updatedAt: 2, htmlChanged: true }]))
  actor!.deliver(answer(heldReads.shift()!))
  await tick()
  /* not shown with the older copy of a */
  expect(useStore.getState().stalePages.p1).toBe(true)
  await until(() => heldReads.length === 1)
  expect(heldReads[0]!.ids).toEqual(['a'])
  actor!.deliver(answer(heldReads.shift()!))
  await until(() => !useStore.getState().stalePages.p1)
  expect(htmlOf('a')).toBe('<p>a, newer</p>')
})

it('lets a stream’s chunk from the room end a frame’s wait, and keeps a read older than it out', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  holdReads = true
  held.set('d', frame('d', 'p1', '<p>older</p>', 6))
  const agent = { name: 'x', kind: 'agent' as const, color: '#000' }
  roomSays({ type: 'frame:created', frame: meta(held.get('d')!), actor: agent })
  expect(useStore.getState().pendingFrames.d).toBe(true)
  await until(() => heldReads.some((r) => r.ids.includes('d')))
  roomSays({
    type: 'frame:updated',
    frame: { ...meta(frame('d', 'p1', '', 7)), html: '<p>chunk</p>' },
    actor: agent,
  })
  expect(useStore.getState().pendingFrames.d).toBeUndefined()
  actor!.deliver(answer(heldReads.shift()!))
  await tick()
  expect(htmlOf('d')).toBe('<p>chunk</p>')
})

it('asks the room for the HTML once reads keep going unanswered, a fresh socket in between', async () => {
  setActorReadDeadline(40)
  holdReads = true
  await open()
  await until(() => roomSockets.length === 2 && !!room!.sent.some((m) => m.type === 'join'))
  /* the socket was opened again between the two timeouts, which did not reset the count */
  expect(actorSockets.length).toBe(2)
  expect(room!.sent.find((m) => m.type === 'join')).not.toHaveProperty('actorReads')
})

it('never shows a frame answered with placeholders: its page comes from the room', async () => {
  lost.add('b')
  await open()
  await until(() => room!.sent.some((m) => m.type === 'page:load' && m.pageId === 'p1'))
  expect(htmlOf('b')).not.toBe('<p>b</p>')
  roomSays({
    type: 'page:frames',
    pageId: 'p1',
    frames: [held.get('a')!, { ...held.get('b')!, html: '<p>b, by the server</p>' }] as Frame[],
  })
  expect(htmlOf('b')).toBe('<p>b, by the server</p>')
  expect(useStore.getState().stalePages.p1).toBeUndefined()
})

it('does not leave a frame the actor does not have waiting: the room sends its page', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  const ghost = frame('g', 'p1', '<p>only the server</p>', 4)
  roomSays({ type: 'frame:created', frame: meta(ghost), actor: { name: 'x', kind: 'agent', color: '#000' } })
  expect(useStore.getState().pendingFrames.g).toBe(true)
  await until(() => room!.sent.some((m) => m.type === 'page:load' && m.pageId === 'p1'))
  roomSays({ type: 'page:frames', pageId: 'p1', frames: [held.get('a')!, held.get('b')!, ghost] as Frame[] })
  expect(useStore.getState().pendingFrames.g).toBeUndefined()
  await loadPages(['p1'])
  expect(htmlOf('g')).toBe('<p>only the server</p>')
})

it('reads again on a rejoin the frames using a component whose markup changed meanwhile', async () => {
  components = [{ ...BUTTON, rev: 1 }]
  held.set('a', frame('a', 'p1', '<div data-doop-instance="btn">old</div>'))
  await open()
  await until(() => htmlOf('a')?.includes('old') === true)
  room!.close()
  await until(() => roomSockets.length === 2 && !!room!.sent.some((m) => m.type === 'join'))
  /* the frame's version is the same: only its component changed */
  held.set('a', frame('a', 'p1', '<div data-doop-instance="btn">new</div>'))
  components = [{ ...BUTTON, rev: 2, renderRev: 2 }]
  roomSays(init(true))
  await until(() => htmlOf('a')?.includes('new') === true)
})

it('reads nothing again for a component whose stylesheet alone changed', async () => {
  components = [{ ...BUTTON, rev: 1 }]
  held.set('a', frame('a', 'p1', '<div data-doop-instance="btn">x</div>'))
  await open()
  await until(() => htmlOf('a')?.includes('x') === true)
  const before = reads().length
  roomSays({
    type: 'component',
    id: 'btn',
    component: { ...BUTTON, rev: 2, renderRev: 1 },
    actor: { name: 'x', kind: 'agent', color: '#000' },
  } as unknown as ServerMessage)
  await tick()
  expect(reads().length).toBe(before)
})

it('reads a frame the room says was made, and keeps it from being saved until it is here', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  holdReads = true
  held.set('d', frame('d', 'p1', '<p>new</p>', 6))
  roomSays({ type: 'frame:created', frame: meta(held.get('d')!), actor: { name: 'x', kind: 'agent', color: '#000' } })
  expect(useStore.getState().pendingFrames.d).toBe(true)
  expect(frameHtmlReady(useStore.getState(), 'd')).toBe(false)
  /* the page itself still shows */
  expect(useStore.getState().stalePages.p1).toBeUndefined()
  await until(() => heldReads.some((r) => r.ids.includes('d')))
  actor!.deliver(answer(heldReads.shift()!))
  await until(() => htmlOf('d') === '<p>new</p>')
  expect(frameHtmlReady(useStore.getState(), 'd')).toBe(true)
})

it('takes the HTML of a read but not its fields when the room already brought later ones', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  holdReads = true
  held.set('a', frame('a', 'p1', '<p>v2</p>', 2))
  actor!.deliver(event([{ id: 'a', change: 'updated', updatedAt: 2, htmlChanged: true }]))
  await until(() => heldReads.length === 1)
  roomSays({
    type: 'frame:updated',
    frame: { ...meta(frame('a', 'p1', '', 3)), x: 50 },
    actor: { name: 'x', kind: 'agent', color: '#000' },
  })
  actor!.deliver(answer(heldReads.shift()!))
  await until(() => htmlOf('a') === '<p>v2</p>')
  expect(useStore.getState().canvas!.frames.find((f) => f.id === 'a')).toMatchObject({ x: 50, updatedAt: 3 })
})

it('catches up from the index when the actor socket opens again', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  const first = actor!
  first.close()
  /* changed while the socket was down: no event reached this browser */
  held.set('b', frame('b', 'p1', '<p>missed</p>', 9))
  await until(() => actor !== first)
  await until(() => htmlOf('b') === '<p>missed</p>')
  /* only what is newer is read again */
  expect(actor!.sent.filter((m) => m.type === 'read').flatMap((m) => m.ids as string[])).toEqual(['b'])
})

it('keeps the pages it read on a rejoin of the room and catches up through the actor', async () => {
  await open()
  await until(() => htmlOf('a') === '<p>a</p>')
  held.set('a', frame('a', 'p1', '<p>while away</p>', 7))
  room!.close()
  await until(() => roomSockets.length === 2 && !!room!.sent.some((m) => m.type === 'join'))
  roomSays(init(true))
  /* the page stays shown with what it held, and the actor's index brings what changed */
  expect(useStore.getState().stalePages.p1).toBeUndefined()
  await until(() => htmlOf('a') === '<p>while away</p>')
})

it('reads again the frames using a component that changed, and a frame the server rendered again', async () => {
  held.set('a', frame('a', 'p1', '<div data-doop-instance="btn">old</div>'))
  await open()
  await until(() => htmlOf('a')?.includes('old') === true)
  held.set('a', frame('a', 'p1', '<div data-doop-instance="btn">new</div>'))
  roomSays({
    type: 'component',
    id: 'btn',
    component: null,
    actor: { name: 'x', kind: 'agent', color: '#000' },
  })
  await until(() => htmlOf('a')?.includes('new') === true)
  /* the same version: an instance rendered again from its component writes no frame */
  held.set('b', frame('b', 'p1', '<p>b rendered again</p>'))
  roomSays({
    type: 'frame:updated',
    frame: meta(held.get('b')!),
    actor: { name: 'x', kind: 'agent', color: '#000' },
    rerender: true,
  })
  await until(() => htmlOf('b') === '<p>b rendered again</p>')
})

it('shows a stream’s chunks from the room, heals a partial read, and reads the end from the actor', async () => {
  held.set('a', frame('a', 'p1', '<p>partial</p><script>half'))
  streaming.add('a')
  await open()
  /* read mid-stream: healed, never a half-written script */
  await until(() => htmlOf('a') === '<p>partial</p>')
  const agent = { name: 'agent', kind: 'agent' as const, color: '#000' }
  roomSays({ type: 'frame:streaming', frameId: 'a', active: true, actor: agent })
  roomSays({
    type: 'frame:updated',
    frame: { ...meta(frame('a', 'p1', '', 2)), html: '<p>chunk</p>' },
    actor: agent,
  })
  expect(htmlOf('a')).toBe('<p>chunk</p>')
  const before = reads().length
  /* the chunk's commit is not read: the room carries the stream */
  actor!.deliver(event([{ id: 'a', change: 'updated', updatedAt: 2, htmlChanged: true }]))
  await tick()
  expect(reads().length).toBe(before)
  streaming.clear()
  held.set('a', frame('a', 'p1', '<p>done</p>', 3))
  roomSays({ type: 'frame:streaming', frameId: 'a', active: false, actor: agent })
  await until(() => htmlOf('a') === '<p>done</p>')
})

it('reads nothing from the actor when the room did not take actor reads', async () => {
  await open(false)
  await until(() => room!.sent.some((m) => m.type === 'page:load'))
  expect(actorSockets).toEqual([])
  expect(tickets).toEqual([])
})

it('never records an older instance baseline when the room announces a newer actor version before its HTML', async () => {
  const session = openEditorSession('c1')
  const save = vi.spyOn(api, 'changeInstances')
  try {
    await open()
    await until(() => htmlOf('a') === '<p>a</p>')
    roomSays({
      type: 'frame:updated',
      frame: meta(frame('a', 'p1', '', 2)),
      actor: { name: 'x', kind: 'agent', color: '#000' },
    })
    const current = () => useStore.getState().canvas!.frames.find((f) => f.id === 'a')!
    expect(current()).toMatchObject({ updatedAt: 2, html: '<p>a</p>' })
    expect(frameHtmlReady(useStore.getState(), 'a')).toBe(true)
    const confirmed = { ...current(), html: '<h1>Teammate</h1><p>New</p>', updatedAt: 3 }
    save.mockResolvedValueOnce({ frame: confirmed, missing: [] })
    await changeInstance(current(), { instanceId: 'abc123', props: { label: 'New' } })
    expect(htmlOf('a')).toBe(confirmed.html)
    expect(session.history.undo).toHaveLength(0)
    // The full reply is a confirmed baseline for the following edit.
    const next = { ...confirmed, html: '<h1>Teammate</h1><p>Next</p>', updatedAt: 4 }
    save.mockResolvedValueOnce({ frame: next, missing: [] })
    await changeInstance(current(), { instanceId: 'abc123', props: { label: 'Next' } })
    expect(session.history.undo).toMatchObject([{ before: { html: confirmed.html }, after: { html: next.html } }])
  } finally {
    save.mockRestore()
    session.dispose()
  }
})

it.each([true, false])('keeps undo only for a continuous chain of frame moves (continuous: %s)', async (continuous) => {
  const session = openEditorSession('c1')
  const save = vi.spyOn(api, 'changeInstances')
  try {
    await open()
    await until(() => htmlOf('a') === '<p>a</p>')
    const before = reads().length
    // An absent predecessor means that a document edit might have been missed.
    for (const [from, to] of [
      [continuous ? 1 : 2, 3],
      [3, 4],
    ] as const) {
      actor!.deliver(
        event([{ id: 'a', change: 'updated', previousUpdatedAt: from, updatedAt: to, htmlChanged: false }]),
      )
      roomSays({
        type: 'frame:updated',
        frame: { ...meta(frame('a', 'p1', '', to)), x: to },
        actor: { name: 'x', kind: 'agent', color: '#000' },
      })
    }
    const current = useStore.getState().canvas!.frames.find((f) => f.id === 'a')!
    expect(current).toMatchObject({ updatedAt: 4, html: '<p>a</p>' })
    const confirmed = { ...current, html: '<p>New</p>', updatedAt: 5 }
    save.mockResolvedValueOnce({ frame: confirmed, missing: [] })
    await changeInstance(current, { instanceId: 'abc123', props: { label: 'New' } })
    expect(htmlOf('a')).toBe(confirmed.html)
    expect(reads()).toHaveLength(before)
    expect(session.history.undo).toHaveLength(continuous ? 1 : 0)
  } finally {
    save.mockRestore()
    session.dispose()
  }
})

it('keeps another tab’s instance edit out of undo when both room updates arrive before the reply', async () => {
  // Two visits share a browser's localStorage. Capture the other tab's real
  // PATCH attribution and deliver its room message during this tab's save.
  const other = openEditorSession('c1')
  const theirs = frame('a', 'p1', '<h1>Theirs</h1><p>a</p>', 2) as Frame
  const both = frame('a', 'p1', '<h1>Theirs</h1><p>Mine</p>', 3) as Frame
  const clientId = (init: RequestInit) => JSON.parse(expectText(init.body)).actor.clientId as string
  const save = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ frame: theirs, missing: [] }))
  vi.stubGlobal('fetch', save)
  await api.changeInstances('a', [{ instanceId: 'header', props: { label: 'Theirs' } }])
  const otherId = clientId(save.mock.calls[0]![1])
  other.dispose()

  const session = openEditorSession('c1')
  try {
    await open(false)
    roomSays({ type: 'page:frames', pageId: 'p1', frames: [held.get('a')!, held.get('b')!] as Frame[] })
    expect(frameHtmlReady(useStore.getState(), 'a')).toBe(true)
    const before = useStore.getState().canvas!.frames.find((f) => f.id === 'a')!
    const author = { name: 'Ada', kind: 'user' as const, color: '#000' }
    save.mockImplementationOnce(async (_url, init) => {
      roomSays({ type: 'frame:updated', frame: theirs, actor: { ...author, clientId: otherId } })
      roomSays({ type: 'frame:updated', frame: both, actor: { ...author, clientId: clientId(init) } })
      return Response.json({ frame: both, missing: [] })
    })
    await changeInstance(before, { instanceId: 'abc123', props: { label: 'Mine' } })
    expect(htmlOf('a')).toBe(both.html)
    expect(session.history.undo).toHaveLength(0)
    expect(session.theirSaves.get('a')).toBe(theirs.updatedAt)
  } finally {
    session.dispose()
  }
})

/** Frame views, on a canvas not kept in an actor: the server answers every read (tests/actorViewsClient.test.ts has
 *  one that is). */
async function paged() {
  connect('c1')
  await until(() => room?.sent.some((m) => m.type === 'join'))
  expect(room!.sent[0]).toMatchObject({ frameViews: { mode: 'source', version: 1, ifEnabled: true } })
  const joined = init(false) as Extract<ServerMessage, { type: 'init' }>
  roomSays({
    ...joined,
    canvas: { ...joined.canvas, frameStore: undefined },
    frameViews: { mode: 'source', version: 1 },
  })
}

it('loads the active page nearest first, keeps it across pans and releases targeted reads on other pages', async () => {
  const session = openEditorSession('c1')
  useStore.setState({ selectedId: null, selectedIds: [] })
  useCamera.setState({ viewport: { x: 0, y: 0, zoom: 1 } })
  held.set('d', { ...frame('d', 'p2', '<p>cold</p>'), x: 30000 })
  held.set('far', { ...frame('far', 'p1', '<p>far</p>'), x: 20000 })
  const requests: string[][] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const query = new URL(url, 'https://example.org').searchParams
    const ids = query.getAll('frameId')
    requests.push(ids)
    const f = held.get(ids[0]!)!
    return Response.json({
      version: 1,
      views: [{ frameId: f.id, updatedAt: f.updatedAt, rendered: 0, html: f.html, kind: 'expanded' }],
    })
  })
  try {
    await paged()
    await until(() => htmlOf('a') && htmlOf('b'))
    expect(requests[0]).toEqual(['a', 'b', 'far'])
    expect(reads()).toHaveLength(0)
    await until(() => frameHtmlReady(useStore.getState(), 'far'))
    expect(htmlOf('far')).toBe('<p>far</p>')
    const current = useStore.getState()
    current.setCanvas(current.canvas)
    expect(frameHtmlReady(useStore.getState(), 'd')).toBe(false)
    await loadFramePages(['c'])
    expect(htmlOf('c')).toBe('<p>c</p>')
    expect(requests.flat()).not.toContain('d')
    const finish = beginLocalEdit('a')
    try {
      useStore.getState().patchFrameLocal('a', { html: '<p>local</p>' })
      useCamera.setState({ viewport: { x: -20000, y: 0, zoom: 1 } })
      await until(() => htmlOf('c') === '')
      expect(htmlOf('b')).toBe('<p>b</p>')
      expect(htmlOf('a')).toBe('<p>local</p>')
    } finally {
      finish()
    }
    useCamera.setState({ viewport: { x: 0, y: 0, zoom: 1 } })
    await loadFramePages(['d'])
    expect(htmlOf('a')).toBe('<p>local</p>')
    expect(htmlOf('far')).toBe('<p>far</p>')
    expect(requests).toEqual([['a', 'b', 'far'], ['b', 'far'], ['far'], ['c'], ['d']])
    useStore.getState().setActivePage('p2')
    await until(() => htmlOf('c') && htmlOf('a') === '')
    expect(frameHtmlReady(useStore.getState(), 'far')).toBe(false)
    expect(room!.sent.some((m) => m.type === 'page:load')).toBe(false)
  } finally {
    session.dispose()
    useCamera.setState({ viewport: { x: 0, y: 0, zoom: 1 } })
    useStore.getState().select(null)
  }
})

it('finishes a large page once, prioritizing the new view between batches after a pan', async () => {
  const session = openEditorSession('c1')
  useStore.setState({ selectedId: null, selectedIds: [] })
  useCamera.setState({ viewport: { x: 0, y: 0, zoom: 1 } })
  held.clear()
  for (let i = 0; i < 80; i++) {
    const id = String(i)
    held.set(id, { ...frame(id, 'p1', '<p>Frame ' + id + '</p>'), x: i * 2000 })
  }
  held.set('hidden', { ...frame('hidden', 'p1', '<p>Hidden</p>'), x: -4000, hidden: true })
  const batches: string[][] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const ids = new URL(url, 'https://example.org').searchParams.getAll('frameId')
    batches.push(ids)
    if (batches.length === 1) useCamera.setState({ viewport: { x: -79 * 2000, y: 0, zoom: 1 } })
    return Response.json({
      version: 1,
      views: ids.map((frameId) => ({
        frameId,
        updatedAt: 1,
        rendered: 0,
        html: held.get(frameId)!.html,
        kind: 'expanded',
      })),
    })
  })
  try {
    await paged()
    await until(() => Object.keys(useStore.getState().pendingFrames).every((id) => id === 'hidden'))
    expect(batches.flat()).not.toContain('hidden')
    useStore
      .getState()
      .setPages(
        [{ ...PAGES[0]!, sections: [{ id: 'flow', name: 'Flow', x: 0, y: 0, width: 200, height: 200 }] }, PAGES[1]!],
        'c1',
      )
    await until(() => [...held.keys()].every((id) => frameHtmlReady(useStore.getState(), id)))
    expect(batches[0]?.[0]).toBe('0')
    expect(batches[1]?.[0]).toBe('79')
    expect(batches.flat().sort()).toEqual([...held.keys()].sort())
    expect(htmlOf('0')).toBe('<p>Frame 0</p>')
  } finally {
    session.dispose()
    useCamera.setState({ viewport: { x: 0, y: 0, zoom: 1 } })
  }
})

it('paces automatic reads behind starting iframes without blocking a selection or a page switch', async () => {
  const session = openEditorSession('c1')
  useStore.setState({ selectedId: null, selectedIds: [] })
  const requests: string[][] = []
  vi.stubGlobal('fetch', async (url: string) => {
    const ids = new URL(url, 'https://example.org').searchParams.getAll('frameId')
    requests.push(ids)
    return Response.json({
      version: 1,
      views: ids.map((frameId) => ({
        frameId,
        kind: 'expanded',
        updatedAt: 1,
        rendered: 0,
        html: held.get(frameId)!.html,
      })),
    })
  })
  try {
    await paged()
    for (let i = 0; i < 24; i++) session.startingFrames.set('starting-' + i, performance.now())
    useStore.getState().select('b')
    await until(() => htmlOf('b'))
    expect(requests).toEqual([['b']])
    expect(htmlOf('a')).toBe('')
    // One iframe that never acknowledges its document eventually stops counting.
    session.startingFrames.set('starting-0', performance.now() - 10_000)
    await until(() => htmlOf('a'))
    expect(htmlOf('b')).toBe('<p>b</p>')
    session.startingFrames.set('starting-0', performance.now())
    useStore.getState().setActivePage('p2')
    await until(() => htmlOf('b') === '')
    session.startingFrames.clear()
    await until(() => htmlOf('c'))
    expect(requests).toEqual([['b'], ['a'], ['c']])
  } finally {
    session.dispose()
    useStore.getState().select(null)
  }
})

it('cancels a stale viewport response and keeps a stream snapshot read-only until its final document', async () => {
  const session = openEditorSession('c1')
  const agent = { name: 'agent', kind: 'agent' as const, color: '#111' }
  const signals: AbortSignal[] = []
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  held.delete('b')
  let partial = false
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    const f = held.get('a')!
    signals.push(options.signal!)
    if (signals.length === 1) await blocked
    return Response.json({
      version: 1,
      views: [
        {
          frameId: f.id,
          updatedAt: f.updatedAt,
          rendered: 0,
          html: f.html,
          kind: partial ? 'fallback' : 'expanded',
          readOnly: partial,
        },
      ],
    })
  })
  try {
    await paged()
    await until(() => signals.length === 1)
    held.set('a', frame('a', 'p1', '<p>updated</p>', 2))
    roomSays({ type: 'frame:updated', frame: meta(held.get('a')!), actor: agent })
    await until(() => signals[0]?.aborted && htmlOf('a') === '<p>updated</p>')
    release()
    await tick()
    expect(htmlOf('a')).toBe('<p>updated</p>')
    partial = true
    held.set('a', frame('a', 'p1', '<p>stream</p>', 2))
    roomSays({ type: 'frame:streaming', frameId: 'a', active: true, actor: agent })
    await until(() => htmlOf('a') === '<p>stream</p>')
    expect(frameHtmlReady(useStore.getState(), 'a')).toBe(false)
    partial = false
    held.set('a', frame('a', 'p1', '<p>final</p>', 2))
    roomSays({ type: 'frame:streaming', frameId: 'a', active: false, actor: agent })
    await until(() => htmlOf('a') === '<p>final</p>')
    expect(frameHtmlReady(useStore.getState(), 'a')).toBe(true)
  } finally {
    release()
    session.dispose()
  }
})

it('refreshes a refused HTML edit without losing the dirty draft or blocking another change', async () => {
  const { beginFrameSave } = await import('../src/lib/frameSaves')
  const session = openEditorSession('c1')
  held.delete('b')
  vi.stubGlobal('fetch', async () => {
    const { id, updatedAt, html } = held.get('a')!
    return Response.json({ version: 1, views: [{ frameId: id, updatedAt, rendered: 0, html, kind: 'expanded' }] })
  })
  let finish: (() => void) | undefined
  try {
    await paged()
    await until(() => htmlOf('a') === '<p>a</p>')
    finish = beginFrameSave('a')
    const draft = { html: '<p>mine</p>', state: 'dirty' as const }
    session.htmlDrafts.setState({ a: draft })
    held.set('a', frame('a', 'p1', '<p>theirs</p>', 2))
    roomSays({ type: 'frame:updated', frame: meta(held.get('a')!), actor: { name: 'x', kind: 'agent', color: '#000' } })
    expect(frameHtmlReady(useStore.getState(), 'a')).toBe(false)
    // The delayed save was refused by the loading guard. Its finally
    // releases the pending save, while the separate editor draft stays.
    finish()
    await until(() => frameHtmlReady(useStore.getState(), 'a'))
    expect(htmlOf('a')).toBe('<p>theirs</p>')
    expect(session.htmlDrafts.getState().a).toBe(draft)
  } finally {
    finish?.()
    session.dispose()
  }
})

it('supersedes an empty first read when a component changes without a frame stamp', async () => {
  const session = openEditorSession('c1')
  const signals: AbortSignal[] = []
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  held.delete('b')
  components = [{ ...BUTTON, rev: 1 }]
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    signals.push(options.signal!)
    const value = signals.length === 1 ? 'old' : 'current'
    if (value === 'old') await blocked
    return Response.json({
      version: 1,
      views: [{ frameId: 'a', updatedAt: held.get('a')!.updatedAt, rendered: 0, html: value, kind: 'expanded' }],
    })
  })
  try {
    await paged()
    await until(() => signals.length === 1)
    roomSays({
      type: 'component',
      id: 'btn',
      component: { ...BUTTON, rev: 2, renderRev: 2 },
      actor: { name: 'x', kind: 'agent', color: '#000' },
    } as unknown as ServerMessage)
    expect(signals[0]?.aborted).toBe(true)
    release()
    await until(() => htmlOf('a') === 'current')
    expect(frameHtmlReady(useStore.getState(), 'a')).toBe(true)
  } finally {
    release()
    session.dispose()
  }
})
