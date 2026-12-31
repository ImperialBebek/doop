import { Piscina } from 'piscina'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ActorFrame, CanvasContent, SectionCursor } from '../actors/actor.ts'
import { blankComponent } from '../shared/framePipeline.ts'

/* An actor canvas in memory (server/canvas/actor/actorLoad.ts, through the store): opened, read and closed. Real
   rows; the actor and the server's socket to it are played. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
const sockets = vi.hoisted(() => [] as { url: string; closed: number }[])
vi.mock('ws', async (original) => ({
  ...(await original<typeof import('ws')>()),
  default: class {
    readonly said: { url: string; closed: number }
    constructor(url: string) {
      sockets.push((this.said = { url, closed: 0 }))
    }
    on() {}
    send() {}
    close() {
      this.said.closed++
    }
  },
}))
/** What each canvas's actor holds, and every call the server made of one, in order. */
const held = vi.hoisted(() => new Map<string, ActorFrame[]>())
const calls = vi.hoisted(() => [] as string[])
const actor = vi.hoisted(() => ({
  index: vi.fn<(id: string, pages?: SectionCursor[]) => Promise<unknown>>(),
  frames: vi.fn<(id: string, ids: string[]) => Promise<ActorFrame[]>>(),
  content: vi.fn<(id: string) => Promise<CanvasContent>>(),
  destroy: vi.fn<(id: string) => Promise<void>>(),
  seed: vi.fn<(id: string, part: unknown) => Promise<{ revision: number }>>(),
}))
vi.mock('../server/canvas/actor/actorClient.ts', () => ({
  actors: {
    CanvasActor: {
      get: (id: string) => ({
        index: (pages?: SectionCursor[]) => (calls.push('index'), actor.index(id, pages)),
        frames: (ids: string[]) => (calls.push('frames'), actor.frames(id, ids)),
        content: () => actor.content(id),
        componentsOf: async () => [{ id: button.id, rev: 2, updatedAt: 1, def: definition }],
        revisionsOf: async () => [{ componentId: button.id, rev: 1, snapshot: earlier }],
        destroy: () => (calls.push('destroy'), actor.destroy(id)),
        seed: (part: unknown) => (calls.push('seed'), actor.seed(id, part)),
        accessVersion: async () => 1,
        editSettingsHeld: async () => null,
        configure: async (_settings: unknown, { version }: { version: number }) => ({ kept: true, version }),
      }),
      prepareWebsocket: async ({ actorId }: { actorId: string }) => ({ websocketUrl: `ws://actor/${actorId}` }),
    },
  },
}))

vi.stubEnv('DURABLE_ACTORS_CONTROL_PLANE_URL', 'http://actors.test')
const { db } = await import('../server/db/index.ts')
const t = await import('../server/db/schema.ts')
const persist = await import('../server/db/persist.ts')
const { featureFlags } = await import('../server/accounts/featureFlags.ts')
const { store } = await import('../server/canvas/store.ts')
const { sectionRevision } = await import('../server/db/pageRevisions.ts')
const { setPageBackground } = await import('../server/canvas/canvasSettings.ts')
const { duplicateCanvas } = await import('../server/canvas/canvasCopies.ts')
const { frameViewReader } = await import('../server/canvas/frames/unloadedFrames.ts')
const { transaction } = await import('../server/db/writes/journal.ts')
const { backendNamed, backendOf } = await import('../server/canvas/canvasBackend.ts')
const { actorBackend } = await import('../server/canvas/actor/actorBackend.ts')
const { postgresBackend } = await import('../server/canvas/postgresBackend.ts')
const { onActorMade, onActorOpened } = await import('../server/canvas/actor/actorLoad.ts')
const { noteActorCanvasOpened, seedNewActorCanvas } = await import('../server/canvas/actor/actorCanvases.ts')
const { htmlLoaded } = await import('../server/canvas/frames/frameHtml.ts')

