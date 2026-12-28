import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Actor } from '../shared/types.ts'
import type { ActorFrame, BrowserEditResult, CommittedWrite, RenderedFrames, ReplacedHtml } from '../actors/actor.ts'
import { filedVersions } from './support/persistStandIn.ts'
import { changeOnItsWay } from './support/refusedChange.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
const current = vi.hoisted(() => ({ actor: undefined as unknown }))
vi.mock('../server/canvas/actor/actorClient.ts', () => ({
  actors: { CanvasActor: { get: () => current.actor, prepareWebsocket: vi.fn() } },
}))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const host = await import('../server/canvas/actor/actorHost.ts')
import type { HostActor } from '../server/canvas/actor/actorHost.ts'
import type { BrowserEditActor } from '../server/canvas/actor/actorBrowserEdits.ts'
const writers = await import('../server/canvas/actor/actorWriters.ts')
const { setActorCanvas } = await import('../server/canvas/actor/actorFrames.ts')
const browser = await import('../server/canvas/actor/actorBrowserEdits.ts')
const { unloadHtml } = await import('../server/canvas/frames/frameHtml.ts')
const { detached, restOn, transaction } = await import('../server/db/writes/journal.ts')
const { committing } = await import('../server/db/writes/commitQueue.ts')

/* A browser's commit on an actor canvas, on the server's side (server/canvas/actor/actorBrowserEdits.ts),
   against an actor played by the test: delivered to the feeder at once; a document read only
   where the HTML changed; the version of a frame out of memory filed with the edit, in the lane,
   once, or said in one line when what it replaced cannot be had; and the app API's way in for a
   lost answer, bounded. */

const ada: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
let canvasId: string
let frameId: string
let played: {
  renderedFrames: ReturnType<typeof vi.fn>
  replacedHtml: ReturnType<typeof vi.fn>
  browserEdit: ReturnType<typeof vi.fn>
  index: ReturnType<typeof vi.fn>
  content: ReturnType<typeof vi.fn>
}

beforeEach(() => {
  filedVersions.length = 0
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas(`browser commits ${Math.random()}`, 'ada').id
  frameId = actions.createFrame(canvasId, { name: 'One', html: '<main><h1>One</h1></main>' }, ada)!.id
  played = {
    renderedFrames: vi.fn(async (): Promise<RenderedFrames> => {
      throw new Error('not expected')
    }),
    replacedHtml: vi.fn(async (): Promise<ReplacedHtml[]> => []),
    browserEdit: vi.fn(),
    index: vi.fn(),
    content: vi.fn(async () => {
      throw new Error('a browser commit reads no content')
    }),
  }
  current.actor = played
  host.setHostActor(() => played as unknown as HostActor)
  browser.setBrowserEditActor(() => played as unknown as BrowserEditActor)
  setActorCanvas(canvasId, true)
  writers.noteAppliedBaseline(canvasId, 10)
})

afterEach(() => {
  setActorCanvas(canvasId, false)
  vi.restoreAllMocks()
})

const fields = (extra: Partial<ActorFrame> = {}): Omit<ActorFrame, 'html'> => {
  const { html: _html, ...rest } = store.getFrame(frameId)! as ActorFrame
  return { ...rest, updatedAt: rest.updatedAt + 100, ...extra }
}

function event(revision: number, htmlChanged: boolean, after: Omit<ActorFrame, 'html'>): CommittedWrite {
  return {
    type: 'committed-write',
    revision,
    source: { kind: 'browser', requestId: `r${revision}`, by: ada },
    frames: [{ id: frameId, change: 'updated', updatedAt: after.updatedAt, htmlChanged, after }],
    designChanged: htmlChanged ? [frameId] : [],
    activity: [],
  }
}

it('keeps history readable during an actor outage and retries on the next read', async () => {
  const frame = store.getFrame(frameId)!
  const pendingPropertyVersion = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(null)
  current.actor = { pendingPropertyVersion }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await expect(browser.recoverPropertyVersion(frame)).resolves.toBeUndefined()
  expect(warn).toHaveBeenCalledOnce()
  await browser.recoverPropertyVersion(frame)
  expect(pendingPropertyVersion).toHaveBeenCalledTimes(2)
  expect(warn).toHaveBeenCalledOnce()
})

it('files a fields-only edit from the event alone, reading no document', async () => {
  await browser.deliverBrowserCommit(canvasId, event(11, false, fields({ name: 'Renamed', x: 40 })))
  expect(store.getFrame(frameId)).toMatchObject({ name: 'Renamed', x: 40 })
  expect(played.renderedFrames).not.toHaveBeenCalled()
  expect(played.replacedHtml).not.toHaveBeenCalled()
  /* it carries no answer, yet a browser's edit changes no definitions or tokens: no content read */
  expect(played.content).not.toHaveBeenCalled()
})

