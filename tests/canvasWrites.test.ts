import { Piscina } from 'piscina'
import { DEFAULT_FRAME_STATUSES } from '../shared/frameStatuses.ts'
import { activityOf } from './support/persistStandIn.ts'
import { changeOnItsWay } from './support/refusedChange.ts'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  onTestFinished,
  vi,
  type MockInstance,
} from 'vitest'
import type { WriteFrameCommand } from '../server/canvas/canvasWrites.ts'
import { NotSaved } from '../server/db/writes/notSaved.ts'
import type { FrameRunner } from '../server/canvas/frames/propagation.ts'
import { RetryLaterError } from '../server/lib/retryLater.ts'
import { WriteRefusedError } from '../server/lib/writeRefusal.ts'
import type { Actor, Frame, ServerMessage } from '../shared/types'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import { streamChunk } from './support/streamChunk.ts'

const APPROVED = DEFAULT_FRAME_STATUSES.find((s) => s.category === 'approved')!

/* persistence is not under test: what the entry does with an operation is */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
vi.mock('../shared/partialHtml.ts', { spy: true })

const actions = await import('../server/canvas/actions.ts')
const { purgeThumbsThrough } = await import('../server/canvas/actions/effects.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml, updateComponent } = await import('../server/canvas/frames/frameComponents.ts')
const {
  CanvasMismatchError,
  FRAME_CHANGED,
  FrameVersionConflict,
  runCanvasWrite,
  settleIdleStreams,
  settleRetriesPending,
  wireCanvasWrites,
} = await import('../server/canvas/canvasWrites.ts')
const { newInlineData } = await import('../shared/inlineData.ts')
const { healPartialHtml } = await import('../shared/partialHtml.ts')
const { blankComponent, prepareFrameHtml } = await import('../server/canvas/components/components.ts')
const { frameMapOf, keepFrameMap } = await import('../server/canvas/frames/frameMaps.ts')
const { restingMap } = await import('../shared/frameLift.ts')
const { restingHtml } = await import('../shared/frameRest.ts')
const { ComponentError, compactFrameHtml, instancesIn } =
  await import('../server/canvas/components/componentActions.ts')
const { openTransaction, transaction } = await import('../server/db/writes/journal.ts')
const { setActorCanvas } = await import('../server/canvas/actor/actorCanvasRegistry.ts')
const { runOperation, usage, WorkBudgetError } = await import('../server/canvas/workBudget.ts')
const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { execTool, newRunState } = await import('../server/agents/resident.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

/* The canvas write entry (server/canvas/canvasWrites.ts) and its local host: the server's own
   actions. Its contract: always a promise, a failure only ever its rejection, and every
   kind of operation that awaits it undone by that rejection as by a thrown error. */

/* the idle settler, as the server wires it at boot */
wireCanvasWrites()

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Doop', kind: 'agent', color: '#000' }
let sent: ServerMessage[]
let canvasId: string

beforeEach(() => {
  sent = []
  actions.wire(
    (_room, message) => void sent.push(message),
    () => {},
  )
  canvasId = store.createCanvas('writes', 'ada').id
})

const types = () => sent.map((message) => message.type)
const doc = (body: string) =>
  `<!doctype html><html><head><title>Writes</title></head><body><main>${body}</main></body></html>`

/** An actor writes the canvas from here on, for the rest of the test. */
function handToActor(id: string) {
  setActorCanvas(id, true)
  onTestFinished(() => setActorCanvas(id, false))
}

/** The store refuses the next frame write, as storage or a work budget might. */
const refuseNextWrite = () =>
  vi.spyOn(store, 'keepFrame').mockImplementationOnce(() => {
    throw new Error('storage refused')
  })

describe('browser saves', () => {
  const large = (body: string) => doc(body + 'plain text '.repeat(3500))
  const screen = () => actions.createFrame(canvasId, { name: 'Screen', html: doc('before') }, user)!
  const save = (frame: Frame, patch: Partial<Frame>, ifUpdatedAt?: number) =>
    runCanvasWrite(canvasId, { type: 'write-frame', browser: true, frameId: frame.id, actor: user, patch, ifUpdatedAt })

  afterEach(() => vi.restoreAllMocks())

  it('keeps an upload in save order and leaves the frame alone if storage fails', async () => {
    const frame = screen()
    const html = doc('<img src="data:image/png;base64,iVBORw0KGgo=">')
    let finish!: () => void
    const upload = new Promise<void>((resolve) => {
      finish = resolve
    })
    const put = vi.spyOn(await import('../server/assets/assets.ts'), 'storeInlineAssets').mockReturnValueOnce(upload)
    const first = save(frame, { html })
    const last = save(frame, { html: doc('last') })
    expect(put).toHaveBeenCalledOnce()
    expect(frame.html).toBe(doc('before'))
    finish()
    await Promise.all([first, last])
    expect(frame.html).toBe(doc('last'))

    const version = frame.updatedAt
    put.mockRejectedValueOnce(new Error('upload failed'))
    await expect(save(frame, { html })).rejects.toThrow('upload failed')
    expect(frame).toMatchObject({ html: doc('last'), updatedAt: version })
  })

  it('protects the commit round trip from legacy writes and rechecks delayed documents', async () => {
    const { holdPropertyCommit, PropertyCommitPending } = await import('../server/canvas/frames/propertyCommit.ts')
    const frame = screen()
    const release = holdPropertyCommit(canvasId)
    const stale = save(frame, { html: doc('stale') })
    const move = save(frame, { x: 42 })
    try {
      expect(() => store.updateFrame(frame.id, { html: 'late' }, 'Worker')).toThrow(PropertyCommitPending)
      expect(() => store.deleteFrame(frame.id)).toThrow(PropertyCommitPending)
      expect(() => store.saveComponent(canvasId, blankComponent({ name: 'Button', by: 'Ada', props: [] }))).toThrow(
        PropertyCommitPending,
      )
    } finally {
      release()
    }
    actions.updateFrame(frame.id, { html: doc('committed') }, user)
    await expect(stale).rejects.toBeInstanceOf(FrameVersionConflict)
    await move
    expect(frame).toMatchObject({ x: 42, html: doc('committed') })
  })

  it('prepares HTML on the worker and commits metadata, component changes and the room update together', async () => {
    const def = blankComponent({ name: 'Badge', by: user.name, props: [] })
    store.saveComponent(canvasId, def)
    const frame = screen()
    const patch = { html: large(`<b ${DOOP_ATTR.component}="${def.id}">New badge</b>`), name: 'Edited', width: 960 }
    const prior = { ...frame }
    const run = vi.spyOn(Piscina.prototype, 'run')
    const request = openTransaction()
    sent = []
    await request.run(() =>
      runOperation('save', canvasId, async () => {
        await save(frame, patch, prior.updatedAt)
        expect(usage().parsedBytes).toBeGreaterThan(0)
      }),
    )
    expect(run).toHaveBeenCalledOnce()
    expect(frame).toMatchObject({ name: 'Edited', width: 960, html: expect.stringContaining('New badge') })
    expect(store.getComponents(canvasId)[0]!.template).toContain('New badge')
    expect(sent).toEqual([])
    request.rollback()
    expect(frame).toEqual(prior)
    expect(store.getComponents(canvasId)[0]).toEqual(def)
    await save(frame, patch, prior.updatedAt)
    expect(sent.filter((message) => message.type === 'frame:updated')).toHaveLength(1)
  })

  it('rechecks versions after a wait, keeps unversioned saves in order and lets other frames through', async () => {
    const frame = screen()
    const other = screen()
    const first = save(frame, { html: large('first'), x: 1 }, frame.updatedAt)
    const stale = save(frame, { name: 'stale' }, frame.updatedAt)
    const last = save(frame, { html: doc('last'), x: 2 })
    await save(other, { name: 'free' })
    expect(frame.x).not.toBe(1)
    expect(other.name).toBe('free')
    await first
    await expect(stale).rejects.toBeInstanceOf(FrameVersionConflict)
    await last
    expect(frame).toMatchObject({ name: 'Screen', html: doc('last'), x: 2 })
  })

  it('leaves a stream started during preparation to follow it, and does not resurrect a deleted frame', async () => {
    const frame = screen()
    const saves = [save(frame, { html: large('first') }), save(frame, { html: doc('second') })]
    await streamChunk(frame.id, '<html><body>live', agent, { start: true })
    await Promise.all(saves)
    expect(frame.html).toBe('<html><body>live')
    expect(actions.isFrameMidStream(frame.id)).toBe(true)
    await streamChunk(frame.id, '</body></html>', agent, { done: true })

    const gone = save(frame, { html: large('gone') })
    actions.deleteFrame(frame.id, user)
    expect(await gone).toBeUndefined()
    expect(store.getFrame(frame.id)).toBeUndefined()
  })

  it('reprepares a save against a component changed during the render', async () => {
    const { component } = await createComponentFromHtml(canvasId, { name: 'Chip', html: '<b>Old</b>' }, user)
    const frame = screen()
    const real = Piscina.prototype.run
    const run = vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async function (this: Piscina, ...args) {
      const reply: unknown = await real.apply(this, args)
      /* an agent's, which does not wait for a person's job */
      await updateComponent(canvasId, component.id, { html: '<b>Fresh</b>' }, agent)
      return reply
    })
    await save(frame, { html: large(`<doop-use component="${component.id}"></doop-use>`) })
    expect(run).toHaveBeenCalledTimes(3)
    expect(frame.html).toContain('Fresh')
    expect(frame.html).not.toContain('Old')
    await propagation.whenIdle()
    run.mockRestore()
  })

  it('leaves no partial save after a worker error and releases the next small edit', async () => {
    const frame = screen()
    const run = vi.spyOn(Piscina.prototype, 'run').mockRejectedValueOnce(new Error('worker stopped'))
    const failed = save(frame, { html: large('fail'), name: 'failed' })
    const next = save(frame, { html: doc('small') })
    await expect(failed).rejects.toThrow('worker stopped')
    await next
    expect(run).toHaveBeenCalledOnce()
    expect(frame).toMatchObject({ name: 'Screen', html: doc('small') })
  })

  it('writes nothing once an actor writes the canvas, neither what a worker has nor what waits behind it', async () => {
    const frame = screen()
    const writes = [
      save(frame, { html: large('out') }),
      save(frame, { html: doc('waiting') }),
      runCanvasWrite(canvasId, {
        type: 'edit-frame-html',
        frameId: frame.id,
        find: 'before',
        replace: 'after',
        actor: agent,
        inline: 'mcp',
      }),
    ]
    handToActor(canvasId)
    const refusals = (await Promise.allSettled(writes)).map((write) => write.status === 'rejected' && `${write.reason}`)
    expect(refusals).toEqual([
      expect.stringContaining('a change worked out on a worker'),
      expect.stringContaining('a write that waited its turn'),
      expect.stringContaining('a write that waited its turn'),
    ])
    expect(frame.html).toBe(doc('before'))
  })
})

describe('a browser save of a large frame of components', () => {
  const uses = Array.from({ length: 400 }, (_, at) => `<doop-use component="Tag" label="Row ${at}"></doop-use>`).join(
    '',
  )

  afterEach(() => vi.restoreAllMocks())

  /** A frame with its map, as a page read leaves one (server/canvas/store.ts `takeStoredHtml`). */
  async function screen(body = uses) {
    await createComponentFromHtml(
      canvasId,
      { name: 'Tag', html: '<b class="tag" data-doop-prop="label">New</b>' },
      agent,
    )
    const frame = actions.createFrame(canvasId, { name: 'Screen', html: doc(`<p>before</p>${body}`) }, user)!
    keepFrameMap(frame, restingMap(frame.html, store.getComponents(canvasId)).map)
    expect(frame.html.length).toBeGreaterThan(32 * 1024)
    return frame
  }
  const save = (frame: Frame, html: string) =>
    runCanvasWrite(canvasId, { type: 'write-frame', browser: true, frameId: frame.id, actor: user, patch: { html } })
  const sourceOf = (frame: Frame) => frameMapOf(frame)?.source
  const resting = (frame: Frame) => restingHtml(frame.html, store.getComponents(canvasId))

  it('is prepared here from what it changes, one save after another', async () => {
    const frame = await screen()
    const run = vi.spyOn(Piscina.prototype, 'run')
    for (const [from, to] of [
      ['<p>before</p>', '<p>after</p>'],
      ['>Row 7<', '>Row seven<'],
      ['<p>after</p>', '<p>after</p><doop-use component="Tag" label="Added"></doop-use>'],
    ] as const) {
      const html = frame.html.replace(from, () => to)
      const whole = prepareFrameHtml(store.getCanvas(canvasId)!, frame.id, html, user.name, frame.html).html
      await save(frame, html)
      if (!to.includes('doop-use')) expect(frame.html).toBe(whole)
      expect(sourceOf(frame)).toBe(resting(frame))
    }
    expect(frame.html).toMatch(/<p>after<\/p><b class="tag"[^>]*>Added<\/b>/)
    expect(sourceOf(frame)).toContain('label="Row seven"')
    expect(run).not.toHaveBeenCalled()
  })

  it('takes a document with its instances as references for the frame it is', async () => {
    const frame = await screen()
    const run = vi.spyOn(Piscina.prototype, 'run')
    const expanded = frame.html.replace('before', 'after')
    await save(frame, sourceOf(frame)!.replace('before', 'after'))
    expect(frame.html).toBe(expanded)
    expect(run).not.toHaveBeenCalled()
  })

  it('goes to the worker when the write is about more than what it changes', async () => {
    const frame = await screen()
    const run = vi.spyOn(Piscina.prototype, 'run')
    /* a component's main moves in */
    const main = `<i data-doop-component="${store.getComponents(canvasId)[0]!.id}">Main</i>`
    await save(frame, frame.html.replace('<p>before</p>', `<p>before</p>${main}`))
    /* once to learn whether that main still stands where it was, and once with the answer */
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('goes to the worker once the component it was rendered from is another', async () => {
    const frame = await screen()
    const [def] = store.getComponents(canvasId)
    store.saveComponent(canvasId, { ...def!, description: 'Marks a row' })
    const run = vi.spyOn(Piscina.prototype, 'run')
    await save(frame, frame.html.replace('before', 'after'))
    expect(run).toHaveBeenCalledOnce()
    expect(frame.html).toContain('<p>after</p>')
  })

  it('reads to an agent as the whole frame does, and takes its edits from what it read', async () => {
    const frame = await screen()
    const whole = { ...frame }
    expect(compactFrameHtml(frame)).toBe(compactFrameHtml(whole))
    expect(instancesIn(frame)).toEqual(instancesIn(whole))
    expect(instancesIn(frame)).toHaveLength(400)

    const run = vi.spyOn(Piscina.prototype, 'run')
    const edit = (find: string, replace: string) =>
      runCanvasWrite(canvasId, {
        type: 'edit-frame-html',
        frameId: frame.id,
        find,
        replace,
        actor: agent,
        inline: 'mcp',
      })
    expect(await edit('label="Row 7"', 'label="Row seven"')).toMatchObject({ ok: true })
    expect(await edit('<p>before</p>', '<p>after</p>')).toMatchObject({ ok: true })
    expect(frame.html).toMatch(/<p>after<\/p>.*>Row 6<.*>Row seven<.*>Row 8</s)
    expect(sourceOf(frame)).toBe(resting(frame))
    /* the same document sent back whole, in the form it was read in */
    const rewritten = compactFrameHtml(frame).replace('label="Row 9"', 'label="Row nine"')
    const { html } = frame
    actions.updateFrame(frame.id, { html: rewritten }, agent)
    expect(frame.html).toBe(html.replace('&quot;Row 9&quot;', '&quot;Row nine&quot;').replace('>Row 9<', '>Row nine<'))
    expect(sourceOf(frame)).toBe(resting(frame))
    expect(run).not.toHaveBeenCalled()
  })

  it('tells an agent why an edit cannot be made, as for any frame', async () => {
    const frame = await screen()
    const edit = (find: string) =>
      runCanvasWrite(canvasId, {
        type: 'edit-frame-html',
        frameId: frame.id,
        find,
        replace: 'x',
        actor: agent,
        inline: 'mcp',
      })
    expect(await edit('component="Tag"')).toEqual({ ok: false, problem: { problem: 'ambiguous', count: 400 } })
    expect(await edit('nowhere')).toEqual({ ok: false, problem: { problem: 'not_found' } })
    expect(await edit('<doop-use component="Tag" label="Row 9"></doop-use>')).toEqual({
      ok: false,
      problem: {
        problem: 'not_found',
        excerpt: expect.stringMatching(/^<doop-use component="Tag" id="\w+" label="Row 9"><\/doop-use>$/),
      },
    })
  })

  it('reads to an agent by the name a component has now', async () => {
    const frame = await screen()
    expect(compactFrameHtml(frame)).toContain('<doop-use component="Tag"')
    const [def] = store.getComponents(canvasId)
    store.saveComponent(canvasId, { ...def!, name: 'Badge' })
    expect(compactFrameHtml(frame)).toContain('<doop-use component="Badge"')
    expect(compactFrameHtml(frame)).not.toContain('component="Tag"')
    expect(instancesIn(frame)[0]).toMatchObject({ component: 'Badge' })
  })

  it('leaves the frame, its map and the room alone when the save is refused', async () => {
    const frame = await screen()
    const { html } = frame
    const source = sourceOf(frame)
    sent = []
    refuseNextWrite()
    await expect(save(frame, html.replace('before', 'after'))).rejects.toThrow('storage refused')
    expect(frame.html).toBe(html)
    expect(sourceOf(frame)).toBe(source)
    expect(sent).toEqual([])
  })
})

describe('whole documents from agents and imports', () => {
  const filler = 'plain text '.repeat(3500)
  const large = (body: string) => doc(body + filler)
  const screen = (html = large('<p>before</p>')) => actions.createFrame(canvasId, { name: 'Screen', html }, agent)!
  const save = (frame: Frame, html: string, more: Partial<WriteFrameCommand> = {}) =>
    runCanvasWrite(canvasId, {
      type: 'write-frame',
      frameId: frame.id,
      patch: { html },
      actor: agent,
      replace: true,
      inline: 'mcp',
      ...more,
    })
  const create = (html: string) =>
    runCanvasWrite(canvasId, { type: 'create-frame', input: { name: 'New', html }, actor: agent, inline: 'mcp' })
  const image = `<img src="data:image/png;base64,${'A'.repeat(64)}">`

  let run: MockInstance<typeof Piscina.prototype.run>
  beforeEach(() => {
    run = vi.spyOn(Piscina.prototype, 'run')
  })
  afterEach(() => vi.restoreAllMocks())

  /** Something else happens while each of the next saves is on the worker. */
  function meanwhile(happens: () => void) {
    run.mockRestore()
    const real = Piscina.prototype.run
    run = vi.spyOn(Piscina.prototype, 'run').mockImplementation(async function (this: Piscina, ...args) {
      const reply: unknown = await real.apply(this, args)
      happens()
      return reply
    })
  }

  it('prepares them on the worker, an import’s too, and a small one here', async () => {
    const frame = screen(doc('before'))
    await save(frame, doc('small'))
    expect(run).not.toHaveBeenCalled()
    await save(frame, large('from an agent'))
    expect(run).toHaveBeenCalledTimes(1)
    await save(frame, large('from an import'), { actor: user, replace: undefined, inline: undefined })
    expect(run).toHaveBeenCalledTimes(2)
    expect(frame.html).toBe(large('from an import'))
    expect(await create(large('made'))).toMatchObject({ name: 'New', html: large('made') })
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('counts a few references by the document they stand for', async () => {
    await createComponentFromHtml(canvasId, { name: 'Block', html: `<div>${filler}</div>` }, user)
    await createComponentFromHtml(
      canvasId,
      { name: 'Group', html: '<i><doop-use component="Block"></doop-use></i>' },
      user,
    )
    run.mockClear()
    await create(doc('<doop-use component="Missing"></doop-use>'))
    expect(run).not.toHaveBeenCalled()
    const made = (await create(doc('<doop-use component="Group"></doop-use>'))) as Frame
    expect(run).toHaveBeenCalledOnce()
    expect(made.html).toContain(filler)
  })

  it('refuses a component tag left open, and writes nothing', async () => {
    const frame = screen()
    const open = large('<doop-use component="Tag">')
    await expect(save(frame, open)).rejects.toBeInstanceOf(WriteRefusedError)
    await expect(create(open)).rejects.toBeInstanceOf(WriteRefusedError)
    expect(frame.html).toBe(large('<p>before</p>'))
    expect(store.getCanvas(canvasId)!.frames).toHaveLength(1)
    /* a person's is mended, as ever */
    await save(frame, open, { actor: user, replace: undefined, inline: undefined })
    expect(frame.html).toContain('plain text')
  })

  it('refuses inline data the frame did not hold, and keeps what it did', async () => {
    const frame = screen()
    const refused = { ok: false, inline: expect.stringContaining('nothing was written') }
    expect(await save(frame, large(image))).toEqual(refused)
    expect(await create(large(image))).toEqual(refused)
    expect(frame.html).toBe(large('<p>before</p>'))
    const holding = screen(large(image))
    await save(holding, large(`${image}<p>kept</p>`))
    expect(holding.html).toContain('<p>kept</p>')
  })

  it('files each whole document as a state of its own in the history', async () => {
    const frame = screen()
    const filed = vi.spyOn(await import('../server/db/persist.ts'), 'saveFrameVersion')
    await save(frame, large('<p>second</p>'))
    await save(frame, large('<p>third</p>'))
    expect(filed).toHaveBeenCalledTimes(2)
  })

  it('overwrites what landed meanwhile unless it names the version it is for', async () => {
    const frame = screen()
    let edits = 0
    meanwhile(() => {
      if (!edits++) actions.updateFrame(frame.id, { html: large('<p>an edit</p>') }, user)
    })
    await save(frame, large('<p>the agent’s</p>'))
    expect(run).toHaveBeenCalledTimes(2)
    expect(frame.html).toBe(large('<p>the agent’s</p>'))

    edits = 0
    const stale = save(frame, large('<p>stale</p>'), { ifUpdatedAt: frame.updatedAt })
    await expect(stale).rejects.toBeInstanceOf(FrameVersionConflict)
    expect(frame.html).toBe(large('<p>an edit</p>'))
  })

  it('gives up on a canvas that keeps changing, without the work landing here', async () => {
    const frame = screen()
    let edits = 0
    meanwhile(() => void actions.updateFrame(frame.id, { html: large(`<p>edit ${++edits}</p>`) }, user))
    await expect(save(frame, large('<p>never</p>'))).rejects.toBeInstanceOf(RetryLaterError)
    expect(run).toHaveBeenCalledTimes(3)
    expect(frame.html).toBe(large('<p>edit 3</p>'))
  })

  it('answers nothing for a frame or canvas deleted meanwhile', async () => {
    const frame = screen()
    meanwhile(() => void actions.deleteFrame(frame.id, user))
    expect(await save(frame, large('gone'))).toBeUndefined()
    meanwhile(() => void store.deleteCanvas(canvasId))
    expect(await create(large('gone'))).toBeUndefined()
  })

  it('lands the edits sent after it on the document it saved', async () => {
    const { component } = await createComponentFromHtml(canvasId, { name: 'Chip', html: '<b>Chip</b>' }, user)
    const frame = screen()
    const inserted = { frameId: frame.id, component: component.id, parent: 'main' }
    const writes = [
      save(frame, large('<p>whole</p>')),
      runCanvasWrite(canvasId, {
        type: 'edit-frame-html',
        frameId: frame.id,
        find: '<p>whole</p>',
        replace: '<p>edited</p>',
        actor: agent,
        inline: 'mcp',
      }),
      runCanvasWrite(canvasId, { type: 'insert-instance', input: inserted, actor: agent }),
    ]
    await Promise.all(writes)
    expect(frame.html).toMatch(/<p>edited<\/p>.*<b[^>]*>Chip<\/b>/)
  })

  it.each([
    ['as the frame has it', (html: string) => html],
    ['in single quotes', (html: string) => html.replace(/component="(\w+)"/, "component='$1'")],
    ['without quotes', (html: string) => html.replace(/component="(\w+)"/, 'component=$1')],
    ['escaped', (html: string) => html.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')],
  ])('leaves a main in its frame when another is sent the same document, its marker %s', async (_how, written) => {
    const def = blankComponent({ name: 'Badge', by: user.name, props: [] })
    store.saveComponent(canvasId, def)
    const marked = (text: string) => large(`<b ${DOOP_ATTR.component}="${def.id}">${text}</b>`)
    const home = screen()
    await save(home, marked('Badge'))
    const [saved] = store.getComponents(canvasId)
    expect(saved).toMatchObject({ mainFrameId: home.id, template: expect.stringContaining('Badge') })
    const other = screen()
    await save(other, written(marked('Another')))
    expect(store.getComponents(canvasId)[0]).toMatchObject({ mainFrameId: home.id, rev: saved!.rev })
    expect(other.html).not.toContain(`${DOOP_ATTR.component}=`)
    expect(home.html).toContain(`${DOOP_ATTR.component}="${def.id}"`)
    /* a main brought in by an edit, one half of its marker in the frame already */
    const half = screen(large(`<i>${DOOP_ATTR.component}="${def.id.slice(0, 4)}|</i>`))
    await runCanvasWrite(canvasId, {
      type: 'edit-frame-html',
      frameId: half.id,
      find: `<i>${DOOP_ATTR.component}="${def.id.slice(0, 4)}|</i>`,
      replace: `<b ${DOOP_ATTR.component}="${def.id}">Third</b>`,
      actor: agent,
      inline: 'mcp',
    })
    expect(store.getComponents(canvasId)[0]).toMatchObject({ mainFrameId: home.id, rev: saved!.rev })
  })

  it('answers with the frame as it was saved, though the next save lands before the notes are there', async () => {
    const { saveDocument } = await import('../server/agents/agentDocuments.ts')
    const frame = screen()
    const saved = await saveDocument(frame, { html: large('mine'), actor: agent, surface: 'mcp' })
    /* what the caller reads before the notes is its own save */
    expect(frame.html).toBe(large('mine'))
    const { updatedAt } = frame
    actions.updateFrame(frame.id, { html: large('theirs') }, user)
    expect(frame.updatedAt).toBeGreaterThan(updatedAt)
    expect(saved.ok && (await saved.review)).toEqual({ notes: [], asSent: true })
  })

  it('is answered before the write waiting behind it changes the frame', async () => {
    const { saveDocument } = await import('../server/agents/agentDocuments.ts')
    const frame = screen()
    const versions: number[] = []
    const read = () => void versions.push(frame.updatedAt)
    await Promise.all([
      saveDocument(frame, { html: large('<p>first</p>'), actor: agent, surface: 'mcp' }).then(read),
      runCanvasWrite(canvasId, {
        type: 'write-frame',
        frameId: frame.id,
        patch: { name: 'Renamed' },
        actor: user,
      }).then(read),
    ])
    expect(frame).toMatchObject({ name: 'Renamed', html: large('<p>first</p>') })
    expect(versions[0]).toBeLessThan(versions[1]!)
  })

  it('keeps the save when what to say of it cannot be told', async () => {
    const frame = screen()
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { saveDocument } = await import('../server/agents/agentDocuments.ts')
    let jobs = 0
    meanwhile(() => {
      if (++jobs === 2) throw new Error('worker stopped')
    })
    const saved = await saveDocument(frame, { html: large('saved'), actor: agent, surface: 'mcp' })
    expect(saved.ok && (await saved.review)).toEqual({ notes: [], asSent: false })
    expect(frame.html).toBe(large('saved'))
    expect(said).toHaveBeenCalledOnce()
  })
})

describe('large direct HTML edits', () => {
  const large = (extra = '') =>
    actions.createFrame(
      canvasId,
      {
        name: 'Screen',
        html: doc(`<p>first</p><span>second</span>${extra}${'plain text '.repeat(3500)}`),
      },
      user,
    )!
  const edit = (frame: Frame, find = 'first', replace = 'edited') =>
    runCanvasWrite(canvasId, {
      type: 'edit-frame-html',
      frameId: frame.id,
      find,
      replace,
      actor: agent,
      inline: 'mcp',
    })

  it('charges worker parses, broadcasts on commit and rolls back with the request', async () => {
    const { component } = await createComponentFromHtml(canvasId, { name: 'Chip', html: '<b>Chip</b>' }, user)
    const frame = large(`<doop-use component="${component.id}"></doop-use>`)
    const prior = frame.html
    const run = vi.spyOn(Piscina.prototype, 'run')
    try {
      sent = []
      const request = openTransaction()
      await request.run(() =>
        runOperation('edit', canvasId, async () => {
          expect(await edit(frame)).toMatchObject({ ok: true })
          expect(usage().parsedBytes).toBeGreaterThan(0)
        }),
      )
      expect(run).toHaveBeenCalledOnce()
      expect(frame.html).toContain('edited')
      expect(sent).toEqual([])
      request.rollback()
      expect(frame.html).toBe(prior)
      expect(await edit(frame)).toMatchObject({ ok: true })
      expect(frame.html).toContain('edited')
      expect(types()).toContain('frame:updated')
    } finally {
      run.mockRestore()
    }
  })

  it('commits a main revision and its frame as a unit, rolling both back on failure', async () => {
    const def = blankComponent({ name: 'Pill', by: 'Tester', props: [] })
    store.saveComponent(canvasId, def)
    const frame = large()
    actions.updateFrame(
      frame.id,
      { html: frame.html.replace('<p>first</p>', `<p ${DOOP_ATTR.component}="${def.id}">first</p>`) },
      user,
    )
    const revision = () => store.getComponents(canvasId).find((item) => item.id === def.id)!
    const before = revision()
    const failure = refuseNextWrite()
    try {
      await expect(edit(frame)).rejects.toThrow('storage refused')
      expect(revision()).toEqual(before)
      expect(frame.html).toContain('first')
    } finally {
      failure.mockRestore()
    }
    expect(await edit(frame)).toMatchObject({ ok: true })
    expect(revision().rev).toBe(before.rev + 1)
    expect(revision().template).toContain('edited')
  })

  it('rechecks token values from the composed form after an in-place token edit', async () => {
    actions.createTokens(canvasId, [{ name: '--ink', type: 'color', value: '#010203' }], user)
    const frame = large('<p style="color:var(--ink)">ink</p>')
    const pending = edit(frame, '#010203', '#abcdef')
    actions.setTokens(canvasId, [{ name: '--ink', value: '#030201' }], user)
    expect(await pending).toEqual({ ok: false, problem: { problem: 'not_found' } })
  })

  it('rematches concurrent edits and keeps both changes', async () => {
    const frame = large()
    const writes = await Promise.all([edit(frame), edit(frame, 'second', 'also')])
    expect(writes.every((write) => write.ok)).toBe(true)
    expect(frame.html).toContain('<p>edited</p><span>also</span>')
  })

  it('rechecks a stale match or refusal even if only the rendered HTML changed', async () => {
    const frame = large()
    const pending = edit(frame)
    transaction(() => store.rerenderFrame(frame.id, frame.html.replace('first', 'newer')))
    expect(await pending).toEqual({ ok: false, problem: { problem: 'not_found' } })
    expect(frame.html).toContain('newer')
    const missing = edit(frame)
    transaction(() => store.rerenderFrame(frame.id, frame.html.replace('newer', 'first')))
    expect(await missing).toMatchObject({ ok: true })
    expect(frame.html).toContain('edited')
  })

  it('keeps inline data and ambiguous replacements out of the frame', async () => {
    const frame = large()
    const prior = frame.html
    expect(await edit(frame, 'plain', 'new')).toMatchObject({ ok: false, problem: { problem: 'ambiguous' } })
    expect(await edit(frame, 'first', `<img src="data:image/png;base64,${'A'.repeat(64)}">`)).toMatchObject({
      ok: false,
      inline: expect.stringContaining('base64'),
    })
    expect(frame.html).toBe(prior)
  })

  it('is not written over a stream another agent starts while the worker runs', async () => {
    const frame = large()
    const pending = edit(frame)
    await streamChunk(frame.id, '<html><body><p>first</p>', { ...agent, name: 'Other' }, { start: true })
    await pending
    expect(frame.html).toBe('<html><body><p>first</p>')
    await streamChunk(frame.id, '</body></html>', { ...agent, name: 'Other' }, { done: true })
  })

  it('refuses a worker result over the operation budget without writing', async () => {
    const frame = large()
    const prior = frame.html
    const run = vi.spyOn(Piscina.prototype, 'run').mockResolvedValueOnce({
      ok: true,
      parsedBytes: Number.MAX_SAFE_INTEGER,
      parseMs: 1,
      output: undefined,
    })
    try {
      await expect(runOperation('edit', canvasId, () => edit(frame))).rejects.toBeInstanceOf(WorkBudgetError)
      expect(frame.html).toBe(prior)
    } finally {
      run.mockRestore()
    }
  })
})

describe('the canvas write entry, on its local host', () => {
  it('takes U+0000 out of what a command carries, which Postgres would refuse to store', async () => {
    const created = await runCanvasWrite(canvasId, {
      type: 'create-frame',
      input: { name: 'Na\u0000me', html: doc('<p>one\u0000</p>') },
      actor: agent,
    })
    expect(created).toMatchObject({ name: 'Name' })
    expect(store.getFrame(created!.id)?.html).toContain('<p>one</p>')

    await runCanvasWrite(canvasId, {
      type: 'edit-frame-html',
      frameId: created!.id,
      find: '<p>one</p>',
      replace: '<p>t\u0000wo</p>',
      actor: agent,
      inline: 'mcp',
    })
    const html = store.getFrame(created!.id)?.html ?? ''
    expect(html).toContain('<p>two</p>')
    expect(html).not.toContain('\u0000')
  })

  it('answers each command with what its action answers', async () => {
    const created = await runCanvasWrite(canvasId, { type: 'create-frame', input: { name: 'A' }, actor: user })
    expect(created).toMatchObject({ name: 'A', canvasId })
    const id = created!.id

    const written = await runCanvasWrite(canvasId, {
      type: 'write-frame',
      frameId: id,
      patch: { html: '<main><p>one</p></main>' },
      actor: user,
    })
    expect(written?.html).toContain('<p>one</p>')
    expect(await runCanvasWrite(canvasId, { type: 'write-frame', frameId: 'gone', patch: {}, actor: user })).toBe(
      undefined,
    )

    const edited = await runCanvasWrite(canvasId, {
      type: 'edit-frame-html',
      frameId: id,
      find: '<p>one</p>',
      replace: '<p>two</p>',
      actor: agent,
      inline: 'mcp',
    })
    expect(edited.ok && edited.frame.html).toContain('<p>two</p>')
    expect(
      await runCanvasWrite(canvasId, {
        type: 'edit-frame-html',
        frameId: id,
        find: '<p>missing</p>',
        replace: '',
        actor: agent,
        inline: 'mcp',
      }),
    ).toEqual({ ok: false, problem: { problem: 'not_found' } })
    expect(
      await runCanvasWrite(canvasId, {
        type: 'edit-frame-html',
        frameId: 'gone',
        find: 'a',
        replace: 'b',
        actor: agent,
        inline: 'mcp',
      }),
    ).toEqual({ ok: false, missing: true })
    const inline = await runCanvasWrite(canvasId, {
      type: 'edit-frame-html',
      frameId: id,
      find: '<p>two</p>',
      replace: `<img src="data:image/png;base64,${'A'.repeat(64)}">`,
      actor: agent,
      inline: 'resident',
    })
    expect(inline.ok).toBe(false)
    expect('inline' in inline && inline.inline).toEqual(expect.any(String))
    expect(store.getFrame(id)?.html).toContain('<p>two</p>')

    expect(await runCanvasWrite(canvasId, { type: 'frame-meta', frameId: id, patch: {}, actor: agent })).toEqual({
      ok: false,
      error: 'nothing to update',
    })
    const moved = await runCanvasWrite(canvasId, { type: 'frame-meta', frameId: id, patch: { x: 40 }, actor: agent })
    expect(moved.ok && moved.value.x).toBe(40)
    /* opened first, as the entry point does: it has no row */
    await store.open('no-such-canvas')
    expect(
      await runCanvasWrite('no-such-canvas', { type: 'frame-meta', frameId: 'gone', patch: { x: 1 }, actor: agent }),
    ).toEqual({ ok: false, error: 'canvas not found' })

    expect(
      await runCanvasWrite(canvasId, { type: 'restack-frames', frames: [{ id, z: 3 }], actor: user }),
    ).toMatchObject([{ id, z: 3 }])

    const approved = await runCanvasWrite(canvasId, {
      type: 'set-approval',
      frameId: id,
      status: APPROVED,
      user: { id: 'u1', name: 'Ada' },
    })
    expect(approved?.approval).toMatchObject({ status: 'ready_for_dev', approvedBy: 'Ada' })
    expect(
      await runCanvasWrite(canvasId, {
        type: 'agent-approval',
        frameId: 'gone',
        status: 'draft',
        user: { id: 'u1', name: 'Ada' },
        actor: agent,
      }),
    ).toEqual({ ok: false, error: 'no frame with id gone' })

    expect(await runCanvasWrite(canvasId, { type: 'delete-frame', frameId: id, actor: user })).toMatchObject({ id })
    expect(store.getFrame(id)).toBeUndefined()
  })

  it('drops the thumbnail of a deleted frame once the deletion is stored, and only then', async () => {
    const dropped: string[] = []
    purgeThumbsThrough((frameId) => void dropped.push(frameId))
    onTestFinished(() => purgeThumbsThrough(() => {}))
    const frame = actions.createFrame(canvasId, { name: 'Gone' }, user)!
    await changeOnItsWay(canvasId, () => actions.deleteFrame(frame.id, user)).refuse()
    expect(store.getFrame(frame.id)).toBeDefined()
    const deletion = changeOnItsWay(canvasId, () => actions.deleteFrame(frame.id, user))
    expect(dropped).toEqual([])
    await deletion.take()
    expect(dropped).toEqual([frame.id])
  })

  it('reports a failure only by rejecting, never by throwing from the call', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Kept' }, user)!
    const fails = refuseNextWrite()
    let answer: Promise<unknown> | undefined
    expect(() => {
      answer = runCanvasWrite(canvasId, { type: 'write-frame', frameId: frame.id, patch: { name: 'x' }, actor: user })
    }).not.toThrow()
    await expect(answer).rejects.toThrow('storage refused')
    fails.mockRestore()
    expect(store.getFrame(frame.id)?.name).toBe('Kept')
  })

  it('writes when it is called, before its answer is awaited', () => {
    const frame = actions.createFrame(canvasId, { name: 'Now' }, user)!
    const answer = runCanvasWrite(canvasId, {
      type: 'write-frame',
      frameId: frame.id,
      patch: { name: 'Renamed' },
      actor: user,
    })
    expect(store.getFrame(frame.id)?.name).toBe('Renamed')
    expect(answer).toBeInstanceOf(Promise)
  })

  it('refuses a frame of another canvas than the one it is sent for, and writes nothing', async () => {
    const elsewhere = actions.createFrame(store.createCanvas('other', 'ada').id, { name: 'Other' }, user)!
    sent = []
    for (const command of [
      { type: 'write-frame', frameId: elsewhere.id, patch: { name: 'x' }, actor: user },
      { type: 'delete-frame', frameId: elsewhere.id, actor: user },
      { type: 'frame-meta', frameId: elsewhere.id, patch: { x: 1 }, actor: user },
    ] as const)
      await expect(runCanvasWrite(canvasId, command)).rejects.toBeInstanceOf(CanvasMismatchError)
    expect(store.getFrame(elsewhere.id)).toMatchObject({ name: 'Other', x: elsewhere.x })
    expect(sent).toEqual([])
  })

  it('writes a version-checked command only while the frame is at that version', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Checked' }, user)!
    const version = frame.updatedAt
    actions.updateFrame(frame.id, { name: 'Moved on' }, user)
    sent = []
    for (const command of [
      { type: 'write-frame', frameId: frame.id, patch: { name: 'stale' }, actor: user, ifUpdatedAt: version },
      { type: 'delete-frame', frameId: frame.id, actor: user, ifUpdatedAt: version },
      {
        type: 'set-approval',
        frameId: frame.id,
        status: APPROVED,
        user: { id: 'u1', name: 'Ada' },
        ifUpdatedAt: version,
      },
    ] as const) {
      const refused = await runCanvasWrite(canvasId, command).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(FrameVersionConflict)
      /* what REST answers with, as `requireFrame` always did */
      expect((refused as InstanceType<typeof FrameVersionConflict>).message).toBe(FRAME_CHANGED)
      expect((refused as InstanceType<typeof FrameVersionConflict>).frame).toBe(store.getFrame(frame.id))
    }
    expect(store.getFrame(frame.id)).toMatchObject({ name: 'Moved on' })
    expect(store.getFrame(frame.id)?.approval).toBeUndefined()
    expect(sent).toEqual([])
    const current = store.getFrame(frame.id)!.updatedAt
    expect(
      await runCanvasWrite(canvasId, {
        type: 'write-frame',
        frameId: frame.id,
        patch: { name: 'Fresh' },
        actor: user,
        ifUpdatedAt: current,
      }),
    ).toMatchObject({ name: 'Fresh' })
  })

  it('sends what an operation wrote after it commits, in the order the actions sent it before', async () => {
    /* each on a canvas of its own, so the second finds only the frames it made */
    const run = async (write: (name: string) => Promise<void> | void) => {
      canvasId = store.createCanvas('order', 'ada').id
      sent = []
      await transaction(async () => {
        await write('First')
        await write('Second')
        expect(sent).toEqual([])
      })
      return types()
    }
    const direct = await run((name) => {
      const frame = actions.createFrame(canvasId, { name }, user)!
      actions.updateFrame(frame.id, { html: `<p>${name}</p>` }, user)
    })
    const routed = await run(async (name) => {
      const frame = await runCanvasWrite(canvasId, { type: 'create-frame', input: { name }, actor: user })
      await runCanvasWrite(canvasId, {
        type: 'write-frame',
        frameId: frame!.id,
        patch: { html: `<p>${name}</p>` },
        actor: user,
      })
    })
    expect(routed).toEqual(direct)
    expect(routed.length).toBeGreaterThan(0)
  })

  it('hands back the promise of a command whose action awaits', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Versioned', html: '<main><p>a</p></main>' }, user)!
    const restore = runCanvasWrite(canvasId, {
      type: 'restore-version',
      frameId: frame.id,
      versionId: 'no-such-version',
      actor: user,
    })
    expect(restore).toBeInstanceOf(Promise)
    /* the version is read from the database, which has none: null, as the action answers */
    await expect(restore).resolves.toBe(null)
  })
})

describe('a rejected canvas write inside each kind of operation', () => {
  it('a plain operation (as a request runs in) is undone and tells nobody', async () => {
    const fails = refuseNextWrite()
    let created: string | undefined
    await expect(
      runOperation('test', canvasId, async () => {
        created = (await runCanvasWrite(canvasId, { type: 'create-frame', input: { name: 'Undone' }, actor: user }))!.id
        await runCanvasWrite(canvasId, { type: 'write-frame', frameId: created, patch: { name: 'x' }, actor: user })
      }),
    ).rejects.toThrow('storage refused')
    fails.mockRestore()
    expect(store.getFrame(created!)).toBeUndefined()
    expect(sent).toEqual([])
  })

  it('an MCP tool call is undone and tells nobody', async () => {
    const fails = refuseNextWrite()
    let created: string | undefined
    /* the wrapper every MCP tool runs in (server/agents/toolLoads.ts), with what a tool does */
    await expect(
      withArgsCanvases(
        {},
        async () => {
          created = (await runCanvasWrite(canvasId, {
            type: 'create-frame',
            input: { name: 'From a tool' },
            actor: agent,
          }))!.id
          await runCanvasWrite(canvasId, { type: 'write-frame', frameId: created, patch: { name: 'x' }, actor: agent })
        },
        'create_frame',
      ),
    ).rejects.toThrow('storage refused')
    fails.mockRestore()
    expect(store.getFrame(created!)).toBeUndefined()
    expect(sent).toEqual([])
  })

  it('a resident tool call answers an error, is undone and tells nobody', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Home', html: doc('<p>before</p>') }, user)!
    sent = []
    const fails = refuseNextWrite()
    const input = { frame_id: frame.id, html: doc('<p>after</p>'), version: String(frame.updatedAt) }
    const result = await execTool(
      { type: 'tool_use', id: 't1', name: 'set_frame_html', input },
      canvasId,
      actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' }),
      newRunState(),
    )
    fails.mockRestore()
    expect(result.is_error).toBe(true)
    expect(String(result.content)).toContain('storage refused')
    expect(store.getFrame(frame.id)?.html).toContain('<p>before</p>')
    expect(sent).toEqual([])
  })
})

describe('streams through the canvas write entry', () => {
  const base64 = (chars: number) => 'QUJD'.repeat(Math.ceil(chars / 4)).slice(0, chars)

  it('appends a chunk, and answers a frame that is gone as missing', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Streamed' }, agent)!
    const first = await runCanvasWrite(canvasId, {
      type: 'append-frame-html',
      frameId: frame.id,
      chunk: '<!doctype html><html><head></head><body><p>one</p>',
      actor: agent,
      start: true,
      inline: 'mcp',
    })
    expect(first.ok && first.frame.html).toContain('<p>one</p>')
    expect(actions.isFrameMidStream(frame.id)).toBe(true)
    const last = await runCanvasWrite(canvasId, {
      type: 'append-frame-html',
      frameId: frame.id,
      chunk: '<p>two</p></body></html>',
      actor: agent,
      done: true,
    })
    expect(last.ok && last.frame.html).toContain('<p>two</p>')
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
    expect(
      await runCanvasWrite(canvasId, { type: 'append-frame-html', frameId: 'gone', chunk: 'x', actor: agent }),
    ).toEqual({ ok: false, missing: true })
  })

  it('refuses a chunk that adds inline data, in the words the MCP tool used, and writes nothing', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Inline' }, agent)!
    const html = '<!doctype html><html><head></head><body>'
    await runCanvasWrite(canvasId, {
      type: 'append-frame-html',
      frameId: frame.id,
      chunk: html,
      actor: agent,
      start: true,
      inline: 'mcp',
    })
    const whole = await runCanvasWrite(canvasId, {
      type: 'append-frame-html',
      frameId: frame.id,
      chunk: `<img src="data:image/png;base64,${base64(64)}">`,
      actor: agent,
      inline: 'mcp',
    })
    expect(!whole.ok && 'inline' in whole && whole.inline).toMatch(/^Refused, nothing was written:/)
    /* a block of base64 sent in two chunks, each too short to be one: the second completes it */
    const half = base64(3000)
    expect(
      (
        await runCanvasWrite(canvasId, {
          type: 'append-frame-html',
          frameId: frame.id,
          chunk: `<script>const a = "${half}`,
          actor: agent,
          inline: 'mcp',
        })
      ).ok,
    ).toBe(true)
    const completing = await runCanvasWrite(canvasId, {
      type: 'append-frame-html',
      frameId: frame.id,
      chunk: `${half}"</script>`,
      actor: agent,
      inline: 'mcp',
    })
    expect(!completing.ok && 'inline' in completing && completing.inline).toMatch(
      /^Refused, this chunk was not written:[\s\S]*Begin the frame again \(start=true\)/,
    )
    expect(store.getFrame(frame.id)?.html).not.toContain(`${half}"`)
    await expect(
      runCanvasWrite(canvasId, {
        type: 'append-frame-html',
        frameId: frame.id,
        chunk: `<img src="data:image/png;base64,${base64(64)}">`,
        actor: user,
      }),
    ).rejects.toThrow(/base64/)
    expect(store.getFrame(frame.id)?.html).not.toContain('data:image')
  })

  it('checks every whole document and keeps legacy frames editable', async () => {
    const uri = `data:image/png;base64,${base64(64)}`
    const refused = await runCanvasWrite(canvasId, {
      type: 'create-frame',
      input: { name: 'Agent', html: doc(`<img src="${uri}">`) },
      actor: agent,
      inline: 'resident',
    })
    expect(refused).toMatchObject({
      ok: false,
      inline: expect.stringMatching(/^Refused, nothing was written:/),
    })
    expect(store.getCanvas(canvasId)!.frames.some((frame) => frame.name === 'Agent')).toBe(false)
    const input = { name: 'Person', html: doc(`<img src="${uri}">`) }
    await expect(runCanvasWrite(canvasId, { type: 'create-frame', input, actor: user })).rejects.toThrow(/base64/)
    // A frame from before extraction with a file the asset store cannot read.
    const kept = actions.createFrame(canvasId, input, user)!
    const edited = await runCanvasWrite(canvasId, {
      type: 'write-frame',
      frameId: kept.id,
      patch: { html: doc(`<p>New</p><img src="${uri}">`) },
      actor: user,
      browser: true,
    })
    expect(edited?.html).toContain(uri)
    const copied = await runCanvasWrite(canvasId, {
      type: 'write-frame',
      frameId: kept.id,
      patch: { html: doc(`<img src="${uri}"><img src="${uri}">`) },
      actor: agent,
      inline: 'mcp',
    })
    expect(copied).toMatchObject({ ok: false, inline: expect.stringContaining('base64') })
    /* a rewrite may carry over what the frame holds, on either surface */
    for (const surface of ['mcp', 'resident'] as const) {
      const carried = await runCanvasWrite(canvasId, {
        type: 'write-frame',
        frameId: kept!.id,
        patch: { html: doc(`<p>${surface}</p><img src="${uri}">`) },
        actor: agent,
        inline: surface,
      })
      expect(carried && 'inline' in carried).toBe(false)
    }
    const added = await runCanvasWrite(canvasId, {
      type: 'write-frame',
      frameId: kept!.id,
      patch: { html: doc(`<img src="data:image/gif;base64,${base64(64)}">`) },
      actor: agent,
      inline: 'mcp',
    })
    expect(added).toMatchObject({ ok: false, inline: expect.any(String) })
    /* a frame that is not there is checked as holding nothing, never skipped */
    expect(
      await runCanvasWrite(canvasId, {
        type: 'write-frame',
        frameId: 'gone',
        patch: { html: doc(`<img src="${uri}">`) },
        actor: agent,
        inline: 'mcp',
      }),
    ).toMatchObject({ ok: false, inline: expect.any(String) })
    expect(store.getFrame(kept!.id)?.html).toContain('<p>resident</p>')
  })

  it('reads what a frame holds only once a candidate is found, and then once', () => {
    let reads = 0
    const held = () => {
      reads++
      return ''
    }
    expect(newInlineData('<p>nothing here</p>', held)).toEqual([])
    expect(reads).toBe(0)
    newInlineData(`<img src="data:image/png;base64,QUJD"><img src="data:image/gif;base64,REVG">`, held)
    expect(reads).toBe(1)
  })

  it('a rejected chunk is undone inside its operation, opens no stream and tells nobody', async () => {
    const frame = actions.createFrame(canvasId, { name: 'Refused', html: doc('<p>before</p>') }, agent)!
    sent = []
    const fails = refuseNextWrite()
    await expect(
      runOperation('mcp append_frame_html', canvasId, () =>
        runCanvasWrite(canvasId, {
          type: 'append-frame-html',
          frameId: frame.id,
          chunk: '<!doctype html><html><body><p>after',
          actor: agent,
          start: true,
          inline: 'mcp',
        }),
      ),
    ).rejects.toThrow('storage refused')
    fails.mockRestore()
    expect(store.getFrame(frame.id)?.html).toContain('<p>before</p>')
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
    expect(sent).toEqual([])
  })

  it('settles an idle stream through the entry, and closes one whose settling is refused', async () => {
    const settledFrame = actions.createFrame(canvasId, { name: 'Idle' }, agent)!
    await streamChunk(settledFrame.id, '<!doctype html><html><head></head><body><p>half', agent, { start: true })
    sent = []
    await settleIdleStreams(Date.now() + 60_000)
    expect(actions.isFrameMidStream(settledFrame.id)).toBe(false)
    expect(types()).toContain('frame:streaming')

    /* a stream that is behind its component, so that settling it rewrites the frame */
    const def = blankComponent({ name: 'Pill', by: 'Tester', props: [] })
    store.saveComponent(canvasId, def)
    const main = actions.createFrame(canvasId, { name: 'Pill main', html: '' }, user)!
    actions.updateFrame(main.id, { html: doc(`<div class="pill" ${DOOP_ATTR.component}="${def.id}">Old</div>`) }, user)
    const refusedFrame = actions.createFrame(canvasId, { name: 'Too heavy' }, agent)!
    await streamChunk(refusedFrame.id, doc(`<doop-use component="${def.id}"></doop-use>`), agent, {
      start: true,
    })
    await updateComponent(canvasId, def.id, { html: `<div class="pill">Fresh</div>` }, user)
    const html = store.getFrame(refusedFrame.id)!.html
    expect(html).not.toContain('Fresh')
    const refuses = vi.spyOn(store, 'keepFrame').mockImplementationOnce(() => {
      throw new WorkBudgetError('settle', canvasId, 'bytes')
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await settleIdleStreams(Date.now() + 60_000)
    const refusedOnce = refuses.mock.calls.length
    refuses.mockRestore()
    logged.mockRestore()
    expect(refusedOnce).toBeGreaterThan(0)
    /* the settling was undone, the stream closed all the same */
    expect(actions.isFrameMidStream(refusedFrame.id)).toBe(false)
    expect(store.getFrame(refusedFrame.id)?.html).toBe(html)
  })
})

describe('streams into large frames', () => {
  const filler = 'plain text '.repeat(3500)
  const opening = '<!doctype html><html><head><title>Live</title></head><body><main>'
  let run: MockInstance<typeof Piscina.prototype.run>
  let badge: string

  beforeEach(async () => {
    actions.createTokens(canvasId, [{ name: '--ink', type: 'color', value: '#123456' }], user)
    badge = await component('Badge', '<b class="badge">New</b>')
    run = vi.spyOn(Piscina.prototype, 'run')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    /* with its frames go the streams still open into them */
    for (const frame of [...store.getCanvas(canvasId)!.frames]) actions.deleteFrame(frame.id, user)
  })

  /** A component with its main in a frame of its own. */
  async function component(name: string, html: string) {
    const def = (await createComponentFromHtml(canvasId, { name, html }, user)).component
    return def.id
  }
  const screen = () => actions.createFrame(canvasId, { name: 'Screen', html: doc('<p>before</p>') }, user)!
  const append = (frame: Frame, chunk: string, more: { start?: boolean; done?: boolean; actor?: Actor } = {}) =>
    runCanvasWrite(canvasId, {
      type: 'append-frame-html',
      frameId: frame.id,
      chunk,
      actor: agent,
      inline: 'mcp',
      ...more,
    })
  /** A frame with a stream open in it, large by now. */
  async function streamed(more = '') {
    const frame = screen()
    await append(frame, opening + more + filler, { start: true })
    return frame
  }
  /** Something else happens while the next steps are on the worker, each time until told to stop. */
  function meanwhile(happens: () => unknown, times = 1) {
    run.mockRestore()
    const real = Piscina.prototype.run
    run = vi.spyOn(Piscina.prototype, 'run').mockImplementation(async function (this: Piscina, ...args) {
      const reply: unknown = await real.apply(this, args)
      if (times-- > 0) await happens()
      return reply
    })
  }

  it('shows the room each chunk fit to paint, as the worker made it', async () => {
    const frame = screen()
    sent = []
    vi.mocked(healPartialHtml).mockClear()
    await append(frame, `${opening}<p>One</p>`, { start: true })
    await append(
      frame,
      `<doop-use component="${badge}"></doop-use><doop-use component="Nobody"></doop-use><script>half(`,
    )
    const lastShown = () => sent.filter((message) => message.type === 'frame:updated').at(-1)
    const shown = lastShown()
    expect(shown).toMatchObject({ frame: { html: expect.stringContaining('class="badge"') } })
    expect(shown).not.toMatchObject({ frame: { html: expect.stringContaining('half(') } })
    expect(frame.html).toContain('half(')
    await append(frame, ')</script><p>Two</p></main></body></html>', { done: true })
    expect(lastShown()).toMatchObject({ frame: { html: frame.html } })
    expect(actions.takeComponentIssues(frame.id)).toMatchObject([{ code: 'unknown_component' }])
    /* that takes a search of the whole document */
    expect(healPartialHtml).not.toHaveBeenCalled()
  })

  it('refuses a last chunk that leaves a tag open, and takes it when it comes again', async () => {
    const frame = await streamed()
    const html = frame.html
    await expect(append(frame, `<doop-use component="${badge}">`, { done: true })).rejects.toThrow(WriteRefusedError)
    expect(frame.html).toBe(html)
    expect(actions.isFrameMidStream(frame.id)).toBe(true)
    await append(frame, `<doop-use component="${badge}"></doop-use></main></body></html>`, { done: true })
    expect(frame.html).toContain('class="badge"')
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
  })

  it('refuses inline data split across two chunks', async () => {
    const frame = await streamed()
    await append(frame, '<img src="data:image/png;ba')
    const html = frame.html
    const rest = await append(frame, `se64,${'A'.repeat(64)}">`)
    expect(rest).toMatchObject({ ok: false, inline: expect.stringMatching(/^Refused, this chunk was not written:/) })
    expect(frame.html).toBe(html)
  })

  it('takes a step again when a component changed while the worker had it', async () => {
    const frame = await streamed(`<doop-use component="${badge}"></doop-use>`)
    meanwhile(() => updateComponent(canvasId, badge, { html: '<b class="badge">Fresh</b>' }, user))
    await append(frame, '<p>end</p></main></body></html>', { done: true })
    const steps = run.mock.calls.filter(([task]) => (task as { job: string }).job === 'streamFrame')
    expect(steps).toHaveLength(2)
    expect(frame.html).toContain('>Fresh</b>')
    expect(frame.html.match(/<p>end<\/p>/g)).toHaveLength(1)
  })

  it('writes nothing on a canvas that keeps changing, and keeps the stream open', async () => {
    const frame = await streamed()
    const html = frame.html
    let value = 1
    meanwhile(() => actions.setTokens(canvasId, [{ name: '--ink', value: `#00000${value++}` }], user), 3)
    await expect(append(frame, '<p>late</p>')).rejects.toThrow(RetryLaterError)
    expect(frame.html).toBe(html)
    expect(await append(frame, '<p>late</p>')).toMatchObject({ ok: true })
    expect(frame.html).toContain('<p>late</p>')
  })

  it('puts chunks sent at once in their order, and answers one whose frame is gone', async () => {
    const frame = await streamed()
    await Promise.all(['one', 'two', 'three'].map((word) => append(frame, `<p>${word}</p>`)))
    expect(frame.html).toMatch(/<p>one<\/p><p>two<\/p><p>three<\/p>/)
    meanwhile(() => actions.deleteFrame(frame.id, user))
    expect(await append(frame, '<p>four</p>')).toEqual({ ok: false, missing: true })
  })

  it('carries a main written in the stream to its other instances', async () => {
    const other = actions.createFrame(
      canvasId,
      { name: 'Other', html: doc(`<doop-use component="${badge}"></doop-use>`) },
      user,
    )!
    const main = store.getFrame(store.getComponents(canvasId)[0]!.mainFrameId!)!
    await append(main, `${opening}<b class="badge" ${DOOP_ATTR.component}="${badge}">Streamed</b>${filler}`, {
      start: true,
    })
    await append(main, '</main></body></html>', { done: true })
    expect(store.getComponents(canvasId)[0]!.template).toContain('Streamed')
    await vi.waitFor(() => expect(store.getFrame(other.id)!.html).toContain('Streamed'))
  })

  it('settles one nobody sends to any more, and lets a chunk that comes meanwhile wait for it', async () => {
    const frame = await streamed(`<doop-use component="${badge}"></doop-use><script>half(`)
    await updateComponent(canvasId, badge, { html: '<b class="badge">Fresh</b>' }, user)
    run.mockClear()
    sent = []
    let late: Promise<unknown> | undefined
    meanwhile(() => {
      late = append(frame, '<p>late</p>')
    })
    await settleIdleStreams(Date.now() + 60_000)
    await late
    expect(run.mock.calls[0]?.[0]).toMatchObject({ job: 'streamFrame', input: { step: { kind: 'settle' } } })
    const ofFrame = sent.filter((message) => 'frameId' in message && message.frameId === frame.id)
    /* closed, and begun again by the chunk that waited */
    expect(ofFrame.flatMap((message) => (message.type === 'frame:streaming' ? [message.active] : []))).toEqual([
      false,
      true,
    ])
    const settled = sent.find((message) => message.type === 'frame:updated' && message.frame.id === frame.id)
    expect(settled).toMatchObject({ frame: { html: expect.stringContaining('>Fresh</b>') } })
    expect(settled).not.toMatchObject({ frame: { html: expect.stringContaining('half(') } })
    expect(frame.html).toContain('>Fresh</b>')
    expect(frame.html).toContain('<p>late</p>')
  })
})

describe('settling idle streams', () => {
  /** A stream whose settling rewrites its frame: it uses a component that changed since. */
  async function streamBehindItsComponent(name: string) {
    const def = blankComponent({ name, by: 'Tester', props: [] })
    store.saveComponent(canvasId, def)
    const main = actions.createFrame(canvasId, { name: `${name} main`, html: '' }, user)!
    actions.updateFrame(main.id, { html: doc(`<div class="pill" ${DOOP_ATTR.component}="${def.id}">Old</div>`) }, user)
    const frame = actions.createFrame(canvasId, { name: `${name} page` }, agent)!
    await streamChunk(frame.id, doc(`<doop-use component="${def.id}"></doop-use>`), agent, { start: true })
    await updateComponent(canvasId, def.id, { html: `<div class="pill">Fresh</div>` }, user)
    return frame
  }

  it('leaves open a stream that receives a chunk while an earlier one settles', async () => {
    const first = actions.createFrame(canvasId, { name: 'First' }, agent)!
    const second = actions.createFrame(canvasId, { name: 'Second' }, agent)!
    for (const frame of [first, second])
      await streamChunk(frame.id, '<!doctype html><html><head></head><body><p>half', agent, { start: true })
    /* the chunk below must not share a millisecond with the streams' last activity: move the clock on */
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5 })
    try {
      const pass = settleIdleStreams(Date.now() + 60_000)
      /* the pass is still at the first: a worker has it */
      expect(actions.isFrameMidStream(first.id)).toBe(true)
      await streamChunk(second.id, '<p>more</p>', agent)
      await pass
      expect(actions.isFrameMidStream(first.id)).toBe(false)
      expect(actions.isFrameMidStream(second.id)).toBe(true)
      expect(store.getFrame(second.id)?.html).toContain('<p>more</p>')
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a failing settle after 1 s and 5 s, then closes the stream, saying so', async () => {
    const frame = await streamBehindItsComponent('Failing')
    const html = store.getFrame(frame.id)!.html
    const fails = vi.spyOn(store, 'keepFrame').mockImplementation(() => {
      throw new Error('storage refused')
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    /* the clock alone is faked: settling sets no timer of its own */
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 })
    const pass = async (advance: number) => {
      vi.setSystemTime(Date.now() + advance)
      await settleIdleStreams()
    }
    const tries = () => fails.mock.calls.length
    try {
      await pass(0)
      const once = tries()
      expect(once).toBeGreaterThan(0)
      await pass(999) /* too soon: not tried */
      expect(tries()).toBe(once)
      await pass(1)
      const twice = tries()
      expect(twice).toBeGreaterThan(once)
      expect(actions.isFrameMidStream(frame.id)).toBe(true)
      await pass(4_999) /* too soon */
      expect(tries()).toBe(twice)
      await pass(1)
      expect(tries()).toBeGreaterThan(twice)
    } finally {
      vi.useRealTimers()
      fails.mockRestore()
    }
    const lines = logged.mock.calls.map((call) => String(call[0]))
    logged.mockRestore()
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
    expect(store.getFrame(frame.id)?.html).toBe(html)
    /* the error once, with its stack, and the close */
    expect(lines.filter((line) => line.includes('settling the stream of frame'))).toHaveLength(1)
    expect(lines.filter((line) => line.includes('closed the stream of frame'))).toHaveLength(1)
    expect(settleRetriesPending()).toBe(0)
  })

  it('forgets a failed settle once its stream has closed another way', async () => {
    const frame = await streamBehindItsComponent('Forgotten')
    const fails = vi.spyOn(store, 'keepFrame').mockImplementationOnce(() => {
      throw new Error('storage refused')
    })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await settleIdleStreams(Date.now() + 60_000)
    fails.mockRestore()
    logged.mockRestore()
    expect(settleRetriesPending()).toBe(1)
    /* the agent sends its last chunk after all */
    await streamChunk(frame.id, '</body></html>', agent, { done: true })
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
    await settleIdleStreams(Date.now() + 60_000)
    expect(settleRetriesPending()).toBe(0)
  })

  it('never rejects: a throw while closing, or anywhere in a pass, is logged, and the next pass runs', async () => {
    const frame = await streamBehindItsComponent('Throwing')
    const refuses = vi.spyOn(store, 'keepFrame').mockImplementationOnce(() => {
      throw new WorkBudgetError('settle', canvasId, 'bytes')
    })
    /* the log line after a close throws: the close's own guard catches it */
    const logged = vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      if (String(line).includes('closed the stream of frame')) throw new Error('the log broke')
    })
    await expect(settleIdleStreams(Date.now() + 60_000)).resolves.toBeUndefined()
    refuses.mockRestore()
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
    expect(logged.mock.calls.some(([line]) => String(line).includes('could not close'))).toBe(true)

    /* a throw outside the close (here the budget line itself): the pass's guard catches it */
    const other = await streamBehindItsComponent('Throwing again')
    const refusesAgain = vi.spyOn(store, 'keepFrame').mockImplementationOnce(() => {
      throw new WorkBudgetError('settle', canvasId, 'bytes')
    })
    logged.mockImplementation((line: unknown) => {
      if (String(line).startsWith('[streams] ') && String(line).includes('was stopped'))
        throw new Error('the log broke')
    })
    await expect(settleIdleStreams(Date.now() + 60_000)).resolves.toBeUndefined()
    refusesAgain.mockRestore()
    expect(logged.mock.calls.some(([line]) => String(line).includes('settling idle streams failed'))).toBe(true)
    logged.mockRestore()

    /* and the next pass runs, and settles */
    expect(actions.isFrameMidStream(other.id)).toBe(true)
    await settleIdleStreams(Date.now() + 60_000)
    expect(actions.isFrameMidStream(other.id)).toBe(false)
  })

  it('answers an inline refusal, by type, exactly when the command may carry inline', () => {
    const appendUnchecked = () =>
      runCanvasWrite('c', { type: 'append-frame-html', frameId: 'f', chunk: '', actor: user })
    expectTypeOf<Awaited<ReturnType<typeof appendUnchecked>>>().toEqualTypeOf<
      { ok: true; frame: Frame } | { ok: false; missing: true }
    >()
    const surface = undefined as 'mcp' | 'resident' | undefined
    const appendMaybe = () =>
      runCanvasWrite('c', { type: 'append-frame-html', frameId: 'f', chunk: '', actor: user, inline: surface })
    expectTypeOf<Awaited<ReturnType<typeof appendMaybe>>>().toEqualTypeOf<
      { ok: true; frame: Frame } | { ok: false; missing: true } | { ok: false; inline: string }
    >()
    const createUnchecked = () => runCanvasWrite('c', { type: 'create-frame', input: { name: 'x' }, actor: user })
    expectTypeOf<Awaited<ReturnType<typeof createUnchecked>>>().toEqualTypeOf<Frame | undefined>()
  })
})

