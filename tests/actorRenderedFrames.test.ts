import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { actors } from '../server/canvas/actor/actorClient.ts'
import type { ComponentDef } from '../shared/components.ts'
import { RENDERED_ANSWER_CHARS, type WakeReport } from '../shared/frameWake.ts'
import type { Actor } from '../shared/types.ts'
import type { ActorComponent, ActorFrame, ActorRevision, ActorSeed } from '../actors/actor'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml, updateComponent } = await import('../server/canvas/frames/frameComponents.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { placeheldHtml, restingHtml, wakingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { canvasPages } = await import('../shared/pages.ts')

/* A canvas actor renders the frames it holds (`CanvasActor.renderedFrames`) with the engine
   the server reads them with. Here the server's write pipeline makes a canvas in this
   process, what it would store goes into an actor on the local runtime
   (`bun run test:actors`; skipped without one), and what the actor answers is held against
   the server's own rendering of the same stored HTML and definitions. */

const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

const BADGE =
  '<span class="badge"><i class="badge-dot"></i><b class="badge-label" data-doop-prop="label">New</b></span>'
const CARD =
  '<article class="card"><h3 class="card-title" data-doop-prop="title">Title</h3><div class="card-body" data-doop-slot="body"><p>Body</p></div><footer><doop-use component="Badge" label="Open"></doop-use></footer></article>'
const NESTED =
  '<main><doop-use component="Card" title="One"><p>Slot copy</p><doop-use component="Badge" label="In the slot"></doop-use></doop-use><doop-use component="Badge" label="Alone"></doop-use><p>Plain markup</p></main>'
const UNKNOWN =
  '<main><doop-use component="cgone00000" id="abc123" label="Nobody home"></doop-use><p>Kept beside it</p></main>'
const STUCK =
  '<main><span class="badge" data-doop-instance="cbroken000" data-doop-rev="0" data-doop-id="ghi789"><b>Old</b></span></main>'
const BROKEN = '<main><doop-use component="cbroken000" id="def456" label="Trips the engine"></doop-use></main>'
const cards = (count: number, frame: number) =>
  `<main>${Array.from({ length: count }, (_, at) => `<doop-use component="Card" title="Card ${frame}.${at}"><p>Item ${at}</p></doop-use>`).join('')}</main>`

describe.skipIf(!ACTORS)('frames rendered inside the canvas actor', { timeout: 120_000 }, () => {
  const canvasId = `rendered-${Date.now()}`
  let actor = actors.CanvasActor.get(canvasId)
  /* what every actor here is seeded with: the canvas's mains at rest and the frames read below */
  let base: ActorFrame[]
  let before: ComponentDef[]
  let nested: { id: string; rendered: string; resting: string }
  let behind: { id: string; writtenOut: string }
  let large: { id: string; rendered: string; resting: string }[]
  let at = 0

  const stored = (id: string, html: string): ActorFrame => ({
    id,
    canvasId,
    name: id,
    x: at++ * 100,
    y: 0,
    width: 1440,
    height: 900,
    html,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  })
  const component = ({ history: _history, ...def }: ComponentDef): ActorComponent => ({
    id: def.id,
    rev: def.rev,
    updatedAt: def.updatedAt,
    def,
  })
  const revisions = (def: ComponentDef): ActorRevision[] =>
    def.history.map((snapshot) => ({ componentId: def.id, rev: snapshot.rev, snapshot: { ...snapshot } }))
  /** A fresh actor seeded with the base frames and definitions, and what a test adds beside them:
   *  an actor is written only by commands now, so a state no command makes is seeded. */
  /** A fresh actor seeded with the base frames (the large ones only when asked) and definitions,
   *  and what a test adds beside them: an actor is written only by commands now, so a state no
   *  command makes is seeded. In parts, a large frame each, as a copy is seeded. */
  const seeded = async (frames: ActorFrame[] = [], extra: ComponentDef[] = [], { large = true } = {}) => {
    const fresh = actors.CanvasActor.get(`${canvasId}-${randomUUID()}`)
    const defs = [...before, ...extra]
    const all = [...base.filter((frame) => large || !isLarge(frame)), ...frames]
    const parts: ActorSeed[] = [
      {
        frames: all.filter((frame) => !isLarge(frame)),
        components: defs.map(component),
        revisions: defs.flatMap(revisions),
        tokens: [],
        settings: {},
      },
      ...all
        .filter(isLarge)
        .map((frame) => ({ frames: [frame], components: [], revisions: [], tokens: [], settings: {} })),
    ]
    for (const [at, part] of parts.entries()) {
      const result = await fresh.seed(part, { seedId: 'seed', done: at === parts.length - 1 })
      if (result.refused) throw new Error('a fresh actor held something')
    }
    return fresh
  }
  const defs = () => store.getComponents(canvas.id)
  const html = (frameId: string) => store.getFrame(frameId)!.html
  let canvas: ReturnType<typeof store.createCanvas>

  const isLarge = (frame: ActorFrame) => frame.html.length > 100_000

  beforeAll(async () => {
    canvas = store.createCanvas('rendered in the actor', 'ada')
    await createComponentFromHtml(canvas.id, { name: 'Badge', html: BADGE, css: '.badge { padding: 4px }' }, human)
    await createComponentFromHtml(canvas.id, { name: 'Card', html: CARD, css: '.card { border: 1px solid }' }, human)
    const frame = (name: string, markup: string) => actions.createFrame(canvas.id, { name, html: markup }, human)!
    const first = frame('Nested', NESTED)
    const second = frame('Behind', NESTED)
    /* each renders to well over a third of an answer, from a few hundred KB at rest */
    const big = [0, 1, 2, 3].map((n) => frame(`Large ${n}`, cards(2400, n)))
    await propagation.whenIdle()
    before = structuredClone(defs())
    nested = { id: first.id, rendered: html(first.id), resting: restingHtml(html(first.id), before) }
    behind = { id: second.id, writtenOut: html(second.id) }
    large = big.map(({ id }) => ({ id, rendered: html(id), resting: restingHtml(html(id), before) }))
    const read = new Set([first.id, second.id, ...big.map(({ id }) => id)])
    base = [
      ...store
        .getCanvas(canvas.id)!
        .frames.filter((frame) => !read.has(frame.id))
        .map((frame) => stored(frame.id, restingHtml(html(frame.id), before))),
      stored(nested.id, nested.resting),
      stored(behind.id, behind.writtenOut),
      stored('unknown', UNKNOWN),
      ...large.map((frame) => stored(frame.id, frame.resting)),
    ]
    actor = await seeded()
  }, 120_000)

  it('writes nested references out as the server does', async () => {
    expect(nested.resting).toContain('<doop-use')
    expect(nested.resting).not.toContain('data-doop-instance')
    const answer = await actor.renderedFrames([nested.id, 'no-such-frame'])
    expect(answer).toMatchObject({ remaining: [], failed: [], lost: [], components: before.length })
    expect(answer.frames.map((frame) => frame.id)).toEqual([nested.id])
    expect(answer.frames[0]!.html).toBe(wakingHtml(nested.resting, before, 'test'))
    /* which is the document the write pipeline held before it was stored */
    expect(answer.frames[0]!.html).toBe(nested.rendered)
    /* every other field is the frame's own */
    expect((await actor.frames([nested.id]))[0]).toEqual({ ...answer.frames[0]!, html: nested.resting })
  })

  it('answers a frame stored written out and current as it is', async () => {
    const answer = await actor.renderedFrames([behind.id])
    expect(answer.frames[0]!.html).toBe(behind.writtenOut)
  })

  it('keeps a reference to an unknown component as a visible placeholder', async () => {
    const answer = await actor.renderedFrames(['unknown', nested.id])
    expect(answer.failed).toEqual([])
    /* named, with how many definitions it was rendered from: the caller knows whether this
       actor holds the canvas's components at all */
    expect(answer.lost).toEqual(['unknown'])
    expect(answer.components).toBe(before.length)
    expect(answer.frames[0]!.html).toBe(wakingHtml(UNKNOWN, before, 'test'))
    expect(answer.frames[0]!.html).toContain('data-doop-lost-use')
    expect(answer.frames[0]!.html).toContain('Kept beside it')
  })

  it('answers what fits by its rendered size and names the rest to ask for again', async () => {
    const ids = large.map((frame) => frame.id)
    const atRest = large.reduce((sum, frame) => sum + frame.resting.length, 0)
    const rendered = large.reduce((sum, frame) => sum + frame.rendered.length, 0)
    /* small enough stored that a bound on what is stored would answer them all at once */
    expect(atRest).toBeLessThan(RENDERED_ANSWER_CHARS)
    expect(rendered).toBeGreaterThan(RENDERED_ANSWER_CHARS)
    expect((await actor.frames(ids)).map((frame) => frame.id)).toEqual(ids)

    const got: ActorFrame[] = []
    /* an id asked twice is answered once, and one that names no frame not at all */
    let asked = [...ids, 'no-such-frame', nested.id, ids[0]!]
    const wanted = [...ids, nested.id]
    let calls = 0
    while (asked.length) {
      const answer = await actor.renderedFrames(asked)
      const chars = answer.frames.reduce((sum, frame) => sum + frame.html.length, 0)
      expect(answer.frames.length).toBeGreaterThan(0)
      expect(chars).toBeLessThanOrEqual(RENDERED_ANSWER_CHARS)
      got.push(...answer.frames)
      /* the frames not answered yet, in the order asked */
      expect(answer.remaining).toEqual(wanted.slice(got.length))
      asked = answer.remaining
      calls++
    }
    expect(calls).toBeGreaterThan(1)
    expect(got.map((frame) => frame.id)).toEqual(wanted)
    for (const [n, frame] of large.entries()) expect(got[n]!.html).toBe(frame.rendered)
  })

  it('answers one frame larger than an answer alone', async () => {
    const huge = `<main>${'<p>Plain copy of no component.</p>'.repeat(Math.ceil(RENDERED_ANSWER_CHARS / 30))}</main>`
    expect(huge.length).toBeGreaterThan(RENDERED_ANSWER_CHARS)
    const withHuge = await seeded([stored('huge', huge)], [], { large: false })
    const first = await withHuge.renderedFrames(['huge', nested.id])
    expect(first.frames.map((frame) => frame.id)).toEqual(['huge'])
    expect(first.frames[0]!.html).toBe(huge)
    expect(first.remaining).toEqual([nested.id])
    /* and after a small one it waits its turn */
    const second = await withHuge.renderedFrames([nested.id, 'huge'])
    expect(second.frames.map((frame) => frame.id)).toEqual([nested.id])
    expect(second.remaining).toEqual(['huge'])
  })

  it('renders each frame on the parse budget its caller hands it', async () => {
    /* a few characters of parsing: every frame with a reference goes over */
    const tight = await actor.renderedFrames([nested.id, 'unknown', behind.id], { parseMb: 0.00001 })
    expect(tight.frames.map((frame) => frame.id)).toEqual([nested.id, 'unknown', behind.id])
    expect(tight.failed.map((failure) => failure.id)).toEqual([nested.id, 'unknown'])
    expect(tight.failed[0]!.message).toMatch(/more HTML parsed/)
    /* as the server reads a frame over its budget: every reference a placeholder */
    expect(tight.frames[0]!.html).toBe(placeheldHtml(nested.resting, 'test'))
    expect(tight.frames[2]!.html).toBe(behind.writtenOut)
    /* nothing of that is left for the next call, which has the defaults */
    const next = await actor.renderedFrames([nested.id], { parseMs: 1500 })
    expect(next.failed).toEqual([])
    expect(next.frames[0]!.html).toBe(nested.rendered)
    /* the server's "no limit" (0) and more than the most there is run, on that most */
    const unlimited = await actor.renderedFrames([nested.id], { parseMb: 0, parseMs: 10_000_000 })
    expect(unlimited.failed).toEqual([])
    expect(unlimited.frames[0]!.html).toBe(nested.rendered)
    /* what is no amount at all is refused */
    await expect(actor.renderedFrames([nested.id], { parseMb: -1 })).rejects.toThrow(/0 or more/)
  })

  it('tries a frame again that did not fit an answer and had not rendered in full', async () => {
    const badge = before.find((def) => def.name === 'Badge')!
    /* a large frame of references with one instance written out on an older revision: writing
       the references out parses little, bringing the instance up to date parses the whole frame */
    const old = `<span class="badge" data-doop-instance="${badge.id}" data-doop-rev="0" data-doop-id="old111"><b>Old</b></span>`
    const withHalf = await seeded([stored('half', large[2]!.resting.replace('</main>', `${old}</main>`))])
    const ids = [large[0]!.id, large[1]!.id, 'half']
    /* on half a megabyte of parsing the first two render, and the third only its first step:
       answered so it would be named in `failed`, but it does not fit after the other two */
    const tight = await withHalf.renderedFrames(ids, { parseMb: 0.5 })
    expect(tight.failed).toEqual([])
    expect(tight.frames.map((frame) => frame.id)).toEqual(ids.slice(0, 2))
    expect(tight.remaining).toEqual(['half'])
    /* asked for again on that budget it is the failure it was */
    const again = await withHalf.renderedFrames(['half'], { parseMb: 0.5 })
    expect(again.failed.map((failure) => failure.id)).toEqual(['half'])
    /* and asked for with room, right after not fitting, it is rendered, not answered from that attempt */
    await withHalf.renderedFrames(ids, { parseMb: 0.5 })
    const roomy = await withHalf.renderedFrames(['half'])
    expect(roomy.failed).toEqual([])
  })

  it('reports a frame whose rendering throws, and answers the others', async () => {
    /* a definition no engine can read: the actor keeps what it is handed */
    const broken = { ...before[0]!, id: 'cbroken000', name: 'Broken', props: null } as unknown as ComponentDef
    const withBroken = await seeded([stored('broken', BROKEN), stored('stuck', STUCK)], [broken], { large: false })
    const local = [...before, broken]
    expect(() => wakingHtml(BROKEN, local, 'test')).toThrow()

    const answer = await withBroken.renderedFrames([nested.id, 'broken', 'unknown'])
    expect(answer.frames.map((frame) => frame.id)).toEqual([nested.id, 'broken', 'unknown'])
    expect(answer.failed).toEqual([{ id: 'broken', message: expect.any(String) }])
    /* as the server reads a frame it cannot render: its references as placeholders */
    expect(answer.frames[1]!.html).toBe(placeheldHtml(BROKEN, 'test'))
    expect(answer.frames[0]!.html).toBe(nested.rendered)

    /* a written-out instance on an older revision that cannot be brought up to date is
       answered as it was stored, as the server reads it, and reported too */
    const report: WakeReport = { lost: 0, revived: [] }
    expect(wakingHtml(STUCK, local, 'test', report)).toBe(STUCK)
    expect(report.leftBehind).toEqual(expect.any(String))
    const stuck = await withBroken.renderedFrames(['stuck', nested.id])
    expect(stuck.frames.map((frame) => frame.html)).toEqual([STUCK, nested.rendered])
    expect(stuck.failed).toEqual([{ id: 'stuck', message: expect.any(String) }])
  })

  it('renders from a changed component at once, and brings a written-out instance up to it', async () => {
    /* Leave room for the stored reference but not the rendered frame. Force
       a cached overflow without making the component write scan thousands
       of cards on its separate, wall-clock-limited parse budget. */
    expect(nested.rendered.length).toBeGreaterThan(nested.resting.length)
    const padding = 'x'.repeat(RENDERED_ANSWER_CHARS - nested.resting.length)
    const waiting = 'waiting'
    const changing = await seeded([stored('padding', padding), stored(waiting, nested.resting)], [], { large: false })
    const full = await changing.renderedFrames(['padding', waiting])
    expect(full.failed).toEqual([])
    expect(full.remaining).toEqual([waiting])

    const input = { find: 'class="badge-label"', replace: 'class="badge-label strong"' }
    await updateComponent(canvas.id, 'Badge', input, human)
    await propagation.whenIdle()
    const after = defs()
    /* the same change committed in the actor, as the server sends it there */
    const pages = canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id)
    const changed = await changing.run(
      { type: 'update-component', component: 'Badge', input, by: human.name, libraryChecked: true },
      { leanFrames: true, compactFrames: true, fonts: [], pages },
      { requestId: randomUUID() },
    )
    expect(changed).toMatchObject({ committed: true, answer: { ok: true } })

    const answer = await changing.renderedFrames([nested.id, behind.id])
    expect(answer.failed).toEqual([])
    const [fromReferences, broughtUp] = answer.frames.map((frame) => frame.html)
    /* stored as references: nothing was written, and it is the document the server holds
       after rendering its frames again from the changed component */
    expect(fromReferences).toBe(html(nested.id))
    expect(fromReferences).toBe(wakingHtml(nested.resting, after, 'test'))
    expect(fromReferences).toContain('class="badge-label strong"')
    /* stored written out on the old revision: brought up to date as the server's read does */
    expect(broughtUp).not.toBe(behind.writtenOut)
    expect(broughtUp).toBe(wakingHtml(behind.writtenOut, after, 'test'))
    expect(broughtUp).toBe(html(behind.id))
    /* and the render kept from before the change is not what the next call gets */
    const next = await changing.renderedFrames([waiting])
    expect(next.frames[0]!.html).toBe(html(nested.id))
    expect(next.frames[0]!.html).toContain('class="badge-label strong"')
    /* a read writes nothing: the frame is still stored as it was */
    expect((await changing.frames([behind.id]))[0]!.html).toBe(behind.writtenOut)
  })
})
