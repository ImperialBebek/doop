import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DryRunCommand, RunResult } from '../actors/actor.ts'
import type { HostActor } from '../server/canvas/actor/actorHost.ts'
import type { Actor, Frame, ServerMessage } from '../shared/types.ts'
import { withElement, type ElementSave } from './savedElement.ts'
import { changeOnItsWay } from './support/refusedChange.ts'

/* Texts somebody types in a frame while Postgres takes nothing: they are told that it was not saved, and it is once
   the editor sends it again (src/lib/elementSaves.ts). The app's own route and middleware, on a canvas the server
   writes and on one its actor writes, which the test plays. */

/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
vi.mock('../server/canvas/actor/actorClient.ts', () => ({
  actors: { CanvasActor: { get: vi.fn(), prepareWebsocket: vi.fn() } },
}))

const actions = await import('../server/canvas/actions.ts')
const { setActorCanvas } = await import('../server/canvas/actor/actorFrames.ts')
const { setHostActor } = await import('../server/canvas/actor/actorHost.ts')
const { noteAppliedBaseline } = await import('../server/canvas/actor/actorWriters.ts')
const { resting } = await import('../server/db/writes/commitQueue.ts')
const persist = await import('../server/db/persist.ts')
const { routeErrorAnswer } = await import('../server/http/http.ts')
const { detached } = await import('../server/db/writes/journal.ts')
const { canvasRefusal, notSaved, undoRequest } = await import('../server/http/middleware/errors.ts')
const { requestOperation } = await import('../server/http/middleware/operation.ts')
const { mountCommentRoutes } = await import('../server/canvas/routes/comments.ts')
const { mountFrameElementRoutes } = await import('../server/canvas/routes/frameElements.ts')
const { store } = await import('../server/canvas/store.ts')

const ada: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const page = (headline: string) => `<!doctype html><html><head></head><body>${headline}<p>From $10</p></body></html>`
const [LAUNCH, SUMMER] = ['Launch', 'Summer'].map((text) => `<h1 data-doop-id="title0">${text}</h1>`)
const SELECTOR = 'body > h1'

let server: Server
let base = ''
let canvasId: string
let frame: Frame