describe('an agent’s write into a frame another agent streams into', () => {
  const codex: Actor = { name: 'Codex', kind: 'agent', color: '#111' }
  const opening = '<!doctype html><html><head></head><body><main><h1>Title</h1>'
  const write = {
    edit: { type: 'edit-frame-html', find: 'Title', replace: 'Edited', inline: 'mcp' },
    save: { type: 'write-frame', patch: { html: doc('<h1>Edited</h1>') }, inline: 'mcp' },
    design: { type: 'write-frame', patch: { html: doc('<h1>Edited</h1>') }, inline: 'mcp', replace: true },
  } as const
  type Send = (frame: Frame) => Promise<unknown>
  const send =
    (what: keyof typeof write): Send =>
    (frame) =>
      runCanvasWrite(canvasId, { ...write[what], frameId: frame.id, actor: codex })
  const place: Send = (frame) =>
    runCanvasWrite(canvasId, { type: 'insert-instance', input: { frameId: frame.id, component: 'Card' }, actor: codex })

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await createComponentFromHtml(canvasId, { name: 'Card', html: '<b class="card">Card</b>' }, user)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** A frame the first agent has streamed this much into, and `idle` ms gone by since. */
  async function streamed(html: string, idle: number) {
    const frame = actions.createFrame(canvasId, { name: 'Live' }, user)!
    await streamChunk(frame.id, opening + html, agent, { start: true })
    vi.setSystemTime(Date.now() + idle)
    return frame
  }

  it.each([
    ['an edit', send('edit')],
    ['a whole save', send('save')],
    ['an instance placed', place],
  ])('refuses %s while chunks may still come', async (_what, writes) => {
    const frame = await streamed('<p>Rest</p>', 29_000)
    const { html } = frame
    await expect(writes(frame)).rejects.toThrow('Doop is streaming this frame')
    expect(frame.html).toBe(html)
    expect(actions.isFrameMidStream(frame.id)).toBe(true)
    /* the design put in its place goes in at any time */
    await send('design')(frame)
    expect(frame.html).toContain('<h1>Edited</h1>')
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
  })

  it.each([
    ['an edit', send('edit'), ''],
    ['an edit of a large frame', send('edit'), 'plain text '.repeat(3500)],
    ['a whole save', send('save'), ''],
    ['an instance placed', place, ''],
  ])('takes %s once the stream is abandoned, as after the clock settled it', async (_what, writes, more) => {
    /** What the write leaves, the ids it mints set aside. */
    async function outcome(settle: () => unknown) {
      /* the stream left a component tag open, which is not for the other agent to close */
      const frame = await streamed(`${more}<doop-use component="Card"><p>Rest</p>`, 31_000)
      await settle()
      await writes(frame)
      expect(actions.isFrameMidStream(frame.id)).toBe(false)
      const html = frame.html.replace(/ data-doop-(?:id|part)="[^"]*"/g, '')
      return { html, issues: actions.peekComponentIssues(frame.id) }
    }
    const settled = await outcome(() => settleIdleStreams())
    expect(settled.html).toMatch(writes === place ? /<p>Rest<\/p>.*class="card"/s : '<h1>Edited</h1>')
    expect(await outcome(() => {})).toEqual(settled)
  })

  it('puts a design in an abandoned stream’s place at the version it was made for', async () => {
    const frame = await streamed('<doop-use component="Card"><p>Rest</p>', 31_000)
    const { updatedAt: ifUpdatedAt } = frame
    await runCanvasWrite(canvasId, { ...write.design, frameId: frame.id, ifUpdatedAt, actor: codex })
    expect(frame.html).toContain('<h1>Edited</h1>')
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
  })

  it('changes a component once when the stream was into its main’s frame, though the write is sent twice', async () => {
    const card = store.getComponents(canvasId)[0]!
    const main = store.getFrame(card.mainFrameId!)!
    await streamChunk(main.id, main.html.replace('</body></html>', ''), agent, { start: true })
    vi.setSystemTime(Date.now() + 31_000)
    const input = { html: '<b class="card">Fresh</b>' }
    await runCanvasWrite(canvasId, { type: 'update-component', component: 'Card', input, actor: codex })
    expect(store.getComponents(canvasId)[0]).toMatchObject({ rev: card.rev + 1 })
    expect(main.html).toContain('>Fresh</b>')
    expect(actions.isFrameMidStream(main.id)).toBe(false)
  })

  it('closes a stream that cannot be settled, and takes the write all the same', async () => {
    const frame = await streamed('<doop-use component="Card"></doop-use>', 0)
    await updateComponent(canvasId, 'Card', { html: '<b class="card">Fresh</b>' }, user)
    vi.setSystemTime(Date.now() + 31_000)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    refuseNextWrite()
    await send('edit')(frame)
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('settling the stream of frame'), expect.any(Error))
    expect(frame.html).toContain('<h1>Edited</h1>')
    expect(actions.isFrameMidStream(frame.id)).toBe(false)
  })
})

