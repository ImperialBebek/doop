import { Piscina } from 'piscina'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest'
import { storedComments } from './support/persistStandIn.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Canvas, ElementComment, Frame } from '../shared/types.ts'

/**
 * Comments anchored by a positional CSS path before element ids: the one-off
 * backfill stamps their elements after boot. Persistence is mocked so the
 * order of writes (frame first, then the comments naming its ids) and the
 * handling of bad rows can be asserted.
 */

const writes: string[] = []
const mocks = vi.hoisted(() => ({
  frameFails: false,
  /* runs while a frame write is out, for whatever a person does meanwhile */
  duringFrameWrite: undefined as (() => Promise<unknown>) | undefined,
}))
vi.mock('../server/db/persist.ts', async () => {
  const { persistStandIn } = await import('./support/persistStandIn.ts')
  const { insertComment, changeComments, moveThread } = persistStandIn()
  const noted = async (changing: Promise<ElementComment[]>) => {
    const changed = await changing
    writes.push(...changed.map(({ id }) => `comment:${id}`))
    return changed
  }
  return persistStandIn({
    insertComment: (...args) => noted(insertComment(...args)),
    changeComments: (...args) => noted(changeComments(...args)),
    moveThread: (...args) => noted(moveThread(...args)),
    deleteFrame: (id) => void writes.push(`delete:${id}`),
    saveFrameNow: async (f) => {
      await mocks.duringFrameWrite?.()
      if (mocks.frameFails) throw new Error('db down')
      writes.push(`frame:${f.id}`)
    },
  })
})
vi.mock('../server/canvas/distill.ts', () => ({ onDecision: () => {} }))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { setActorCanvas } = await import('../server/canvas/actor/actorCanvasRegistry.ts')
const { store } = await import('../server/canvas/store.ts')

const frame = (id: string, html: string): Frame => ({
  id,
  canvasId: 'c1',
  pageId: 'p1',
  name: id,
  html,
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
})
const comment = (id: string, frameId: string, extra: Partial<ElementComment> = {}): ElementComment => ({
  id,
  canvasId: 'c1',
  frameId,
  snippet: '<p>',
  from: 'alice',
  text: id,
  at: 1,
  ...extra,
})

const legacy = (id: string, selector: string) => ({
  id,
  frameId: storedComments.find((c) => c.id === id)!.frameId!,
  selector,
})

let canvas: Canvas
const broadcast = vi.fn()

beforeEach(async () => {
  writes.length = 0
  mocks.frameFails = false
  mocks.duringFrameWrite = undefined
  broadcast.mockClear()
  canvas = {
    id: 'c1',
    name: 'Old',
    ownerId: 'alice',
    createdAt: 0,
    updatedAt: 0,
    pages: [{ id: 'p1', name: 'Home' }],
    frames: [frame('f1', '<h1>Hi</h1><p>One</p><p>Two</p>'), frame('f2', '<section><p>Deep</p></section>')],
  }
  store.init([canvas])
  actions.wire(broadcast, () => {})
  storedComments.splice(
    0,
    Infinity,
    comment('k1', 'f1'),
    comment('k2', 'f1'),
    comment('k3', 'f1'),
    comment('k4', 'f2'),
    comment('k5', 'f2', { parentId: 'k4' }),
    comment('gone', 'f9'),
  )
})

