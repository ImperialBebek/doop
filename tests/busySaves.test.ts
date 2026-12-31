// @vitest-environment happy-dom
import { expectText } from './support/expectText.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Canvas, ElementComment, Frame } from '../shared/types'
import { api } from '../src/lib/api'
import { dropComment } from '../src/lib/commentMove'
import { promptMakeComponent } from '../src/lib/components'
import { editorSession, openEditorSession } from '../src/lib/editorSession'
import { beginFrameSave } from '../src/lib/frameSaves'
import { resetLocalEdits } from '../src/lib/localEdits'
import { useStore } from '../src/lib/store'
import { noteTheirSave } from '../src/lib/theirSaves'

/* What the editor does with a frame save the server had no time for: a 503 with `Retry-After`, and nothing written
   (server/lib/retryLater.ts). The server is played by the test, and answers each request when it is told to. */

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

interface Request {
  method: string
  body: Record<string, unknown>
  take: () => void
  refuse: (status: number, headers?: Record<string, string>) => void
}

let requests: Request[]
let version: number

/** The request sent as number `n`, once it is. */
const request = (n: number) => vi.waitFor(() => requests[n] ?? Promise.reject(new Error(`request ${n} was not sent`)))
const busy = (sent: Request) => sent.refuse(503, { 'Retry-After': '0' })
/** No further request after the first `n`, with time to send one. */
const nothingSent = async (n: number) => {
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(requests).toHaveLength(n)
}
const fieldsOf = ({ body: { actor: _actor, ...fields } }: Request) => fields

beforeEach(() => {
  requests = []
  version = 10
  resetLocalEdits()
  openEditorSession('canvas-1')
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    const body = JSON.parse(expectText(init.body ?? '{}')) as Record<string, unknown>
    return new Promise<Response>((resolve) => {
      requests.push({
        method: init.method!,
        body,
        take: () => resolve(Response.json({ ...frame, ...body, updatedAt: ++version })),
        refuse: (status, headers) => resolve(Response.json({ error: 'no' }, { status, headers })),
      })
    })
  })
  useStore.setState({ canvas: { id: 'canvas-1', frames: [frame] } as unknown as Canvas })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('sends a save again until the server takes it', async () => {
  const saved = api.updateFrame(frame.id, { html: '<p>mine</p>' })
  busy(await request(0))
  busy(await request(1))
  ;(await request(2)).take()
  expect(await saved).toMatchObject({ html: '<p>mine</p>', updatedAt: 11 })
  expect(requests.map(fieldsOf)).toEqual(Array.from({ length: 3 }, () => ({ html: '<p>mine</p>' })))
})

it('sends a new frame again until the server takes it', async () => {
  const created = api.createFrame(frame.canvasId, { name: 'New', html: '<p>new</p>' })
  busy(await request(0))
  ;(await request(1)).take()
  expect(await created).toMatchObject({ name: 'New' })
  expect(requests.map(({ method }) => method)).toEqual(['POST', 'POST'])
})

it('sends a comment, a move, a link to an element, an instance and a restore again until the server takes them', async () => {
  const input = { snippet: '<p>', text: 'Look', x: 1, y: 2 }
  const sent = [
    api.addComment(frame.id, input),
    api.moveComment('comment-1', { frameId: frame.id, ...input }, () => true),
    api.ensureElementId(frame.id, 'body > p'),
    api.restoreFrameVersion(frame.id, 'version-1'),
    api.insertInstance(frame.id, { component: 'Button' }),
    api.changeInstances(frame.id, [{ instanceId: 'button', props: { label: 'Go' } }]),
    api.createComponent('canvas-1', { name: 'Card', frameId: frame.id, element: 'body > p' }, () => true),
    api.undeleteComponent('canvas-1', 'button'),
  ]
  for (const n of sent.keys()) busy(await request(n))
  for (const n of sent.keys()) (await request(sent.length + n)).take()
  await Promise.all(sent)
  expect(requests).toHaveLength(2 * sent.length)
})