describe('design tokens through the canvas write entry', () => {
  const ink = { name: '--color-ink', type: 'color', value: '#111111' }
  const names = () => store.getTokens(canvasId).map((token) => token.name)
  /** The store refuses the next token write, as storage or a work budget might. */
  const refuseNextTokens = () =>
    vi.spyOn(store, 'setTokens').mockImplementationOnce(() => {
      throw new Error('storage refused')
    })

  const largeTokenFrame = () =>
    actions.createFrame(
      canvasId,
      {
        name: 'Large',
        html: doc(`<p data-doop-theme="dark" style="color:var(--color-ink)">old</p>${'x'.repeat(40_000)}`),
      },
      user,
    )!

  it('prepares a large rename without exposing writes, rechecks edited frames and defers open streams', async () => {
    const frame = largeTokenFrame()
    const unchanged = largeTokenFrame()
    const streaming = largeTokenFrame()
    const run = vi.spyOn(Piscina.prototype, 'run')
    try {
      await runCanvasWrite(canvasId, { type: 'create-tokens', tokens: [ink], actor: user })
      expect(run).not.toHaveBeenCalled()
      const rename = runCanvasWrite(canvasId, {
        type: 'set-tokens',
        edits: [{ name: ink.name, newName: '--text' }],
        actor: user,
      })
      await Promise.resolve()
      expect(run).toHaveBeenCalledOnce()
      expect(names()).toEqual([ink.name])
      transaction(() => store.rerenderFrame(frame.id, frame.html.replace('old', 'live')))
      await streamChunk(streaming.id, '<html><body><p style="color:var(--color-ink)">partial', agent, {
        start: true,
      })
      await rename
      expect(frame.html).toContain('live')
      expect(frame.html).toContain('var(--text)')
      expect(unchanged.html).toContain('var(--text)')
      expect(streaming.html).toContain('var(--color-ink)')
      await streamChunk(streaming.id, '</p></body></html>', agent, { done: true })
      expect(streaming.html).toContain('var(--text)')
    } finally {
      run.mockRestore()
    }
  })

  it('replans a theme rename after a concurrent token change, and rollback leaves that change intact', async () => {
    const frame = largeTokenFrame()
    actions.createTokens(canvasId, [{ ...ink, themes: { dark: '#fff' } }], user)
    const request = openTransaction()
    const rename = request.run(() =>
      runCanvasWrite(canvasId, {
        type: 'set-token-themes',
        themes: ['night'],
        renames: [{ from: 'dark', to: 'night' }],
        actor: user,
      }),
    )
    actions.setTokens(canvasId, [{ name: ink.name, themes: { dark: '#eee' } }], user)
    await rename
    expect(frame.html).toContain('data-doop-theme="night"')
    expect(store.getTokens(canvasId)[0]?.themes).toEqual({ night: '#eee' })
    request.rollback()
    expect(frame.html).toContain('data-doop-theme="dark"')
    expect(store.getTokens(canvasId)[0]?.themes).toEqual({ dark: '#eee' })
  })

  it('charges the entire batch before committing any over-budget rename', async () => {
    const frame = largeTokenFrame()
    actions.createTokens(canvasId, [ink], user)
    sent = []
    const run = vi.spyOn(Piscina.prototype, 'run').mockResolvedValueOnce({
      ok: true,
      parsedBytes: 0,
      parseMs: 0,
      output: { restyleMs: Number.MAX_SAFE_INTEGER, frames: [[frame.html.replace('--color-ink', '--text')]] },
    })
    try {
      const pending = runOperation('rename', canvasId, () =>
        runCanvasWrite(canvasId, {
          type: 'set-tokens',
          edits: [{ name: ink.name, newName: '--text' }],
          actor: user,
        }),
      )
      await expect(pending).rejects.toMatchObject({ name: 'WorkBudgetError', reason: 'restyle' })
      expect(names()).toEqual([ink.name])
      expect(frame.html).toContain('var(--color-ink)')
      expect(sent).toEqual([])
    } finally {
      run.mockRestore()
    }
  })

  it('does not land a token or frame change when the worker fails', async () => {
    const frame = largeTokenFrame()
    actions.createTokens(canvasId, [ink], user)
    sent = []
    const run = vi.spyOn(Piscina.prototype, 'run').mockRejectedValueOnce(new Error('worker stopped'))
    try {
      await expect(
        runCanvasWrite(canvasId, {
          type: 'set-tokens',
          edits: [{ name: ink.name, newName: '--text' }],
          actor: user,
        }),
      ).rejects.toThrow('worker stopped')
      expect(names()).toEqual([ink.name])
      expect(frame.html).toContain('var(--color-ink)')
      expect(sent).toEqual([])
    } finally {
      run.mockRestore()
    }
  })

  it('stops restyling once an actor writes the canvas, before any token changes', async () => {
    const frame = largeTokenFrame()
    actions.createTokens(canvasId, [ink], user)
    const rename = runCanvasWrite(canvasId, {
      type: 'set-tokens',
      edits: [{ name: ink.name, newName: '--text' }],
      actor: user,
    })
    handToActor(canvasId)
    await expect(rename).rejects.toThrow('a token restyle')
    expect(names()).toEqual([ink.name])
    expect(frame.html).toContain('var(--color-ink)')
  })

  it('answers each token command with what its action answers', async () => {
    const created = await runCanvasWrite(canvasId, { type: 'create-tokens', tokens: [ink], actor: user })
    expect(created?.results).toMatchObject([{ name: '--color-ink', result: 'created' }])
    /* the tokens this write left, read with it: not whatever a later write leaves */
    expect(created?.tokens.map((token) => token.name)).toEqual(['--color-ink'])
    const renamed = await runCanvasWrite(canvasId, {
      type: 'set-tokens',
      edits: [{ name: '--color-ink', newName: '--color-text' }],
      actor: user,
    })
    expect(renamed?.results[0]).toMatchObject({ name: '--color-text' })
    expect(renamed?.tokens.map((token) => token.name)).toEqual(['--color-text'])
    expect(names()).toEqual(['--color-text'])
    expect(await runCanvasWrite(canvasId, { type: 'set-token-themes', themes: ['dark'], actor: user })).toMatchObject({
      themes: ['dark'],
      tokens: [{ name: '--color-text' }],
    })
    await store.open('no-such-canvas')
    expect(await runCanvasWrite('no-such-canvas', { type: 'create-tokens', tokens: [ink], actor: user })).toBe(
      undefined,
    )
    /* a bad list is refused by rejecting with TokenThemesError, as the action threw, with
       nothing written */
    const refused = runCanvasWrite(canvasId, { type: 'set-token-themes', themes: 'dark', actor: user })
    await expect(refused).rejects.toBeInstanceOf(actions.TokenThemesError)
    await expect(refused).rejects.toThrow('themes must be an array of names')
    expect(store.getTokenThemes(canvasId)).toEqual(['dark'])
  })

  it('a set-tokens rename revises the components naming the token, and an undone one leaves them', async () => {
    await runCanvasWrite(canvasId, { type: 'create-tokens', tokens: [ink], actor: user })
    const { component } = await createComponentFromHtml(
      canvasId,
      { name: 'Chip', html: '<span class="chip">Chip</span>', css: '.chip { color: var(--color-ink) }' },
      user,
    )
    const rename = () =>
      runCanvasWrite(canvasId, {
        type: 'set-tokens',
        edits: [{ name: '--color-ink', newName: '--color-text' }],
        actor: user,
      })
    const chip = () => store.getComponents(canvasId).find((def) => def.id === component.id)!
    /* undone with the request that made it: the definition is as it was */
    const request = openTransaction()
    await request.run(rename)
    request.rollback()
    expect(names()).toEqual(['--color-ink'])
    expect(chip().rev).toBe(component.rev)
    expect(chip().css).toContain('var(--color-ink)')
    sent = []
    await rename()
    expect(chip().rev).toBe(component.rev + 1)
    expect(chip().css).toContain('var(--color-text)')
    /* the room hears the revision, and the tokens */
    expect(types()).toEqual(expect.arrayContaining(['component', 'tokens']))
  })

  it('a rejected token command inside a request is undone, and tells nobody', async () => {
    const fails = refuseNextTokens()
    /* what the HTTP middleware and undoRequest do with a request (server/http/middleware/errors.ts) */
    const request = openTransaction()
    await expect(
      request.run(async () => {
        await runCanvasWrite(canvasId, { type: 'set-token-themes', themes: ['dark'], actor: user })
        await runCanvasWrite(canvasId, { type: 'create-tokens', tokens: [ink], actor: user })
      }),
    ).rejects.toThrow('storage refused')
    request.rollback()
    fails.mockRestore()
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(names()).toEqual([])
    expect(sent).toEqual([])
  })

  it('a rejected token command inside an MCP tool call is undone, and tells nobody', async () => {
    const fails = refuseNextTokens()
    await expect(
      withArgsCanvases(
        {},
        async () => {
          await runCanvasWrite(canvasId, { type: 'set-token-themes', themes: ['dark'], actor: agent })
          await runCanvasWrite(canvasId, { type: 'create-tokens', tokens: [ink], actor: agent })
        },
        'create_tokens',
      ),
    ).rejects.toThrow('storage refused')
    fails.mockRestore()
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(names()).toEqual([])
    expect(sent).toEqual([])
  })

  const resident = () => actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' })

  it('a rejected token command inside a resident tool call answers an error, is undone, and tells nobody', async () => {
    const fails = refuseNextTokens()
    /* a token with a value for a theme the canvas lacks: the theme is declared first, then the
       token write is refused, and the tool call's operation undoes the theme too */
    const result = await execTool(
      {
        type: 'tool_use',
        id: 't1',
        name: 'create_tokens',
        input: { tokens: [{ ...ink, themes: { dark: '#eeeeee' } }] },
      },
      canvasId,
      resident(),
      newRunState(),
    )
    expect(fails).toHaveBeenCalled()
    fails.mockRestore()
    expect(result.is_error).toBe(true)
    expect(String(result.content)).toContain('storage refused')
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(names()).toEqual([])
    expect(sent).toEqual([])
  })

  it('answers a refused theme list in the tool’s words, and fails the tool call on anything else', async () => {
    const refused = await execTool(
      { type: 'tool_use', id: 't1', name: 'set_token_themes', input: { themes: ['Dark Mode'] } },
      canvasId,
      resident(),
      newRunState(),
    )
    expect(refused).toMatchObject({
      is_error: true,
      content: 'invalid theme name “Dark Mode” — use a lowercase slug like "dark"',
    })
    /* storage failing is not a refusal of the list: the tool call fails, and is undone */
    const fails = vi.spyOn(store, 'setTokens').mockImplementationOnce(() => {
      throw new Error('storage refused')
    })
    const failed = await execTool(
      { type: 'tool_use', id: 't2', name: 'set_token_themes', input: { themes: ['dark'] } },
      canvasId,
      resident(),
      newRunState(),
    )
    fails.mockRestore()
    expect(failed.is_error).toBe(true)
    expect(String(failed.content)).toContain('storage refused')
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(sent).toEqual([])
  })
})