const earlier = { rev: 1, name: 'Button', template: '<button data-doop-part="root">Sell</button>', head: [], props: [] }
const { history: _none, ...button } = {
  ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
  rev: 2,
  template: '<button data-doop-part="root">Buy</button>',
}
const definition = button
const noContent: CanvasContent = { components: [], revisions: [], tokens: [], settings: {} } as never
const MINUTE = 60_000
const later = (minutes: number) => Date.now() + minutes * MINUTE

onActorOpened(noteActorCanvasOpened)
onActorOpened(async () => void calls.push('hook'))
onActorMade(seedNewActorCanvas)
let feeding = false
store.keepActorCanvasWhile(() => feeding)

beforeEach(() => {
  calls.length = 0
  sockets.length = 0
  feeding = false
  store.setInUse(() => false)
  actor.index.mockReset().mockImplementation(async (id: string) => ({
    type: 'frames-index',
    revision: 5,
    frames: held.get(id)!.map((frame) => ({ id: frame.id, updatedAt: frame.updatedAt, htmlLength: frame.html.length })),
  }))
  actor.frames.mockReset().mockImplementation(async (id: string, ids: string[]) =>
    held
      .get(id)!
      .filter((frame) => ids.includes(frame.id))
      .map((frame) => ({ ...frame })),
  )
  actor.content.mockReset().mockResolvedValue(noContent)
  actor.destroy.mockReset().mockResolvedValue(undefined)
  actor.seed.mockReset().mockResolvedValue({ revision: 1 })
})
afterEach(() => vi.restoreAllMocks())

let made = 0
/** A canvas on an actor nobody opened yet: `Home` and `Other`, each on a page of its own, in its rows
 *  without their HTML and in its actor with it. */
async function canvasOnActor() {
  const id = `loaded-${++made}`
  const frame = (name: string, page: string): ActorFrame => ({
    ...{ id: `${id}-${name}`, canvasId: id, pageId: `${id}-${page}`, name, html: `<p>${name}</p>` },
    ...{ x: 0, y: 0, width: 10, height: 10, createdAt: 1, updatedAt: 1, updatedBy: 'Ada' },
  })
  const pages = ['one', 'two'].map((page) => ({ id: `${id}-${page}`, name: page }))
  const frames = [frame('Home', 'one'), frame('Other', 'two')]
  held.set(id, frames)
  await db.insert(t.canvases).values({ id, name: id, frameStore: 'actor', pages, createdAt: 1, updatedAt: 1 })
  await db.insert(t.frames).values(frames.map((row) => ({ ...row, html: '' })))
  return { id, home: frames[0]!, other: frames[1]!, first: pages[0]!.id, second: pages[1]!.id }
}

/** The sockets the server opened to a canvas's actor, by how often each was closed. */
const closes = (id: string) => sockets.filter(({ url }) => url.endsWith(`/${id}`)).map(({ closed }) => closed)
const oneSocket = (id: string) => vi.waitFor(() => expect(closes(id)).toHaveLength(1))

it('fails a load whose actor does not answer, leaving the canvas as its rows say, and reads it on the next', async () => {
  const { id, home, first } = await canvasOnActor()
  actor.index.mockRejectedValueOnce(new Error('away'))
  const loads = await Promise.allSettled([store.load(id), store.loadPages(id, [first])])
  expect(loads.map((load) => load.status)).toEqual(['rejected', 'rejected'])
  expect(calls.filter((call) => call === 'index')).toHaveLength(1)
  expect(store.getCanvas(id)!.frames.map((frame) => frame.name)).toEqual(['Home', 'Other'])
  expect(store.isLoaded(id)).toBe(false)
  expect(store.isPageLoaded(id, first)).toBe(false)
  expect(closes(id)).toEqual([])

  await store.load(id)
  expect(store.isLoaded(id)).toBe(true)
  expect(store.getFrame(home.id)!.html).toBe('<p>Home</p>')
  await oneSocket(id)
})

