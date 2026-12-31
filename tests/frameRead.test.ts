import { Piscina } from 'piscina'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restingMap } from '../shared/frameLift.ts'
import type { Actor, Frame } from '../shared/types.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* reading a large frame on this thread throws in the operations named in server/canvas/frames/writeOutGuard.ts */
process.env.DOOP_WRITE_OUT_GUARD = 'throw'

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
const { compactFrameHtml, instancesIn } = await import('../server/canvas/components/componentActions.ts')
const { composedHtml } = await import('../server/canvas/frames/frameCompose.ts')
const { forgetView, htmlAtHand, withHtml } = await import('../server/canvas/frames/frameHtml.ts')
const { keepFrameMap, standingMap } = await import('../server/canvas/frames/frameMaps.ts')
const { inspectFrameInstances, readFrame } = await import('../server/canvas/frames/frameRead.ts')
const { readDesign, rewriteFrame } = await import('../server/canvas/frames/frameRewrite.ts')
const { runOperation } = await import('../server/canvas/workBudget.ts')

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
let canvasId: string
let card: string

beforeEach(async () => {
  canvasId = store.createCanvas('reads', 'ada').id
  actions.wire(
    () => {},
    () => {},
  )
  await component('Tag', '<b class="tag"><i class="dot"></i><span data-doop-prop="label">New</span></b>')
  await component('Row', `<section>${'<doop-use component="Tag"></doop-use><p>Cell</p>'.repeat(30)}</section>`)
  card = await component('Card', '<div class="card"><h3 data-doop-slot="title">Title</h3></div>')
  actions.createTokens(canvasId, [{ name: '--ink', value: '#123456', type: 'color' }], user)
})
afterEach(() => vi.restoreAllMocks())

const component = async (name: string, html: string) =>
  (await createComponentFromHtml(canvasId, { name, html }, user)).component.id

const ROWS = '<doop-use component="Row"></doop-use>'.repeat(90)
const SLOTTED = '<doop-use component="Card"><doop-slot name="title"><b>Hello</b></doop-slot></doop-use>'
const PLAIN = '<div class="cell"><p>Text</p></div>'.repeat(6000)

/** A large frame as the server holds one between two reads: with its map, and none of its HTML in memory. */
function held(body: string): Frame {
  const html = `<!doctype html><html><head></head><body style="color: var(--ink)">${body}</body></html>`
  const frame = actions.createFrame(canvasId, { name: 'Screen', html }, user)!
  expect(frame.html.length).toBeGreaterThan(128 * 1024)
  keepFrameMap(frame, restingMap(frame.html, store.getComponents(canvasId)).map)
  forgetView(frame)
  return frame
}

const asAgent = <T>(read: () => Promise<T>) => runOperation('mcp get_frame', canvasId, read)
/** The same frame with nothing known of it but its HTML, which is then read whole on this thread. */
const whole = (frame: Frame) => withHtml(frame, frame.html)

describe.each([
  ['of components alone', () => ROWS],
  ['with content in a slot', () => ROWS + SLOTTED],
  ['with a component’s main', () => `${ROWS}<div data-doop-component="${card}" class="card"><h3>Mine</h3></div>`],
  ['mostly plain markup', () => PLAIN + SLOTTED],
  ['of plain markup alone', () => PLAIN],
])('a large frame %s', (_what, body) => {
  it('reads as all of it does on this thread, and none of that is done here', async () => {
    const frame = held(body())
    const reads = [
      await asAgent(() => readFrame(frame, { instances: true })),
      await asAgent(() => readFrame(frame)),
      await asAgent(() => readFrame(frame, { rendered: true, instances: true })),
      await asAgent(() => readFrame(frame, { rendered: true })),
    ]
    const same = whole(frame)
    const instances = instancesIn(same)
    const [compact, rendered] = [compactFrameHtml(same), composedHtml(canvasId, same.html)]
    expect(reads.map(({ html }) => html)).toEqual([compact, compact, rendered, rendered])
    expect(reads[0]!.instances).toEqual(instances)
    expect(reads[2]!.instances).toEqual(instances)
    expect(rendered).toContain('--ink:#123456')
  })

  it('has its instances inspected as on this thread', async () => {
    const frame = held(body())
    const list = await asAgent(() => inspectFrameInstances(frame, {}))
    const [first] = instancesIn(whole(frame))
    if (!first) return expect(list).toEqual({ instances: [], property_edits: true })
    expect(list).toMatchObject({
      instances: expect.arrayContaining([expect.objectContaining({ instance_id: first.instance_id })]),
    })
    const asked = { instance_id: first.instance_id, detach_instance: true }
    const { binding } = await asAgent(() => inspectFrameInstances(frame, asked))
    expect(binding).toMatchObject({
      canvas_id: canvasId,
      frame_id: frame.id,
      instance_id: first.instance_id,
      component_id: first.component_id,
      version: frame.updatedAt,
      request_id: expect.stringMatching(/^server:\d+:/),
    })
  })
})