describe('component definitions through the canvas write entry', () => {
  const chip = { name: 'Chip', html: '<span class="chip">Chip</span>', css: '.chip { color: red }' }
  const componentNames = () => (store.getCanvas(canvasId)!.components ?? []).map((def) => def.name)
  /** The store refuses the `nth` component save from now on, as storage might. */
  const refuseComponentSave = (nth: number) => {
    let saves = 0
    const save = store.saveComponent.bind(store)
    return vi.spyOn(store, 'saveComponent').mockImplementation((...args) => {
      saves += 1
      if (saves === nth) throw new Error('storage refused')
      return save(...args)
    })
  }

  it('answers each command with what its action answers, and what the write left', async () => {
    const created = await runCanvasWrite(canvasId, {
      type: 'create-component',
      from: { kind: 'html', ...chip },
      actor: user,
      view: true,
    })
    expect(created.component).toMatchObject({ name: 'Chip' })
    expect(created.view?.entry).toMatchObject({ name: 'Chip' })
    expect(created.view?.frames.map((frame) => frame.id)).toEqual([created.component.mainFrameId])

    const batch = await runCanvasWrite(canvasId, {
      type: 'create-components',
      entries: [
        { name: 'Badge', html: '<b class="badge">New</b>' },
        { name: 'Card', html: '<div class="card"><doop-use component="Nowhere"></doop-use></div>' },
      ],
      actor: user,
    })
    expect(batch.map((entry) => entry.ok)).toEqual([true, false])
    expect(batch[1]).toMatchObject({ ok: false, name: 'Card', error: expect.stringContaining('Nowhere') })
    expect(componentNames()).toEqual(['Chip', 'Badge'])

    const updated = await runCanvasWrite(canvasId, {
      type: 'update-component',
      component: 'Chip',
      input: { find: '>Chip<', replace: '>Chip!<' },
      actor: user,
    })
    expect(updated.component.rev).toBe(created.component.rev + 1)
    /* not asked for: none built */
    expect(updated.view).toBeUndefined()

    const restored = await runCanvasWrite(canvasId, {
      type: 'restore-component-version',
      component: 'Chip',
      rev: created.component.rev,
      actor: user,
    })
    expect(restored.component.template).toContain('>Chip<')

    expect(await runCanvasWrite(canvasId, { type: 'delete-component', component: 'Badge', actor: user })).toMatchObject(
      { deleted: 'Badge' },
    )
    const back = await runCanvasWrite(canvasId, { type: 'restore-component', component: 'Badge', actor: user })
    expect(back.component).toMatchObject({ name: 'Badge' })

    /* a refusal rejects, as the action threw it */
    await expect(
      runCanvasWrite(canvasId, { type: 'update-component', component: 'Nobody', input: {}, actor: user }),
    ).rejects.toBeInstanceOf(ComponentError)
  })

  it('costs a request what calling the action did: no view is built unless asked', async () => {
    /* what a write parses, in an operation of its own, on a canvas of its own */
    const parsed = async (write: () => unknown) => {
      canvasId = store.createCanvas('cost', 'ada').id
      let bytes = 0
      await runOperation('cost', canvasId, async () => {
        await write()
        bytes = usage().parsedBytes
      })
      return bytes
    }
    const update = { find: '>Chip<', replace: '>Chip!<' }
    /* main's REST path: the actions, called directly */
    const direct = await parsed(async () => {
      await createComponentFromHtml(canvasId, chip, user)
      await updateComponent(canvasId, 'Chip', update, user)
    })
    const routed = await parsed(async () => {
      await runCanvasWrite(canvasId, { type: 'create-component', from: { kind: 'html', ...chip }, actor: user })
      await runCanvasWrite(canvasId, { type: 'update-component', component: 'Chip', input: update, actor: user })
    })
    expect(direct).toBeGreaterThan(0)
    expect(routed).toBe(direct)
  })

  it('a rejected component command inside a request is undone, earlier writes too, and tells nobody', async () => {
    const fails = refuseComponentSave(1)
    const request = openTransaction()
    await expect(
      request.run(async () => {
        await runCanvasWrite(canvasId, { type: 'set-token-themes', themes: ['dark'], actor: user })
        await runCanvasWrite(canvasId, { type: 'create-component', from: { kind: 'html', ...chip }, actor: user })
      }),
    ).rejects.toThrow('storage refused')
    request.rollback()
    fails.mockRestore()
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(componentNames()).toEqual([])
    expect(store.getCanvas(canvasId)!.frames).toEqual([])
    expect(sent).toEqual([])
  })

  it('a rejected component command inside an MCP tool call is undone, earlier writes too, and tells nobody', async () => {
    const fails = refuseComponentSave(1)
    await expect(
      withArgsCanvases(
        {},
        async () => {
          await runCanvasWrite(canvasId, { type: 'set-token-themes', themes: ['dark'], actor: agent })
          await runCanvasWrite(canvasId, { type: 'create-component', from: { kind: 'html', ...chip }, actor: agent })
        },
        'create_component',
      ),
    ).rejects.toThrow('storage refused')
    fails.mockRestore()
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(componentNames()).toEqual([])
    expect(sent).toEqual([])
  })

  it('a rejected component command inside a resident tool call answers an error, is undone, and tells nobody', async () => {
    /* the second entry's save fails: the first, already made, goes with the tool call */
    const first = refuseComponentSave(99)
    await runCanvasWrite(canvasId, { type: 'create-component', from: { kind: 'html', ...chip }, actor: agent })
    const savesPerComponent = first.mock.calls.length
    first.mockRestore()
    canvasId = store.createCanvas('writes', 'ada').id
    sent = []
    const fails = refuseComponentSave(savesPerComponent + 1)
    const result = await execTool(
      {
        type: 'tool_use',
        id: 't1',
        name: 'create_components',
        input: { components: [chip, { name: 'Badge', html: '<b class="badge">New</b>' }] },
      },
      canvasId,
      actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' }),
      newRunState(),
    )
    expect(fails.mock.calls.length).toBeGreaterThan(savesPerComponent)
    fails.mockRestore()
    expect(result.is_error).toBe(true)
    expect(String(result.content)).toContain('storage refused')
    expect(componentNames()).toEqual([])
    expect(store.getCanvas(canvasId)!.frames).toEqual([])
    expect(sent).toEqual([])
  })
})