it('fails a load whose frames do not come, though the index did', async () => {
  const { id, home } = await canvasOnActor()
  actor.frames.mockRejectedValueOnce(new Error('away'))
  await expect(store.load(id)).rejects.toThrow('away')
  expect(store.isLoaded(id)).toBe(false)
  expect(htmlLoaded(store.getFrame(home.id)!)).toBe(false)
  /* a page read later that fails is no empty page either */
  await store.loadPages(id, [store.getFrame(home.id)!.pageId!])
  actor.frames.mockRejectedValueOnce(new Error('away again'))
  await expect(store.load(id)).rejects.toThrow('away again')
  expect(store.getFrame(home.id)!.html).toBe('<p>Home</p>')
  expect(store.isLoaded(id)).toBe(false)
})

it('waits for what an opening waits for, then reads the frames, and is open once they are in', async () => {
  const { id, home, other, first } = await canvasOnActor()
  /* the actor moved on while nobody followed it: one frame changed, one came, one went */
  const newer = { ...home, name: 'Home, renamed', html: '<p>newer</p>', updatedAt: 2 }
  held.set(id, [newer, { ...home, id: `${id}-New`, name: 'New', html: '<p>New</p>' }])
  let answer: (() => void) | undefined
  actor.frames.mockImplementationOnce(async (_id: string, ids: string[]) => {
    await new Promise<void>((resolve) => (answer = resolve))
    return held.get(id)!.filter((frame) => ids.includes(frame.id))
  })
  const loading = store.loadPages(id, [first])
  await vi.waitFor(() => expect(calls).toEqual(['hook', 'index', 'frames']))
  expect(actorBackend.isOpen(id)).toBe(false)
  answer!()
  await loading
  expect(actorBackend.isOpen(id)).toBe(true)
  expect(store.getCanvas(id)!.frames.map((frame) => [frame.name, frame.html])).toEqual([
    ['Home, renamed', '<p>newer</p>'],
    ['New', '<p>New</p>'],
  ])
  expect(store.getFrame(other.id)).toBeUndefined()
  /* opened once: a later load runs no hook and reads no index */
  await store.load(id)
  expect(calls).toEqual(['hook', 'index', 'frames'])
})

it('keeps an idle canvas while a write of it waits or its feeder works, and closes its socket once', async () => {
  const { id, first, second } = await canvasOnActor()
  await store.load(id)
  await oneSocket(id)
  /* its preview, found on this first read: a canvas stays while a commit on it is on its way */
  await persist.settleWrites(() => undefined)

  const waiting = vi.spyOn(persist, 'frameWritePending').mockReturnValue(true)
  vi.spyOn(persist, 'retryFrameWrite').mockImplementation(() => {})
  store.evictIdle(MINUTE, later(5))
  expect(store.isLoaded(id)).toBe(true)
  waiting.mockRestore()

  /* one page in use: the canvas stays open */
  store.setInUse((canvasId) => (canvasId === id ? new Set([first]) : false))
  store.evictIdle(MINUTE, later(10))
  expect([store.isPageLoaded(id, first), store.isPageLoaded(id, second)]).toEqual([true, false])
  expect(closes(id)).toEqual([0])

  /* the last page leaves: the actor is not followed any more, but the canvas stays while it is fed */
  store.setInUse(() => false)
  feeding = true
  store.evictIdle(MINUTE, later(20))
  expect(actorBackend.isOpen(id)).toBe(false)
  expect(store.canvases.has(id)).toBe(true)
  expect(closes(id)).toEqual([1])
  store.evictIdle(MINUTE, later(30))
  expect(store.canvases.has(id)).toBe(true)

  feeding = false
  await persist.settleWrites(() => undefined)
  store.evictIdle(MINUTE, later(40))
  expect(store.canvases.has(id)).toBe(false)
  expect(closes(id)).toEqual([1])
  /* a write to it still goes to its actor, and opening it follows the actor again */
  expect(backendOf(id)).toBe(actorBackend)
  await store.load(id)
  await vi.waitFor(() => expect(closes(id)).toEqual([1, 0]))
})

it('never drops a canvas from under its load', async () => {
  const { id } = await canvasOnActor()
  let answer: (() => void) | undefined
  const read = actor.index.getMockImplementation()!
  actor.index.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => (answer = resolve))
    return read(id)
  })
  const loading = store.load(id)
  await vi.waitFor(() => expect(answer).toBeDefined())
  store.evictIdle(MINUTE, later(60))
  expect(store.canvases.has(id)).toBe(true)
  answer!()
  expect((await loading)?.id).toBe(id)
  expect(store.isLoaded(id)).toBe(true)
})