it('sends a moved comment again only while its thread is where it was moved from', async () => {
  const thread = { id: 'thread-1', canvasId: 'canvas-1', text: 'Look', x: 1, y: 1 } as ElementComment
  const show = (comment: ElementComment) => useStore.setState({ comments: [comment] })
  show(thread)
  const moved = dropComment(thread, { x: 500, y: 500 })
  busy(await request(0))
  ;(await request(1)).take()
  await moved
  const overtaken = dropComment(thread, { x: 600, y: 600 })
  show({ ...thread, x: 9 })
  busy(await request(2))
  await overtaken
  show(thread)
  const older = dropComment(thread, { x: 700, y: 700 })
  const newer = dropComment(thread, { x: 800, y: 800 })
  busy(await request(3))
  await older
  ;(await request(4)).take()
  await newer
  expect(requests.map(({ body }) => body.x)).toEqual([500, 500, 600, 700, 800])
  expect(useStore.getState().notice).toBeNull()
})

it('makes a component of a picked element only while the frame is as it was picked in', async () => {
  promptMakeComponent(frame, 'body > p')
  busy(await request(0))
  ;(await request(1)).refuse(400)
  const told = () => vi.waitFor(() => expect(useStore.getState().notice).not.toBeNull())
  await told()
  useStore.setState({ notice: null })
  promptMakeComponent(frame, 'body > p')
  const again = await request(2)
  useStore.setState({ canvas: { id: 'canvas-1', frames: [{ ...frame, html: '<p>new</p><p>held</p>' }] } as never })
  busy(again)
  await told()
  expect(requests).toHaveLength(3)
})

it('names a picked element to the server once that has the document it was picked in', async () => {
  const save = api.updateFrame('frame-1', { html: '<h1>typed</h1><p>held</p>' })
  promptMakeComponent(frame, 'body > p')
  const typed = await request(0)
  await nothingSent(1)
  typed.take()
  await save
  expect((await request(1)).body).toMatchObject({ element: 'body > p' })
  requests[1]!.refuse(400)
})

it('names no element that was picked before a save on its way changed the document', async () => {
  const refused = () =>
    vi.waitFor(() =>
      expect(useStore.getState().notice).toMatchObject({
        text: expect.stringContaining('The frame changed meanwhile'),
      }),
    )
  const html = '<p>first</p><p>held</p>'
  useStore.setState({ notice: null })
  const save = api.updateFrame('frame-1', { html })
  promptMakeComponent(frame, 'body > p')
  ;(await request(0)).take()
  useStore.getState().upsertFrame(await save)
  await refused()

  /* code typed in the Inspector is on screen only once the room has it back */
  useStore.setState({ notice: null, canvas: { id: 'canvas-1', frames: [frame] } as unknown as Canvas })
  const { htmlDrafts } = editorSession()
  const change = { html, state: 'dirty' as const }
  htmlDrafts.setState({ 'frame-1': change })
  const finish = beginFrameSave('frame-1')
  promptMakeComponent(frame, 'body > p')
  htmlDrafts.setState({ 'frame-1': { state: 'saved' } })
  finish()
  await refused()
  await nothingSent(1)
})

it('sends an instance edit again only during the visit it was made in', async () => {
  const visit = openEditorSession(frame.canvasId)
  const changed = api.changeInstances(frame.id, [{ instanceId: 'button', props: { label: 'Go' } }])
  busy(await request(0))
  ;(await request(1)).take()
  await changed
  const left = api.changeInstances(frame.id, [{ instanceId: 'button', props: { label: 'Stay' } }])
  busy(await request(2))
  openEditorSession(frame.canvasId)
  await expect(left).rejects.toThrow()
  expect(requests).toHaveLength(3)
  expect(requests.map(({ body }) => body.actor)).toEqual(
    Array.from({ length: 3 }, () => ({ clientId: visit.instanceEditClientId })),
  )
})

it('gives up after five tries, with what the server said', async () => {
  const saved = expect(api.updateFrame(frame.id, { x: 1 })).rejects.toMatchObject({ status: 503 })
  for (let n = 0; n < 5; n++) busy(await request(n))
  await saved
  expect(requests).toHaveLength(5)
})

it('leaves any other failure alone, a 503 that does not say when to come back among them', async () => {
  for (const [n, status] of [503, 500, 422].entries()) {
    const saved = expect(api.updateFrame(frame.id, { x: n })).rejects.toMatchObject({ status })
    ;(await request(n)).refuse(status)
    await saved
  }
  expect(requests).toHaveLength(3)
})

it('never puts an older document over one saved after it', async () => {
  const older = api.updateFrame(frame.id, { html: '<p>older</p>' })
  const newer = api.updateFrame(frame.id, { html: '<p>newer</p>' })
  const [first, second] = [await request(0), await request(1)]
  second.take()
  await newer
  busy(first)
  expect(await older).toEqual(await newer)
  expect(requests).toHaveLength(2)
})