const was = { width: 640, height: 480, updatedAt: 1, updatedBy: 'Ada' }

it('files the version of a frame out of memory with the edit, from what it replaced, once', async () => {
  const committed = event(11, true, fields({ name: 'Redrawn' }))
  unloadHtml(store.getFrame(frameId)!)
  played.replacedHtml.mockResolvedValue([{ frameId, html: '<main><h1>One</h1></main>', ...was }])
  await browser.deliverBrowserCommit(canvasId, committed)
  expect(writers.appliedRevision(canvasId)).toBe(11)
  expect(store.getFrame(frameId)!.name).toBe('Redrawn')
  expect(played.replacedHtml).toHaveBeenCalledWith(11, [frameId])
  await vi.waitFor(() => expect(filedVersions).toHaveLength(1))
  /* the same commit again (the app API's answer): already in memory, nothing read or filed */
  await browser.deliverBrowserCommit(canvasId, committed)
  /* a revision already applied is answered at once; one turn lets anything it might have started run */
  await new Promise((resolve) => setImmediate(resolve))
  expect(played.replacedHtml).toHaveBeenCalledTimes(1)
  expect(filedVersions).toMatchObject([{ frameId, html: '<main><h1>One</h1></main>' }])
})

it('files the version all the same when the frame’s page is read in while what it replaced is read', async () => {
  const committed = event(11, true, fields({ name: 'Redrawn' }))
  unloadHtml(store.getFrame(frameId)!)
  played.replacedHtml.mockImplementation(async () => {
    /* the page is read in meanwhile: the frame's HTML is in memory by the time the edit is filed */
    store.getFrame(frameId)!.html = '<main><h1>Read in</h1></main>'
    return [{ frameId, html: '<main><h1>One</h1></main>', ...was }]
  })
  await browser.deliverBrowserCommit(canvasId, committed)
  expect(store.getFrame(frameId)!.name).toBe('Redrawn')
  await vi.waitFor(() => expect(filedVersions).toHaveLength(1))
  expect(filedVersions).toMatchObject([{ frameId, html: '<main><h1>One</h1></main>' }])
})

it('says in one line that no version is filed when what it replaced is no longer kept', async () => {
  const committed = event(11, true, fields())
  unloadHtml(store.getFrame(frameId)!)
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  await browser.deliverBrowserCommit(canvasId, committed)
  await browser.deliverBrowserCommit(canvasId, committed)
  expect(writers.appliedRevision(canvasId)).toBe(11)
  expect(said).toHaveBeenCalledTimes(1)
  expect(String(said.mock.calls[0]![0])).toMatch(/no version filed.*no longer kept/)
  expect(filedVersions).toEqual([])
})

it('applies the edit without a version when what it replaced is not read in time', async () => {
  const committed = event(11, true, fields({ name: 'Late' }))
  unloadHtml(store.getFrame(frameId)!)
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  played.replacedHtml.mockImplementation(() => new Promise<ReplacedHtml[]>(() => {}))
  host.feederLimits.replacedMs = 50
  try {
    await browser.deliverBrowserCommit(canvasId, committed)
  } finally {
    host.feederLimits.replacedMs = 5_000
  }
  expect(writers.appliedRevision(canvasId)).toBe(11)
  expect(store.getFrame(frameId)!.name).toBe('Late')
  expect(said).toHaveBeenCalledTimes(1)
  expect(String(said.mock.calls[0]![0])).toMatch(/no version filed.*could not be read/)
  expect(filedVersions).toEqual([])
})

it('answers a repeat already in memory through the app API without reading anything', async () => {
  const after = fields({ name: 'Once' })
  await browser.deliverBrowserCommit(canvasId, event(11, false, after))
  const said = vi.spyOn(console, 'error')
  played.browserEdit.mockResolvedValue({
    reply: { type: 'edited', requestId: 'r11', revision: 11, repeated: true, frame: { ...after, html: '<p>now</p>' } },
    event: event(11, true, after),
  } satisfies BrowserEditResult)
  const through = await browser.editThroughActor(canvasId, frameId, { name: 'Once', requestId: 'r11' }, 'r11', ada)
  expect(through).toMatchObject({ frame: { id: frameId, name: 'Once' } })
  expect(played.renderedFrames).not.toHaveBeenCalled()
  expect(played.replacedHtml).not.toHaveBeenCalled()
  expect(said).not.toHaveBeenCalled()
})