it.each(['index', 'frames'] as const)('leaves nothing open of a canvas deleted while its %s is read', async (call) => {
  const { id } = await canvasOnActor()
  let answer: (() => void) | undefined
  function delayed<Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) {
    return async (...args: Args) => {
      await new Promise<void>((resolve) => (answer = resolve))
      return read(...args)
    }
  }
  if (call === 'index') actor.index.mockImplementationOnce(delayed(actor.index.getMockImplementation()!))
  else actor.frames.mockImplementationOnce(delayed(actor.frames.getMockImplementation()!))
  const loading = expect(store.load(id)).rejects.toThrow(/was closed while it loaded/)
  await vi.waitFor(() => expect(answer).toBeDefined())
  transaction(() => store.deleteCanvas(id))
  answer!()
  await loading
  expect(store.canvases.has(id)).toBe(false)
  expect(actorBackend.isOpen(id)).toBe(false)
  await persist.settleWrites(() => undefined)
  expect(calls.filter((name) => name === 'destroy')).toHaveLength(1)
  expect(closes(id)).toEqual([])
})

/** A canvas whose `Home` uses the canvas's Button, so a worker writes it out as it is read. */
async function canvasUsingButton() {
  actor.content.mockResolvedValue({
    ...noContent,
    components: [{ id: button.id, rev: 2, updatedAt: 1, length: 1 }],
    revisions: [{ componentId: button.id, rev: 1, length: 1 }],
  })
  const canvas = await canvasOnActor()
  canvas.home.html = `<main><doop-use component="${button.id}" id="abc123"></doop-use></main>`
  return canvas
}

it('closes a canvas deleted while the frames read of it are written out', async () => {
  const { id } = await canvasUsingButton()
  vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async () => {
    await oneSocket(id)
    transaction(() => store.deleteCanvas(id))
    return { view: '<main>Buy</main>', verified: null, notices: [] }
  })
  expect(await store.load(id)).toBeUndefined()
  expect(actorBackend.isOpen(id)).toBe(false)
  await persist.settleWrites(() => undefined)
  expect(closes(id)).toEqual([1])
})

it('closes a canvas as it leaves memory, when it opened and then none of its pages could be read', async () => {
  const { id, home } = await canvasUsingButton()
  vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async () => {
    /* a commit lands while the frame is written out: it is read again, and that read fails */
    store.getFrame(home.id)!.updatedAt = 2
    actor.frames.mockRejectedValueOnce(new Error('away'))
    return { view: '<main>Buy</main>', verified: null, notices: [] }
  })
  await expect(store.loadPages(id, [home.pageId!])).rejects.toThrow('away')
  await oneSocket(id)
  expect(actorBackend.isOpen(id)).toBe(true)
  store.evictIdle(MINUTE, later(60))
  expect(store.canvases.has(id)).toBe(false)
  expect(actorBackend.isOpen(id)).toBe(false)
  expect(closes(id)).toEqual([1])
})

it('saves no frame that reading brought up to its component: its actor holds it', async () => {
  const { id, home } = await canvasUsingButton()
  const save = vi.spyOn(persist, 'saveFrame')
  vi.spyOn(Piscina.prototype, 'run').mockResolvedValue({
    view: '<main>Buy</main>',
    verified: null,
    notices: [],
    upgraded: true,
  })
  await store.load(id)
  expect(store.getFrame(home.id)!.html).toBe('<main>Buy</main>')
  expect(save).not.toHaveBeenCalled()
})

it('closes a deleted canvas’s socket once, and keeps it when the deletion is undone', async () => {
  const { id } = await canvasOnActor()
  await store.load(id)
  await oneSocket(id)
  expect(() =>
    transaction(() => {
      store.deleteCanvas(id)
      throw new Error('undone')
    }),
  ).toThrow('undone')
  expect(store.isLoaded(id)).toBe(true)
  expect(closes(id)).toEqual([0])

  transaction(() => store.deleteCanvas(id))
  expect(actorBackend.isOpen(id)).toBe(false)
  expect(closes(id)).toEqual([1])
  store.evictIdle(MINUTE, later(60))
  await persist.settleWrites(() => undefined)
  expect(closes(id)).toEqual([1])
})