describe('backfillElementIds', () => {
  it('stamps each frame once, writes it before the comments naming its ids, and broadcasts both', async () => {
    const counts = await actions.backfillElementIds([
      legacy('k1', 'body > p:nth-of-type(1)'),
      legacy('k2', 'body > p:nth-of-type(2)'),
      legacy('k3', 'body > p:nth-of-type(1)'),
      legacy('k4', 'body > section > p'),
      legacy('k5', 'body > section > p'),
      legacy('gone', 'body > p'),
    ])
    expect(counts).toEqual({ stamped: 5, lost: 0, failed: 0 })
    expect(writes).toEqual([
      'frame:f1',
      'comment:k1',
      'comment:k2',
      'comment:k3',
      'frame:f2',
      'comment:k4',
      'comment:k5',
    ])
    const [k1, k2, k3, k4, k5] = await Promise.all(
      ['k1', 'k2', 'k3', 'k4', 'k5'].map(async (id) => (await persist.readComment(id))!),
    )
    /* two comments on one element share its id; the reply inherits the root's */
    expect(k1!.elementId).toMatch(/^[a-z0-9]{6}$/)
    expect(k3!.elementId).toBe(k1!.elementId)
    expect(k2!.elementId).not.toBe(k1!.elementId)
    expect(k5!.elementId).toBe(k4!.elementId)
    expect(store.getFrame('f1')!.html).toBe(
      `<h1>Hi</h1><p data-doop-id="${k1!.elementId}">One</p><p data-doop-id="${k2!.elementId}">Two</p>`,
    )
    /* sign-off would have stood: an annotation, not a design change */
    expect(broadcast).toHaveBeenCalledWith('c1', expect.objectContaining({ type: 'frame:updated' }))
    expect(broadcast).toHaveBeenCalledWith('c1', expect.objectContaining({ type: 'comment', comment: k1 }))
  })

  it('leaves a lost anchor where the path no longer resolves, and isolates a row that throws', async () => {
    const counts = await actions.backfillElementIds([
      legacy('k1', 'body > p:nth-of-type(7)'),
      legacy('k2', '#\\ffffff > p'),
      legacy('k3', 'body > p:nth-of-type(2)'),
    ])
    expect(counts).toEqual({ stamped: 1, lost: 2, failed: 0 })
    expect((await persist.readComment('k1'))!.elementId).toBeUndefined()
    expect((await persist.readComment('k2'))!.elementId).toBeUndefined()
    expect((await persist.readComment('k3'))!.elementId).toMatch(/^[a-z0-9]{6}$/)
    expect(writes).toEqual(['frame:f1', 'comment:k3', 'comment:k1', 'comment:k2'])
  })

  it('writes no comment when the frame write fails, so the selectors stay for the next boot', async () => {
    mocks.frameFails = true
    const counts = await actions.backfillElementIds([legacy('k1', 'body > p:nth-of-type(1)')])
    expect(counts).toEqual({ stamped: 0, lost: 0, failed: 1 })
    expect(writes).toEqual([])
    expect(broadcast).not.toHaveBeenCalledWith('c1', expect.objectContaining({ type: 'comment' }))
  })

  it('leaves a thread moved while the frame write was out where it was moved to', async () => {
    mocks.duringFrameWrite = async () => {
      mocks.duringFrameWrite = undefined
      await actions.moveComment('k1', { pageId: 'p1', x: 40, y: 50 }, 'bob')
      writes.push('moved')
    }
    const counts = await actions.backfillElementIds([
      legacy('k1', 'body > p:nth-of-type(1)'),
      legacy('k2', 'body > p:nth-of-type(2)'),
    ])
    expect(counts).toEqual({ stamped: 1, lost: 0, failed: 0 })
    expect(writes).toEqual(['comment:k1', 'moved', 'frame:f1', 'comment:k2'])
    const k1 = (await persist.readComment('k1'))!
    expect(k1).toMatchObject({ pageId: 'p1', x: 40, y: 50 })
    expect(k1.frameId).toBeUndefined()
    expect(k1.elementId).toBeUndefined()
    expect(broadcast).not.toHaveBeenCalledWith('c1', {
      type: 'comment',
      comment: expect.objectContaining({ id: 'k1', frameId: 'f1' }),
    })
  })

  it('survives frame HTML nested deeper than the call stack', async () => {
    const deep = '<div>'.repeat(20_000) + '<p>bottom</p>' + '</div>'.repeat(20_000)
    store.init([{ ...canvas, frames: [frame('f1', deep)] }])
    const counts = await actions.backfillElementIds([legacy('k1', '#nothing > p')])
    expect(counts).toEqual({ stamped: 0, lost: 1, failed: 0 })
    /* parsing 20,000 levels takes ~1s here and several on a busy CI runner */
  }, 30_000)
})