it('files a new edit through the app API with the frame the actor answered, reading no document', async () => {
  const after = fields({ name: 'Through' })
  played.browserEdit.mockResolvedValue({
    reply: {
      type: 'edited',
      requestId: 'r11',
      revision: 11,
      frame: { ...after, html: '<main><h2>Through</h2></main>' },
    },
    event: event(11, true, after),
  } satisfies BrowserEditResult)
  const through = await browser.editThroughActor(
    canvasId,
    frameId,
    { html: '<main><h2>Through</h2></main>', requestId: 'r11' },
    'r11',
    ada,
  )
  expect(through).toMatchObject({ frame: { html: '<main><h2>Through</h2></main>', name: 'Through' } })
  expect(played.renderedFrames).not.toHaveBeenCalled()
})

it('hands no edit on that was made on top of a change Postgres then refuses, and says so', async () => {
  const other = changeOnItsWay(canvasId)
  await vi.waitFor(() => expect(committing(canvasId)).toBe(true))
  const edited = expect(
    transaction(async () => browser.editThroughActor(canvasId, frameId, { x: 40 }, 'r11', ada)),
  ).rejects.toMatchObject({ code: 'not_saved' })
  await other.refuse()
  await edited
  expect(played.browserEdit).not.toHaveBeenCalled()
})

it('answers an edit the actor took as done, though others lose a change of the canvas meanwhile', async () => {
  const after = fields({ name: 'Through' })
  played.browserEdit.mockImplementation(async () => {
    await detached(() => changeOnItsWay(canvasId)).refuse()
    const frame = { ...after, html: '<main><h2>Through</h2></main>' }
    return { reply: { type: 'edited', requestId: 'r11', revision: 11, frame }, event: event(11, true, after) }
  })
  const through = await transaction(async () => {
    restOn(canvasId)
    return browser.editThroughActor(canvasId, frameId, { name: 'Through' }, 'r11', ada)
  })
  expect(through).toMatchObject({ frame: { name: 'Through' } })
})

it.each(['committed', 'repeated'])('answers a property edit the actor has %s as done just the same', async (kind) => {
  const frame = store.getFrame(frameId)!
  const other = changeOnItsWay(canvasId)
  current.actor = {
    propertyEdit: async () => {
      await other.refuse()
      return { kind, version: frame.updatedAt, changed: true }
    },
  }
  const answer = await transaction(async () => {
    restOn(canvasId)
    const edit = {
      type: 'set-component-property',
      requestId: `actor:${Date.now()}:label`,
      canvasId,
      frameId,
      baseVersion: frame.updatedAt,
      componentId: 'cbutton001',
      revision: 1,
      instanceId: 'abc123',
      property: 'label',
      expected: { kind: 'literal', value: 'Buy' },
      expectedValue: 'Buy',
      next: { kind: 'literal', value: 'Order' },
    }
    return browser.editPropertyThroughActor(frame, edit, ada, 'ada')
  })
  expect(answer).toMatchObject({ kind, version: frame.updatedAt })
})

it('gives up on an actor that does not answer within the deadline, trying twice', async () => {
  browser.throughLimits.ms = 100
  played.browserEdit.mockImplementation(() => new Promise(() => {}))
  try {
    await expect(browser.editThroughActor(canvasId, frameId, { x: 1 }, 'r12', ada)).rejects.toBeInstanceOf(
      browser.ActorUnavailableError,
    )
    expect(played.browserEdit).toHaveBeenCalledTimes(2)
  } finally {
    browser.throughLimits.ms = 10_000
  }
})

it('answers a conflict through the app API with the frame only when it came whole', async () => {
  const stands = fields({ name: 'Moved on' })
  played.browserEdit.mockResolvedValueOnce({
    reply: { type: 'error', requestId: 'r13', code: 'conflict', message: 'changed', frame: stands },
  } satisfies BrowserEditResult)
  /* the actor could not read it back: a 409 without a frame, never one without its HTML */
  expect(await browser.editThroughActor(canvasId, frameId, { x: 1, expectedUpdatedAt: 1 }, 'r13', ada)).toEqual({
    conflict: undefined,
  })
  played.browserEdit.mockResolvedValueOnce({
    reply: {
      type: 'error',
      requestId: 'r14',
      code: 'conflict',
      message: 'changed',
      frame: { ...stands, html: '<p>now</p>' },
    },
  } satisfies BrowserEditResult)
  expect(await browser.editThroughActor(canvasId, frameId, { x: 1, expectedUpdatedAt: 1 }, 'r14', ada)).toEqual({
    conflict: { ...stands, html: '<p>now</p>' },
  })
})