describe('instances through the canvas write entry', () => {
  /** A component, and a frame to place it in, without anything said to the room. */
  async function setup() {
    const made = await runCanvasWrite(canvasId, {
      type: 'create-component',
      from: { kind: 'html', name: 'Chip', html: '<span class="chip">Chip</span>' },
      actor: user,
    })
    const page = actions.createFrame(canvasId, { name: 'Page', html: doc('<p>page</p>') }, user)!
    sent = []
    return { component: made.component, page }
  }

  it('places and changes instances, answering what the write left', async () => {
    const { page } = await setup()
    const placed = await runCanvasWrite(canvasId, {
      type: 'insert-instance',
      input: { frameId: page.id, component: 'Chip', props: {} },
      actor: user,
    })
    expect(placed.instanceId).not.toBe('')
    expect(placed.frame.html).toContain('data-doop-instance=')
    const changed = await runCanvasWrite(canvasId, {
      type: 'change-instances',
      frameId: page.id,
      changes: [{ instanceId: placed.instanceId, detach: true }],
      actor: user,
      view: true,
    })
    expect(changed.missing).toEqual([])
    expect(changed.instances).toEqual([])
    /* not asked for: not read */
    const again = await runCanvasWrite(canvasId, {
      type: 'change-instances',
      frameId: page.id,
      changes: [],
      actor: user,
    })
    expect(again.instances).toBeUndefined()
  })

  it('a rejected instance command inside a request is undone, earlier writes too, and tells nobody', async () => {
    const { page } = await setup()
    const html = store.getFrame(page.id)!.html
    const fails = refuseNextWrite()
    const request = openTransaction()
    await expect(
      request.run(async () => {
        await runCanvasWrite(canvasId, { type: 'set-token-themes', themes: ['dark'], actor: user })
        await runCanvasWrite(canvasId, {
          type: 'insert-instance',
          input: { frameId: page.id, component: 'Chip' },
          actor: user,
        })
      }),
    ).rejects.toThrow('storage refused')
    request.rollback()
    fails.mockRestore()
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(store.getFrame(page.id)!.html).toBe(html)
    expect(sent).toEqual([])
  })

  it('a rejected instance command inside an MCP tool call is undone, earlier writes too, and tells nobody', async () => {
    const { page } = await setup()
    const html = store.getFrame(page.id)!.html
    const fails = refuseNextWrite()
    await expect(
      withArgsCanvases(
        {},
        async () => {
          await runCanvasWrite(canvasId, { type: 'set-token-themes', themes: ['dark'], actor: agent })
          await runCanvasWrite(canvasId, {
            type: 'insert-instance',
            input: { frameId: page.id, component: 'Chip' },
            actor: agent,
          })
        },
        'insert_instance',
      ),
    ).rejects.toThrow('storage refused')
    fails.mockRestore()
    expect(store.getTokenThemes(canvasId)).toEqual([])
    expect(store.getFrame(page.id)!.html).toBe(html)
    expect(sent).toEqual([])
  })

  it('a rejected instance command inside a resident tool call answers an error, is undone, and tells nobody', async () => {
    const { page } = await setup()
    /* one instance placed and kept, then one change of two refused: the call undoes it all */
    const placed = await runCanvasWrite(canvasId, {
      type: 'insert-instance',
      input: { frameId: page.id, component: 'Chip' },
      actor: user,
    })
    const html = store.getFrame(page.id)!.html
    sent = []
    const fails = refuseNextWrite()
    const result = await execTool(
      {
        type: 'tool_use',
        id: 't1',
        name: 'update_instances',
        input: { frame_id: page.id, instances: [{ instance_id: placed.instanceId, detach: true }] },
      },
      canvasId,
      actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' }),
      newRunState(),
    )
    fails.mockRestore()
    expect(result.is_error).toBe(true)
    expect(String(result.content)).toContain('storage refused')
    expect(store.getFrame(page.id)!.html).toBe(html)
    expect(sent).toEqual([])
  })
})