it('waits for a later save still on its way, and sends its own again if that one fails', async () => {
  const older = api.updateFrame(frame.id, { html: '<p>older</p>' })
  const newer = expect(api.updateFrame(frame.id, { html: '<p>newer</p>' })).rejects.toMatchObject({ status: 422 })
  const [first, second] = [await request(0), await request(1)]
  second.refuse(422)
  await newer
  busy(first)
  ;(await request(2)).take()
  expect(await older).toMatchObject({ html: '<p>older</p>' })
})

it('keeps a typed width after a resize queued behind a frame move', async () => {
  const move = api.updateFrame(frame.id, { x: 20 })
  const resize = api.updateFrame(frame.id, { x: 10, width: 110 })
  const typed = api.updateFrame(frame.id, { width: 200 })
  for (const n of [0, 1, 2]) (await request(n)).take()
  await Promise.all([move, resize, typed])
  expect(requests.map(fieldsOf)).toEqual([{ x: 20 }, { x: 10, width: 110 }, { width: 200 }])
})

it('sends again only the fields no later save took', async () => {
  const older = api.updateFrame(frame.id, { html: '<p>older</p>', width: 200 })
  const newer = api.updateFrame(frame.id, { width: 300 })
  const [first, second] = [await request(0), await request(1)]
  second.take()
  await newer
  busy(first)
  const again = await request(2)
  expect(fieldsOf(again)).toEqual({ html: '<p>older</p>' })
  again.take()
  await older
})

it('sends a save made against a version whole, and with that version', async () => {
  const older = api.updateFrame(frame.id, { html: '<p>older</p>' }, 5)
  const newer = api.updateFrame(frame.id, { html: '<p>newer</p>' })
  const [first, second] = [await request(0), await request(1)]
  second.take()
  await newer
  const refused = expect(older).rejects.toMatchObject({ status: 409 })
  busy(first)
  const again = await request(2)
  expect(fieldsOf(again)).toEqual({ html: '<p>older</p>', expectedUpdatedAt: 5 })
  again.refuse(409)
  await refused
})

it('sends it against the version it was made on once someone else has saved the frame', async () => {
  noteTheirSave({ ...frame, updatedAt: 4 })
  const saved = expect(api.updateFrame(frame.id, { html: '<p>mine</p>' })).rejects.toMatchObject({ status: 409 })
  busy(await request(0))
  const again = await request(1)
  expect(fieldsOf(again)).toEqual({ html: '<p>mine</p>' })
  noteTheirSave({ ...frame, updatedAt: 9 })
  busy(again)
  const last = await request(2)
  expect(fieldsOf(last)).toEqual({ html: '<p>mine</p>', expectedUpdatedAt: 5 })
  last.refuse(409)
  await saved
})

it('sends it against that version once its canvas is closed', async () => {
  const saved = api.updateFrame(frame.id, { html: '<p>mine</p>' })
  const first = await request(0)
  editorSession().dispose()
  busy(first)
  const again = await request(1)
  expect(fieldsOf(again)).toEqual({ html: '<p>mine</p>', expectedUpdatedAt: 5 })
  again.take()
  await saved
})

it('sends it against the version this page has saved since, once its canvas is closed', async () => {
  const before = api.updateFrame(frame.id, { name: 'Mine' })
  const saved = api.updateFrame(frame.id, { html: '<p>mine</p>' })
  const [first, second] = [await request(0), await request(1)]
  first.take()
  const { updatedAt } = await before
  editorSession().dispose()
  busy(second)
  const again = await request(2)
  expect(fieldsOf(again)).toEqual({ html: '<p>mine</p>', expectedUpdatedAt: updatedAt })
  again.take()
  await saved
})

it('leaves the saves of another frame out of it', async () => {
  useStore.setState({ canvas: { id: 'canvas-1', frames: [frame, { ...frame, id: 'frame-2' }] } as unknown as Canvas })
  const mine = api.updateFrame(frame.id, { html: '<p>mine</p>' })
  const other = api.updateFrame('frame-2', { html: '<p>other</p>' })
  const [first, second] = [await request(0), await request(1)]
  second.take()
  await other
  busy(first)
  ;(await request(2)).take()
  expect(await mine).toMatchObject({ html: '<p>mine</p>' })
})