it('has a new canvas open before the operation that makes it commits, and follows and seeds it after', async () => {
  vi.spyOn(featureFlags, 'has').mockReturnValue(true)
  let undone = ''
  await expect(
    transaction(async () => {
      undone = store.createCanvas('Undone', 'owner').id
      expect(store.isLoaded(undone)).toBe(true)
      throw new Error('undone')
    }),
  ).rejects.toThrow('undone')
  expect(actorBackend.isOpen(undone)).toBe(false)

  const canvas = await transaction(async () => {
    const created = await store.createStoredCanvas('New', 'owner')
    /* loaded from where it says it is kept, though Postgres still takes its writes */
    expect(backendOf(created.id)).toBe(postgresBackend)
    expect(backendNamed(created.frameStore).isOpen(created.id)).toBe(true)
    expect(store.isLoaded(created.id)).toBe(true)
    expect((await store.load(created.id))?.id).toBe(created.id)
    expect(calls).toEqual([])
    return created
  })
  await oneSocket(canvas.id)
  expect(calls).toEqual(['seed'])
  expect(closes(undone)).toEqual([])

  /* its row refused: nothing of it stays open, or is opened by the commit of an operation that goes on */
  for (const goesOn of [false, true]) {
    vi.spyOn(persist, 'insertCanvas').mockRejectedValueOnce(new Error('no database'))
    let refused = ''
    const operation = transaction(async () => {
      const creating = store.createStoredCanvas('Refused', 'owner')
      refused = [...store.canvases.keys()].at(-1)!
      expect(actorBackend.isOpen(refused)).toBe(true)
      await expect(creating).rejects.toThrow()
      expect(actorBackend.isOpen(refused)).toBe(false)
      if (!goesOn) throw new Error('undone')
    })
    if (goesOn) await operation
    else await expect(operation).rejects.toThrow('undone')
    expect(backendOf(refused)).toBe(postgresBackend)
    expect(calls).toEqual(['seed'])
  }
})

it('opens a copy at the revision its actor was seeded with, and follows it once', async () => {
  vi.spyOn(featureFlags, 'has').mockReturnValue(true)
  const { id } = await canvasOnActor()
  await store.load(id)
  const copy = (await duplicateCanvas(id, 'owner', 'Ada'))!
  await oneSocket(copy.id)
  expect(store.isLoaded(copy.id)).toBe(true)
  const reads = calls.length
  await store.load(copy.id)
  expect(calls).toHaveLength(reads)
  expect((await frameViewReader(copy, [copy.frames[0]!.id], () => false)).revision()).toBe(1)
})

it('seeds a copy with what the source’s actor holds, reading neither into memory', async () => {
  vi.spyOn(featureFlags, 'has').mockReturnValue(true)
  const { id } = await canvasOnActor()
  const copy = (await duplicateCanvas(id, 'owner', 'Ada'))!
  const seeded = actor.seed.mock.calls.flatMap(([, part]) => (part as { frames: ActorFrame[] }).frames)
  expect(seeded.map(({ canvasId, name, html }) => [canvasId, name, html])).toEqual([
    [copy.id, 'Home', '<p>Home</p>'],
    [copy.id, 'Other', '<p>Other</p>'],
  ])
  expect([...store.getCanvas(id)!.frames, ...copy.frames].filter(htmlLoaded)).toEqual([])
})

it('reads views of a canvas that is not open without opening it', async () => {
  const { id, home } = await canvasOnActor()
  const canvas = (await store.open(id))!
  const { read, revision } = await frameViewReader(canvas, [home.id], () => false)
  expect([read(home.id)?.html, revision()]).toEqual(['<p>Home</p>', 5])
  expect(htmlLoaded(store.getFrame(home.id)!)).toBe(false)
  expect(actorBackend.isOpen(id)).toBe(false)
  expect(closes(id)).toEqual([])
})