describe('the background queue through the canvas write entry', () => {
  /* a turn's refusal is a spy on the store: a test that fails or times out before it restores
     its spies must not refuse the next test's writes too */
  afterEach(() => vi.restoreAllMocks())
  /** A component and `count` pages each holding one instance of it, the queue drained. */
  async function chips(count: number) {
    await runCanvasWrite(canvasId, {
      type: 'create-component',
      from: { kind: 'html', name: 'Chip', html: '<span class="chip">Chip</span>' },
      actor: user,
    })
    const pages = Array.from({ length: count }, (_, n) =>
      actions.createFrame(canvasId, { name: `Page ${n}`, html: doc(`<p>page ${n}</p>`) }, user)!,
    )
    for (const page of pages)
      await runCanvasWrite(canvasId, {
        type: 'insert-instance',
        input: { frameId: page.id, component: 'Chip' },
        actor: user,
      })
    await propagation.whenIdle()
    sent = []
    return pages
  }
  /** The first frame write the queue makes throws `error`, before anything is written. */
  function refuseFirstQueuedWrite(error: Error) {
    let thrown = false
    const fail = () => {
      if (thrown) return
      thrown = true
      throw error
    }
    const keep = store.keepFrame.bind(store)
    const rerender = store.rerenderFrame.bind(store)
    const spies = [
      vi.spyOn(store, 'keepFrame').mockImplementation((...args: Parameters<typeof store.keepFrame>) => {
        fail()
        return keep(...args)
      }),
      vi.spyOn(store, 'rerenderFrame').mockImplementation((...args: Parameters<typeof store.rerenderFrame>) => {
        fail()
        return rerender(...args)
      }),
    ]
    return () => spies.forEach((spy) => spy.mockRestore())
  }
  const updatedFrames = () => sent.flatMap((message) => (message.type === 'frame:updated' ? [message.frame.id] : []))
  const holdsChip = (frameId: string, chip: string) => store.getFrame(frameId)!.html.includes(chip)

  for (const [kind, error] of [
    ['a spent work budget', new WorkBudgetError('queue propagate', 'canvas', 'bytes')],
    ['a refused write', new Error('storage refused')],
  ] as const) {
    it(`renders every frame again but the one whose turn hits ${kind}, which is undone and tells nobody`, async () => {
      const pages = await chips(3)
      await runCanvasWrite(canvasId, {
        type: 'update-component',
        component: 'Chip',
        input: { find: 'class="chip"', replace: 'class="chip big"' },
        actor: user,
      })
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
      const restore = refuseFirstQueuedWrite(error)
      await propagation.whenIdle()
      restore()
      const fresh = pages.filter((page) => holdsChip(page.id, 'chip big'))
      const stale = pages.filter((page) => !holdsChip(page.id, 'chip big'))
      expect(fresh).toHaveLength(2)
      expect(stale).toHaveLength(1)
      /* the room hears of the frames brought up, and nothing of the one undone */
      expect(updatedFrames()).not.toContain(stale[0]!.id)
      for (const page of fresh) expect(updatedFrames()).toContain(page.id)
      /* said and skipped, as the queue always did, and never rejected */
      expect(logged.mock.calls.some(([line]) => String(line).includes(`frame ${stale[0]!.id}`))).toBe(true)
      logged.mockRestore()
    })
  }

  it('detaches every frame but the one whose write is refused, which keeps its instance', async () => {
    const pages = await chips(3)
    const detach = await runCanvasWrite(canvasId, {
      type: 'detach-instances',
      component: 'Chip',
      actor: user,
      frames: true,
    })
    /* what was queued, and the frames it will rewrite, read in the write's own step */
    expect(detach).toMatchObject({ queued: true, instances: 3, frames: 3 })
    const ids = pages.map((page) => page.id).sort()
    expect([...detach.frameIds].sort()).toEqual(ids)
    expect(detach.touched!.map((frame) => frame.id).sort()).toEqual(ids)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const restore = refuseFirstQueuedWrite(new Error('storage refused'))
    await propagation.whenIdle()
    restore()
    logged.mockRestore()
    const kept = pages.filter((page) => holdsChip(page.id, 'data-doop-instance='))
    expect(kept).toHaveLength(1)
    expect(updatedFrames()).not.toContain(kept[0]!.id)
    expect(updatedFrames()).toHaveLength(2)
    const line = activityOf(canvasId).find((item) => item.message.startsWith('detached'))
    expect(line?.message).toContain('detached 2 instances')
  })

  it('reads the frames a detach rewrites only when asked', async () => {
    await chips(2)
    const detach = await runCanvasWrite(canvasId, { type: 'detach-instances', component: 'Chip', actor: user })
    expect(detach.frameIds).toHaveLength(2)
    expect(detach.touched).toBeUndefined()
    await propagation.whenIdle()
  })

  it("lets other canvases go on while one canvas's turn goes unanswered, and says that turn failed", async () => {
    const hungCanvas = canvasId
    const hungPages = await chips(2)
    canvasId = store.createCanvas('other', 'ada').id
    const pages = await chips(2)
    const timeout = propagation.setTurnTimeout(200)
    const routed: FrameRunner | undefined = propagation.routeFrameTask('propagate', (...turn) =>
      turn[0] === hungCanvas ? new Promise(() => {}) : routed!(...turn),
    )
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const id of [hungCanvas, canvasId])
        await runCanvasWrite(id, {
          type: 'update-component',
          component: 'Chip',
          input: { find: 'class="chip"', replace: 'class="chip big"' },
          actor: user,
        })
      await propagation.whenCanvasIdle(canvasId)
      for (const page of pages) expect(holdsChip(page.id, 'chip big')).toBe(true)
      for (const page of hungPages) expect(holdsChip(page.id, 'chip big')).toBe(false)
      /* each of the hung canvas's turns is said as failed when it times out, and the canvas goes on */
      await propagation.whenIdle()
      const timedOut = logged.mock.calls.filter(([, , error]) => String(error).includes('no answer within 0.2 s'))
      expect(timedOut).toHaveLength(2)
    } finally {
      propagation.routeFrameTask('propagate', routed!)
      propagation.setTurnTimeout(timeout)
      logged.mockRestore()
    }
  })

  it('tries a frame again until Postgres takes the change, through an outage of minutes', async () => {
    const [page] = await chips(1)
    let refusals = 8
    const routed: FrameRunner | undefined = propagation.routeFrameTask('propagate', async (...turn) => {
      const outcome = await routed!(...turn)
      if (refusals-- > 0) throw new NotSaved(new Error('the database is shutting down'))
      return outcome
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await runCanvasWrite(canvasId, {
        type: 'update-component',
        component: 'Chip',
        input: { find: 'class="chip"', replace: 'class="chip big"' },
        actor: user,
      })
      const over = propagation.whenIdle()
      for (let minutes = 0; minutes < 5; minutes++) await vi.advanceTimersByTimeAsync(60_000)
      await over
    } finally {
      vi.useRealTimers()
      propagation.routeFrameTask('propagate', routed!)
    }
    expect(refusals).toBe(-1)
    expect(holdsChip(page!.id, 'chip big')).toBe(true)
  })

  it('keeps nothing of a turn whose canvas was deleted while it was in flight', async () => {
    await chips(2)
    const doomed = canvasId
    let turns = 0
    const routed: FrameRunner | undefined = propagation.routeFrameTask('propagate', async (...turn) => {
      const outcome = await routed!(...turn)
      /* the last frame's turn: the one whose answer would close the job and report it */
      turns += 1
      if (turns === 2) transaction(() => store.deleteCanvas(doomed))
      return outcome
    })
    let reported: Awaited<ReturnType<typeof propagation.whenCanvasIdle>> | undefined
    try {
      await runCanvasWrite(doomed, {
        type: 'update-component',
        component: 'Chip',
        input: { find: 'class="chip"', replace: 'class="chip big"' },
        actor: user,
      })
      sent = []
      reported = await propagation.whenCanvasIdle(doomed)
      await propagation.whenIdle()
    } finally {
      propagation.routeFrameTask('propagate', routed!)
    }
    expect(turns).toBe(2)
    expect(reported.propagate).toBeUndefined()
    expect(store.getCanvas(doomed)).toBeUndefined()
    expect(propagation.pendingFrames(doomed)).toBe(0)
    /* no "updated … in N frames" line, and nothing else said, for a canvas that is gone */
    expect(sent.filter((message) => message.type === 'activity')).toEqual([])
  })

  it('queues nothing for a detach whose request is undone', async () => {
    const pages = await chips(2)
    const request = openTransaction()
    await expect(
      request.run(async () => {
        await runCanvasWrite(canvasId, { type: 'detach-instances', component: 'Chip', actor: user })
        throw new Error('a later step failed')
      }),
    ).rejects.toThrow('a later step failed')
    request.rollback()
    await propagation.whenIdle()
    expect(propagation.pendingFrames(canvasId)).toBe(0)
    for (const page of pages) expect(holdsChip(page.id, 'data-doop-instance=')).toBe(true)
    expect(sent).toEqual([])
  })
})
