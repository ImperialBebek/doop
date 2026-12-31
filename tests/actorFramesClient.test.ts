// @vitest-environment happy-dom
import { expectText } from './support/expectText.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types'
import { ApiError, api } from '../src/lib/api'
import { actorTakes, resetActorConnection } from '../src/lib/actorFrames'
import { openEditorSession } from '../src/lib/editorSession'
import { useStore } from '../src/lib/store'
import { noteTheirSave } from '../src/lib/theirSaves'

/* A browser's edit on a canvas kept in its actor (src/lib/actorFrames.ts), with the actor's
   socket and the server played by the test: what goes to the actor while the server writes and
   while the actor does (the ticket says which), and what the browser does with each answer while
   the actor runs its edits as commands (.context/reference/actor-writes.md): the frame
   it committed, a conflict as the app API's 409, and anything else saved through the app API. */

const frame: Frame = {
  id: 'frame-1',
  canvasId: 'canvas-1',
  name: 'Hero',
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html: '<p>held</p>',
  createdAt: 1,
  updatedAt: 5,
  updatedBy: 'Ada',
}

const LOST = Symbol('lost')

/** What the fake actor answers an edit with, by its request id. */
let answer: (command: { requestId: string; frameId: string; patch: Record<string, unknown> }) => unknown
let sent: Record<string, unknown>[]
let saves: { url: string; body: Record<string, unknown> }[]
/** how many saves through the app API the server answers 503 (the actor busy) before it takes one */
let busy: number

class FakeSocket {
  onopen?: () => void
  onerror?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: () => void
  constructor() {
    setTimeout(() => this.onopen?.(), 0)
  }
  send(data: string) {
    const command = JSON.parse(data) as { requestId: string; frameId: string; patch: Record<string, unknown> }
    sent.push(command)
    const reply = answer(command)
    /* the answer lost on the way: the socket closes with the edit unanswered */
    if (reply === LOST) setTimeout(() => this.close(), 0)
    else setTimeout(() => this.onmessage?.({ data: JSON.stringify(reply) }), 0)
  }
  close() {
    this.onclose?.()
  }
}

beforeEach(() => {
  sent = []
  saves = []
  busy = 0
  answer = ({ requestId }) => ({ type: 'edited', requestId, revision: 1, frame })
  openEditorSession('canvas-1')
  resetActorConnection()
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/actor?')) return Response.json({ websocketUrl: 'ws://actor' })
      const body = JSON.parse(expectText(init?.body ?? '{}')) as Record<string, unknown>
      saves.push({ url, body })
      if (busy > 0) {
        busy--
        return Response.json({ error: 'canvas busy, try again' }, { status: 503, headers: { 'Retry-After': '0' } })
      }
      return Response.json({ ...frame, ...body, updatedAt: 99 })
    }),
  )
  useStore.setState({ canvas: { id: 'canvas-1', frameStore: 'actor', frames: [frame] } as unknown as Canvas })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('takes the fields an edit runs with, rotation included, page moves and sign-off never', () => {
  expect(actorTakes({ x: 1 })).toBe(true)
  expect(actorTakes({ x: 1, rotation: 10 })).toBe(true)
  /* a page move is checked against the page list only the server holds current */
  expect(actorTakes({ pageId: 'p' })).toBe(false)
  expect(actorTakes({ approval: null })).toBe(false)
})

it('resolves with the frame the actor committed, and sends the version it was made against', async () => {
  answer = ({ requestId }) => ({ type: 'edited', requestId, revision: 3, frame: { ...frame, x: 7, updatedAt: 6 } })
  const saved = await api.updateFrame(frame.id, { x: 7 }, 5)
  expect(saved).toMatchObject({ x: 7, updatedAt: 6, html: '<p>held</p>' })
  expect(sent.at(-1)).toMatchObject({ type: 'edit', frameId: frame.id, patch: { x: 7 }, ifUpdatedAt: 5 })
  expect(saves).toEqual([])
})

it('turns a conflict into the app API’s 409, with the frame as it stands, and saves nothing elsewhere', async () => {
  const current = { ...frame, x: 3, updatedAt: 8 }
  answer = ({ requestId }) => ({ type: 'error', requestId, code: 'conflict', message: 'moved', frame: current })
  const error = await api.updateFrame(frame.id, { x: 9 }, 5).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ApiError)
  expect((error as ApiError).status).toBe(409)
  expect((error as ApiError).body.frame).toEqual(current)
  expect(saves).toEqual([])
})

it('saves through the app API what the actor sends back: a name it lacks, an unconfigured claim', async () => {
  for (const code of ['needs', 'unconfigured', 'definitions', 'refused']) {
    answer = ({ requestId }) => ({ type: 'error', requestId, code, message: code, names: ['Shared'] })
    const saved = await api.updateFrame(frame.id, { name: code })
    expect(saved).toMatchObject({ name: code, updatedAt: 99 })
    expect(saves.at(-1)).toMatchObject({ url: `/api/frames/${frame.id}`, body: { name: code } })
  }
})

it('fills the HTML of a committed frame the actor could not read back from what this browser holds', async () => {
  const { html: _html, ...fields } = frame
  answer = ({ requestId }) => ({ type: 'edited', requestId, revision: 4, frame: { ...fields, name: 'Renamed' } })
  expect(await api.updateFrame(frame.id, { name: 'Renamed' })).toMatchObject({ name: 'Renamed', html: '<p>held</p>' })
})