describe('stamping an element for a new comment', () => {
  it('writes the stamped frame before the comment that names its id', async () => {
    const c = (await actions.addElementComment('f1', { selector: 'body > p:nth-of-type(1)', text: 'Bigger' }, 'bob'))!
    expect(c.elementId).toMatch(/^[a-z0-9]{6}$/)
    expect(writes).toEqual(['frame:f1', `comment:${c.id}`])
    expect(store.getFrame('f1')!.html).toContain(`data-doop-id="${c.elementId}"`)
  })

  it('pins the comment to the frame at its point when the stamped frame cannot be written', async () => {
    mocks.frameFails = true
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const c = (await actions.addElementComment(
      'f1',
      { selector: 'body > p:nth-of-type(1)', text: 'Bigger', x: 12, y: 34 },
      'bob',
    ))!
    expect(c).toMatchObject({ frameId: 'f1', x: 12, y: 34 })
    expect(c.elementId).toBeUndefined()
    expect(writes).toEqual([`comment:${c.id}`])
    expect(broadcast).not.toHaveBeenCalledWith('c1', expect.objectContaining({ type: 'frame:updated' }))
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('hands a second request for the same element the id only once the first write has landed', async () => {
    let release: (() => void) | undefined
    mocks.duringFrameWrite = () => new Promise<void>((resolve) => (release = resolve))
    const first = actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob')
    await vi.waitUntil(() => release, { timeout: 10_000 })
    const run = vi.spyOn(Piscina.prototype, 'run')
    onTestFinished(() => run.mockRestore())
    const second = actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob')
    let answered = false
    void second.then(() => (answered = true))
    /* the worker has found the id in the frame, and the first write is still out */
    await vi.waitUntil(() => run.mock.results.length)
    await run.mock.results[0]!.value
    await new Promise((resolve) => setImmediate(resolve))
    expect(answered).toBe(false)
    release!()
    const [a, b] = await Promise.all([first, second])
    expect(b?.id).toBe(a?.id)
    expect(writes).toEqual(['frame:f1'])
  })

  it('writes a stamp left unsaved by a failed write before handing its id out again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.frameFails = true
    expect(await actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob')).toBeUndefined()
    const id = /data-doop-id="(\w+)"/.exec(store.getFrame('f1')!.html)![1]!
    /* still failing: neither path names the id */
    expect(await actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob')).toBeUndefined()
    const c = (await actions.addElementComment('f1', { elementId: id, text: 'Bigger', x: 1, y: 2 }, 'bob'))!
    expect(c.elementId).toBeUndefined()
    mocks.frameFails = false
    expect((await actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob'))?.id).toBe(id)
    expect(writes).toEqual([`comment:${c.id}`, 'frame:f1'])
    error.mockRestore()
  })

  it('neither shows nor writes back a frame deleted while its stamp was being written', async () => {
    mocks.duringFrameWrite = async () => {
      mocks.duringFrameWrite = undefined
      actions.deleteFrame('f1', { name: 'carol', kind: 'user', color: '#000' })
    }
    const c = await actions.addElementComment('f1', { selector: 'body > p:nth-of-type(1)', text: 'Bigger' }, 'bob')
    expect(c).toBeUndefined()
    const sent = broadcast.mock.calls.map(([, msg]) => (msg as { type: string }).type)
    expect(sent).toContain('frame:deleted')
    expect(sent).not.toContain('frame:updated')
    expect(sent).not.toContain('comment')
    /* the stamp's write landed after the delete: the row goes again */
    expect(writes).toEqual(['delete:f1', 'frame:f1', 'delete:f1'])
  })
})

describe('an element of a frame, which a worker reads', () => {
  const FILLER = 'plain text'
  const user = { name: 'carol', kind: 'user', color: '#000' } as const
  let run: MockInstance<typeof Piscina.prototype.run>

  beforeEach(() => {
    actions.updateFrame('f1', { html: `<h1>Hi</h1><p>One</p><p>Two</p>${FILLER}` }, user)
    writes.length = 0
    broadcast.mockClear()
    run = vi.spyOn(Piscina.prototype, 'run')
  })
  afterEach(() => vi.restoreAllMocks())

  const jobsRun = () => run.mock.calls.map(([task]) => (task as { job: string }).job)
  const html = () => store.getFrame('f1')!.html

  /** Something else happens once the worker has answered the next job. */
  function meanwhile(happens: () => void) {
    run.mockRestore()
    const real = Piscina.prototype.run
    let once = false
    run = vi.spyOn(Piscina.prototype, 'run').mockImplementation(async function (this: Piscina, ...args) {
      const reply = await real.apply(this, args)
      if (!once) happens()
      once = true
      return reply
    })
  }

  it('is stamped once for a comment, which is written after its frame', async () => {
    const input = { selector: 'body > p:nth-of-type(1)', snippet: '<p>One</p>', text: 'Bigger' }
    const c = (await actions.addElementComment('f1', input, 'bob'))!
    expect(html()).toContain(`<p data-doop-id="${c.elementId}">One</p>`)
    expect(writes).toEqual(['frame:f1', `comment:${c.id}`])
    /* it has its id now: the next comment only asks whether it is there */
    const again = await actions.addElementComment('f1', { elementId: c.elementId, text: 'And bolder' }, 'bob')
    expect(again!.elementId).toBe(c.elementId)
    expect(jobsRun()).toEqual(['stampElement', 'holdsElement'])
  })

  it('is looked for again in a frame that changed meanwhile, and one that is gone leaves its comment on the frame', async () => {
    const { id } = (await actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob'))!
    const post = () => actions.addElementComment('f1', { elementId: id, text: 'Bigger', x: 5, y: 6 }, 'bob')
    meanwhile(() => actions.updateFrame('f1', { html: html().replace('Two', 'Dos') }, user))
    expect(await post()).toMatchObject({ elementId: id })
    meanwhile(() => actions.updateFrame('f1', { html: `<h1>None left</h1>${FILLER}` }, user))
    const c = await post()
    expect(c).toMatchObject({ frameId: 'f1', x: 5, y: 6 })
    expect(c!.elementId).toBeUndefined()
  })

  it('is looked for on a canvas an actor writes too', async () => {
    const { id } = (await actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob'))!
    setActorCanvas('c1', true)
    onTestFinished(() => setActorCanvas('c1', false))
    const c = await actions.addElementComment('f1', { elementId: id, text: 'Bigger' }, 'bob')
    expect(c!.elementId).toBe(id)
    expect(jobsRun().at(-1)).toBe('holdsElement')
  })

  it('is stamped in the frame as someone left it meanwhile, or not at all where it is gone', async () => {
    meanwhile(() => actions.updateFrame('f1', { html: `<p>Uno</p>${FILLER}<p>Dos</p>` }, user))
    const stamped = (await actions.ensureElementId('f1', 'body > p:nth-of-type(2)', 'bob'))!
    expect(jobsRun()).toEqual(['stampElement', 'stampElement'])
    expect(html()).toBe(`<p>Uno</p>${FILLER}<p data-doop-id="${stamped.id}">Dos</p>`)
    meanwhile(() => actions.updateFrame('f1', { html: `<h1>None left</h1>${FILLER}` }, user))
    const seen = html()
    expect(await actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob')).toBeUndefined()
    expect(html()).not.toBe(seen)
    meanwhile(() => actions.deleteFrame('f1', user))
    expect(await actions.ensureElementId('f1', 'body > h1', 'bob')).toBeUndefined()
  })

  it('is stamped once however much else changes on the canvas meanwhile', async () => {
    meanwhile(() => {
      canvas.tokens = [{ name: '--ink', type: 'color', value: '#111111', order: 0, updatedAt: 1, updatedBy: 'carol' }]
      canvas.components = [blankComponent(() => 'cbadge0000', { name: 'Badge', by: 'carol', now: 1 })]
    })
    const { id } = (await actions.ensureElementId('f1', 'body > h1', 'bob'))!
    expect(html()).toContain(`<h1 data-doop-id="${id}">`)
    expect(jobsRun()).toEqual(['stampElement'])
  })

  it('has one id for two people who point at it at once', async () => {
    const [a, b] = await Promise.all([
      actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'bob'),
      actions.ensureElementId('f1', 'body > p:nth-of-type(1)', 'dora'),
    ])
    expect(a!.id).toBe(b!.id)
    expect(html().match(/data-doop-id/g)).toHaveLength(1)
  })

  it('is stamped by the backfill, a few to a write where the frame is very large', async () => {
    actions.updateFrame('f1', { html: `<h1>Hi</h1><p>One</p><p>Two</p>${'plain text '.repeat(105_000)}` }, user)
    const counts = await actions.backfillElementIds([
      legacy('k1', 'body > p:nth-of-type(1)'),
      legacy('k2', 'body > p:nth-of-type(2)'),
      legacy('k3', 'body > p:nth-of-type(9)'),
    ])
    expect(counts).toEqual({ stamped: 2, lost: 1, failed: 0 })
    expect(jobsRun()).toEqual(['stampElements', 'stampElements'])
    expect(html().slice(0, 200)).toMatch(/<p data-doop-id="\w{6}">One<\/p><p data-doop-id="\w{6}">Two<\/p>/)
  })
})