it('keeps the earlier revisions of an idle canvas’s components, which come with them alone', async () => {
  const { id } = await canvasUsingButton()
  const read = vi.spyOn(persist, 'readComponentRevisions')
  await store.open(id)
  await store.revisions.load(id)
  feeding = true
  store.evictIdle(MINUTE, later(60))
  expect(store.getComponents(id)[0]!.history.map((entry) => entry.rev)).toEqual([1])
  expect(store.revisions.gate(id)).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})

it('stores no preview for a canvas whose rows could not be brought in line with its actor', async () => {
  const { id, home } = await canvasOnActor()
  held.set(id, [{ ...home, updatedAt: 2 }])
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const failing = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('no database'))
  await store.load(id)
  expect(failing).toHaveBeenCalled()
  expect(store.isLoaded(id)).toBe(true)
  expect(store.getCanvas(id)!.previewFrameId).toBeUndefined()
  /* the next opening writes them */
  store.evictIdle(MINUTE, later(5))
  await store.load(id)
  expect(store.getCanvas(id)!.previewFrameId).toBe(home.id)
})

it.each([false, true])(
  'keeps the restored section with its frames when recovery write refusal is %s',
  async (refused) => {
    const { RowBatch } = await import('../server/db/writes/rowBatch.ts')
    const { id, first, home, other } = await canvasOnActor()
    const moved = { ...home, updatedAt: 7, x: 100 }
    const sections = [{ id: 'shop', name: 'Shop', x: 100, y: 0, width: 500, height: 500 }]
    held.set(id, [moved, other])
    actor.index.mockResolvedValue({
      type: 'frames-index',
      revision: 11,
      frames: [moved, other].map((frame) => ({
        id: frame.id,
        updatedAt: frame.updatedAt,
        htmlLength: frame.html.length,
      })),
      moves: [{ pageId: first, revision: 11, requestId: 'review', sections: JSON.stringify(sections) }],
    })
    const storeRows = vi.spyOn(RowBatch.prototype, 'store')
    if (refused) storeRows.mockRejectedValueOnce(new Error('database unavailable'))
    await store.load(id)
    await vi.waitFor(() => expect(storeRows).toHaveBeenCalled())
    const { lastCommit } = await import('../server/db/writes/commitQueue.ts')
    await lastCommit(id)
    await store.load(id)
    expect(actorBackend.isOpen(id)).toBe(true)
    expect(store.getFrame(home.id)!.x).toBe(100)
    expect(store.getCanvas(id)!.pages![0]!.sections).toEqual(sections)
    await persist.settleWrites((id) => store.getFrame(id))
    const stored = (await persist.readCanvas(id))!.pages![0]!
    expect(stored.sections).toEqual(sections)
    expect(sectionRevision(stored)).toBe(11)
    expect(stored).not.toHaveProperty('sectionRevision')
    const renamed = [{ ...sections[0]!, name: 'Storefront' }]
    await transaction(async () => store.setSections(id, first, renamed))
    store.evictIdle(MINUTE, later(5))
    expect(store.canvases.has(id)).toBe(false)
    await store.load(id)
    expect(actor.index).toHaveBeenLastCalledWith(id, expect.arrayContaining([{ pageId: first, revision: 11 }]))
    expect(store.getCanvas(id)!.pages![0]!.sections).toEqual(renamed)
  },
)

it('keeps the section revision when a page edit rolls back', async () => {
  const { id, first } = await canvasOnActor()
  await store.load(id)
  const sections = [{ id: 'shop', name: 'Shop', x: 0, y: 0, width: 500, height: 500 }]
  await transaction(async () => store.setSections(id, first, sections, 11))
  const page = () => store.getCanvas(id)!.pages![0]!
  expect(sectionRevision(page())).toBe(11)
  expect(() =>
    transaction(() => {
      setPageBackground(id, first, '#000000')
      throw new Error('roll back the edit')
    }),
  ).toThrow('roll back the edit')
  expect(page().background).toBeUndefined()
  expect(sectionRevision(page())).toBe(11)
})