it('answers of the frame as it was asked about, not of a write that came meanwhile', async () => {
  const frame = held(`<h1>Before</h1>${ROWS}<div data-doop-component="${card}" class="card"><h3>Mine</h3></div>`)
  const reading = readFrame(frame)
  const rendering = readFrame(frame, { rendered: true })
  const now = frame.html.replace('Before', 'After')
  actions.updateFrame(frame.id, { html: now }, user)
  actions.setTokens(canvasId, [{ name: '--ink', value: '#654321' }], user)
  expect((await reading).html).toContain('<h1>Before</h1>')
  const { html } = await rendering
  expect(html).toContain('>Before</h1>')
  expect(html).toContain('--ink:#123456')
  expect(frame.html).toContain('>After</h1>')
})

it('reviews a compact section without expanding its screens on the main thread', async () => {
  const { withSectionReview } = await import('../server/canvas/sectionHandoff.ts')
  const { framePageId } = await import('../shared/pages.ts')
  const { atomic } = await import('../server/db/writes/journal.ts')
  const frame = held(ROWS)
  const canvas = store.getCanvas(canvasId)!
  const pageId = framePageId(canvas, frame)
  const { x, y, width, height } = frame
  const section = { id: 'buy', name: 'Checkout', x, y, width, height }
  atomic(actions.setSections)(canvasId, pageId, [section], user)
  const summary = await runOperation('mcp get_section_handoff', canvasId, () =>
    withSectionReview(canvas, pageId, section.id, (current) => current?.review),
  )
  expect(summary?.frames.map((f) => f.id)).toEqual([frame.id])
  expect(htmlAtHand(frame, 0)).toBe(false)
})

describe('to be rewritten (server/canvas/frames/frameRewrite.ts)', () => {
  const claude = actions.resolveActor({ name: 'Claude', kind: 'agent' })
  const restyle = (frame: Frame) =>
    actions.updateFrame(frame.id, { html: frame.html.replace('<body', '<body class="new"') }, user)

  it('comes with the version that was read, not one written meanwhile', async () => {
    const frame = held(ROWS)
    const version = String(frame.updatedAt)
    const reading = asAgent(() => readDesign(frame, { rendered: true }))
    restyle(frame)
    const design = await reading
    expect(design.html).not.toContain('class="new"')
    expect(design.version).toBe(version)
    expect(String(frame.updatedAt)).not.toBe(version)
  })

  it('is refused for a change the agent has not seen without being read on this thread', async () => {
    const frame = held(`${ROWS}<div data-doop-component="${card}" class="card"><h3>Mine</h3></div>`)
    const { version } = await asAgent(() => readDesign(frame))
    restyle(frame)
    keepFrameMap(frame, restingMap(frame.html, store.getComponents(canvasId)).map)
    forgetView(frame)
    const write = vi.fn()
    const rewriting = runOperation('mcp set_frame_html', canvasId, () =>
      rewriteFrame(frame, { actor: claude, surface: 'mcp', version }, write),
    )
    await expect(rewriting).rejects.toThrow('Refused, nothing was written: this frame was changed by Ada')
    expect(write).not.toHaveBeenCalled()
  })
})

it('leaves the frame written out for whoever reads it next', async () => {
  const frame = held(ROWS)
  expect(standingMap(frame)).toBeDefined()
  expect(htmlAtHand(frame, 0)).toBe(false)
  const run = vi.spyOn(Piscina.prototype, 'run')
  /* its references say what it is made of */
  await asAgent(() => readFrame(frame, { instances: true }))
  expect(run).not.toHaveBeenCalled()
  await asAgent(() => readFrame(frame, { rendered: true }))
  expect(run).toHaveBeenCalledOnce()
  expect(htmlAtHand(frame, 0)).toBe(true)
  await asAgent(() => readFrame(frame, { rendered: true }))
  expect(run).toHaveBeenCalledOnce()
})

it('reads a small frame on this thread', async () => {
  const html = `<!doctype html><html><head></head><body>${SLOTTED}</body></html>`
  const frame = actions.createFrame(canvasId, { name: 'Small', html }, user)!
  const run = vi.spyOn(Piscina.prototype, 'run')
  expect((await readFrame(frame, { instances: true })).html).toContain(SLOTTED.slice(0, 26))
  expect(await inspectFrameInstances(frame, {})).toMatchObject({ instances: [{ component: 'Card' }] })
  expect(run).not.toHaveBeenCalled()
})

it('says why an inspection cannot be made', async () => {
  const frame = held(ROWS)
  expect(await inspectFrameInstances(frame, { offset: -1 })).toEqual({ error: 'Invalid inspect_instances options.' })
  expect(await inspectFrameInstances(frame, { field: 'text' })).toEqual({ error: 'Supply a part key with field.' })
  const missing = await inspectFrameInstances(frame, { instance_id: 'none01', reset_instance: true })
  expect(missing).toEqual({ error: 'Expected exactly one instance with this ID.' })
})