it('sends an edit whose answer was lost again under the same request id, and is answered once', async () => {
  await api.updateFrame(frame.id, { x: 1 })
  sent = []
  let tries = 0
  answer = ({ requestId }) =>
    ++tries === 1 ? LOST : { type: 'edited', requestId, revision: 9, repeated: true, frame: { ...frame, x: 4 } }
  expect(await api.updateFrame(frame.id, { x: 4 })).toMatchObject({ x: 4 })
  expect(sent).toHaveLength(2)
  expect(sent[1]!.requestId).toBe(sent[0]!.requestId)
  expect(saves).toEqual([])
})

it.each([
  ['a document', { html: '<p>mine</p>' }, 5],
  ['a move', { x: 4 }, undefined],
])('checks the version of %s that somebody else overtook before it went out: %o', async (_what, patch, version) => {
  answer = ({ requestId }) => ({ type: 'edited', requestId, revision: 3, frame: { ...frame, ...patch } })
  const saving = api.updateFrame(frame.id, patch)
  /* while the socket is being opened */
  noteTheirSave({ id: frame.id, updatedAt: 6 })
  await saving
  expect(sent.map(({ ifUpdatedAt }) => ifUpdatedAt)).toEqual([version])
})

it('sends the same edit again whatever somebody else has saved since', async () => {
  answer = () => {
    noteTheirSave({ id: frame.id, updatedAt: 7 })
    return LOST
  }
  await api.updateFrame(frame.id, { html: '<p>mine</p>' })
  expect(sent.map(({ ifUpdatedAt }) => ifUpdatedAt)).toEqual([undefined, undefined])
  expect(saves.map(({ body }) => body.expectedUpdatedAt)).toEqual([undefined])
})

it('sends it through the app API under the same request id when the actor stays silent', async () => {
  await api.updateFrame(frame.id, { x: 1 })
  sent = []
  answer = () => LOST
  expect(await api.updateFrame(frame.id, { x: 5 }, 6)).toMatchObject({ x: 5 })
  expect(sent).toHaveLength(2)
  expect(saves).toEqual([
    {
      url: `/api/frames/${frame.id}`,
      body: expect.objectContaining({ x: 5, expectedUpdatedAt: 6, requestId: sent[0]!.requestId }),
    },
  ])
})

it('sends it through the app API again under the same id while the server answers 503, after Retry-After', async () => {
  await api.updateFrame(frame.id, { x: 1 })
  sent = []
  saves = []
  answer = () => LOST
  busy = 2
  /* the third try lands (a commit kept meanwhile would be answered as committed): no failure */
  expect(await api.updateFrame(frame.id, { x: 6 }, 6)).toMatchObject({ x: 6 })
  expect(saves).toHaveLength(3)
  for (const save of saves) expect(save.body.requestId).toBe(sent[0]!.requestId)
})

it('gives up after three tries the server answers 503, with that 503', async () => {
  await api.updateFrame(frame.id, { x: 1 })
  saves = []
  answer = () => LOST
  busy = 5
  await expect(api.updateFrame(frame.id, { x: 7 }, 6)).rejects.toMatchObject({ status: 503, retryAfterS: 0 })
  expect(saves).toHaveLength(3)
  expect(new Set(saves.map((save) => save.body.requestId)).size).toBe(1)
})

it('saves through the app API, in a request that outlives the page, once the page is left', async () => {
  window.dispatchEvent(new Event('pagehide'))
  await api.updateFrame(frame.id, { html: '<p>mine</p>' })
  window.dispatchEvent(new Event('pageshow'))
  expect(sent).toEqual([])
  expect(saves.map(({ body }) => body.html)).toEqual(['<p>mine</p>'])
  expect(vi.mocked(fetch).mock.calls.at(-1)![1]).toMatchObject({ keepalive: true })
})

it('saves a page move through the app API, not on the actor', async () => {
  answer = ({ requestId }) => ({ type: 'edited', requestId, revision: 2, frame: { ...frame, x: 1 } })
  await api.updateFrame(frame.id, { x: 1 })
  sent = []
  saves = []
  await api.updateFrame(frame.id, { pageId: 'page-2' }, 5)
  expect(sent).toEqual([])
  expect(saves).toEqual([{ url: `/api/frames/${frame.id}`, body: expect.objectContaining({ pageId: 'page-2' }) }])
})

it('never answers a frame with an empty document when the actor could not read it back', async () => {
  const { html: _html, ...fields } = frame
  answer = ({ requestId }) => ({ type: 'edited', requestId, revision: 4, frame: { ...fields, x: 3 } })
  /* the HTML this browser sent */
  expect((await api.updateFrame(frame.id, { html: '<p>sent</p>' })).html).toBe('<p>sent</p>')
  /* none sent: the copy it holds */
  expect((await api.updateFrame(frame.id, { x: 3 })).html).toBe('<p>held</p>')
  /* no copy either: left unloaded, never '' */
  useStore.setState({ canvas: { id: 'canvas-1', frameStore: 'actor', frames: [] } as unknown as Canvas })
  const unloaded = await api.updateFrame(frame.id, { x: 3 })
  expect('html' in unloaded).toBe(false)
})