beforeAll(async () => {
  const app = express()
  app.use(express.json(), (req, _res, next) => {
    req.user = { id: 'ada', name: 'Ada' } as typeof req.user
    next()
  })
  app.use(requestOperation)
  mountFrameElementRoutes(app)
  mountCommentRoutes(app)
  app.use(undoRequest, notSaved, canvasRefusal, routeErrorAnswer)
  server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/frames`
})
afterAll(() => new Promise((resolve) => server.close(resolve)))

const open = (html: string) => {
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('texts', 'ada').id
  frame = actions.createFrame(canvasId, { name: 'Hero', html }, ada)!
}
afterEach(() => vi.restoreAllMocks())

async function send(method: string, path: string, body: object) {
  const response = await fetch(`${base}/${frame.id}/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const { code } = (await response.json()) as { code?: string }
  return { status: response.status, code, again: response.headers.get('retry-after') }
}
/** Save the headline, as the editor in one tab does. */
const save = (change: ElementSave) =>
  send('PATCH', 'elements/title0', { ...change, actor: { clientId: 'adas-browser', tab: 'adas-tab' } })
const NOT_SAVED = { status: 503, code: 'not_saved', again: '1' }

describe.each(['the server', 'its actor'])('on a canvas that %s writes', (writer) => {
  /** what happens while an element's id is being stored */
  let meanwhile = () => {}
  const run = vi.fn(async (command: DryRunCommand): Promise<RunResult> => {
    if (command.type !== 'stamp-element-id' && command.type !== 'edit-element') throw new Error(command.type)
    const { html: held, ...before } = store.getFrame(command.frameId)!
    const isStamp = command.type === 'stamp-element-id'
    const elementId = isStamp ? command.elementId! : command.element
    const change = isStamp ? { at: { selector: command.selector, version: 0 } } : command
    const html = withElement(held, elementId, change)!
    if (isStamp) meanwhile()
    const after = { ...before, updatedAt: before.updatedAt + 1 }
    const revision = 10 + run.mock.calls.length
    const left = { revision, html, issues: [], changed: [], moved: [], savedIds: [], tooLarge: false }
    return {
      revision,
      committed: true,
      answer: isStamp
        ? { ok: true, kind: 'frames', frames: [after], wrote: true, elementId, ...left }
        : { ok: true, frame: after, htmlLength: html.length, storedLength: html.length, repaired: false, ...left },
      effects: {
        frames: [{ id: frame.id, change: 'updated', before, after, htmlChanged: true }],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    }
  })

  const start = (html: string) => {
    open(html)
    run.mockClear()
    if (writer === 'the server') return
    setHostActor(() => ({ run }) as unknown as HostActor)
    setActorCanvas(canvasId, true)
    noteAppliedBaseline(canvasId, 10)
  }
  beforeEach(() => (meanwhile = () => {}))
  afterEach(() => setActorCanvas(canvasId, false))

  it('takes a text sent again after it was refused with a change of others', async () => {
    start(page(LAUNCH!))
    const change = { html: SUMMER, was: LAUNCH }
    const other = changeOnItsWay(canvasId)
    const first = save(change)
    /* changed here and to be stored after theirs, or not sent to the actor before that is */
    await vi.waitUntil(() => frame.html === page(SUMMER!) || [...resting].some(({ rests }) => rests.has(canvasId)))
    await other.refuse()
    expect(await first).toEqual(NOT_SAVED)
    expect(frame.html).toBe(page(LAUNCH!))
    expect(run).not.toHaveBeenCalled()

    expect(await save(change)).toMatchObject({ status: 200 })
    expect(frame.html).toBe(page(SUMMER!))
  })

  it.each([
    ['a text to type in', () => save({ at: { selector: SELECTOR, version: frame.updatedAt } })],
    ['an element to link to', () => send('POST', 'element-id', { selector: SELECTOR })],
  ])(
    'answers that %s has its id once that is stored, though a change of others is refused then',
    async (_what, ask) => {
      start(page('<h1>Launch</h1>'))
      let other: ReturnType<typeof changeOnItsWay> | undefined
      meanwhile = () => (other = detached(() => changeOnItsWay(canvasId)))
      vi.spyOn(persist, 'saveFrameNow').mockImplementationOnce(async () => meanwhile())
      const asked = ask()
      /* a worker finds the element first, and may have to start */
      await vi.waitUntil(() => other, { timeout: 10_000 })
      await other!.refuse()
      expect(await asked).toMatchObject({ status: 200 })
      expect(frame.html).toMatch(/<h1 data-doop-id="\w+">Launch<\/h1>/)
    },
  )
})

describe('a text opened on a canvas that the server writes', () => {
  beforeEach(() => open(page('<h1>Launch</h1>')))
  const at = (version = frame.updatedAt) => ({ selector: SELECTOR, version })

  it('is sent again while its id is not stored, with what was typed meanwhile', async () => {
    const opened = { at: at() }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const written = vi.spyOn(persist, 'saveFrameNow').mockRejectedValue(new Error('database unavailable'))
    expect(await save(opened)).toEqual(NOT_SAVED)
    expect(await save(opened)).toEqual(NOT_SAVED)
    written.mockResolvedValue()
    expect(await save({ ...opened, html: '<h1>Summer</h1>', was: '<h1>Launch</h1>' })).toMatchObject({ status: 200 })
    expect(frame.html).toBe(page(SUMMER!))
  })

  it('is shown to the room with its id, though what was typed with it is not stored', async () => {
    const heard: ServerMessage[] = []
    actions.wire(
      (_canvasId, message) => heard.push(structuredClone(message)),
      () => {},
    )
    let other: ReturnType<typeof changeOnItsWay> | undefined
    vi.spyOn(persist, 'saveFrameNow').mockImplementationOnce(async () => {
      other = detached(() => changeOnItsWay(canvasId))
    })
    const typed = save({ at: at(), html: '<h1>Summer</h1>', was: '<h1>Launch</h1>' })
    await vi.waitUntil(() => frame.html === page(SUMMER!))
    await other!.refuse()
    expect(await typed).toEqual(NOT_SAVED)
    expect(heard).toMatchObject([
      { type: 'frame:updated', frame: { html: page(LAUNCH!), updatedAt: frame.updatedAt }, actor: { tab: 'adas-tab' } },
    ])
  })

  it('gets its id from an editor that read the frame at a move which was then undone', async () => {
    const move = changeOnItsWay(canvasId, () => actions.updateFrame(frame.id, { x: 400 }, ada))
    const read = frame.updatedAt
    await move.refuse()
    expect(frame.updatedAt).toBeLessThan(read)
    expect(await save({ at: at(read) })).toMatchObject({ status: 200 })
    expect(frame.html).toBe(page(LAUNCH!))
  })

  it('gets none from an editor that shows a design which was undone', async () => {
    const redesign = page('<h1>New</h1><h1>Launch</h1>')
    const change = changeOnItsWay(canvasId, () => actions.updateFrame(frame.id, { html: redesign }, ada))
    const read = frame.updatedAt
    await change.refuse()
    expect(await save({ at: at(read) })).toMatchObject({ status: 409 })
    /* nor once the frame has moved on */
    actions.updateFrame(frame.id, { x: 400 }, ada)
    expect(frame.updatedAt).toBeGreaterThan(read)
    expect(await save({ at: at(read) })).toMatchObject({ status: 409 })
    expect(frame.html).toBe(page('<h1>Launch</h1>'))
  })
})
