import { Piscina } from 'piscina'
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import type { Actor, Frame, ServerMessage } from '../shared/types.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { changeInstances, ComponentError, createComponentFromHtml, insertInstance, instancesIn, updateComponent } =
  await import('../server/canvas/components/componentActions.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { RetryLaterError } = await import('../server/lib/retryLater.ts')

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const FILLER = 'plain text '.repeat(3500)
const LARGE = `<!doctype html><html><head></head><body><p data-doop-id="para01">Text</p>${FILLER}<doop-use component="Badge" id="inst01"></doop-use><doop-use component="Badge" id="inst02" label="Two"></doop-use></body></html>`
const ids = { seed: 'the-same-each-time' }
let run: MockInstance<typeof Piscina.prototype.run>
let sent: ServerMessage[]
let canvasId: string
let badge: string

beforeEach(() => {
  sent = []
  canvasId = store.createCanvas('instances', 'ada').id
  actions.wire(
    (_room, message) => void sent.push(message),
    () => {},
  )
  const html = '<b class="badge"><span data-doop-prop="label">New</span></b>'
  badge = createComponentFromHtml(canvasId, { name: 'Badge', html }, user).component.id
  run = vi.spyOn(Piscina.prototype, 'run')
})
afterEach(async () => {
  await propagation.whenIdle()
  vi.restoreAllMocks()
})

const screen = (html = LARGE) => actions.createFrame(canvasId, { name: 'Screen', html }, user)!
const jobsRun = () =>
  run.mock.calls
    .map(([task]) => (task as { job?: string }).job)
    .filter((job) => job?.endsWith('Instance') || job?.endsWith('Instances'))
const labels = (frame: Frame) => instancesIn(frame).map(({ instance_id, props }) => [instance_id, props.label])

const insert = (frame: Frame, input: { component?: string; target?: string; props?: Record<string, string> } = {}) =>
  runCanvasWrite(canvasId, {
    type: 'insert-instance',
    input: { frameId: frame.id, component: 'Badge', ...input },
    actor: user,
    ids,
  })
const change = (frame: Frame, changes: Parameters<typeof changeInstances>[2], actor = user) =>
  runCanvasWrite(canvasId, { type: 'change-instances', frameId: frame.id, changes, actor, ids, view: true })
const detachAll = () => runCanvasWrite(canvasId, { type: 'detach-instances', component: badge, actor: user })

/** Something else happens each time the worker has answered, until it has `times`. */
function meanwhile(happens: () => void, times = 1) {
  run.mockRestore()
  const real = Piscina.prototype.run
  run = vi.spyOn(Piscina.prototype, 'run').mockImplementation(async function (this: Piscina, ...args) {
    const reply = await real.apply(this, args)
    if (times-- > 0) happens()
    return reply
  })
}

it('leaves what the same command on this thread leaves, and tells the room the same', async () => {
  const changes = [
    { instanceId: 'inst01', props: { label: 'One' } },
    { instanceId: 'inst02', detach: true },
    { instanceId: 'none01', reset: true },
  ]
  async function outcome(work: (frame: Frame) => unknown) {
    const frame = screen()
    sent = []
    const answer = await work(frame)
    return JSON.stringify({ answer, frame, sent }, null, 1)
      .replaceAll(frame.id, 'FRAME')
      .replace(/"(id|at|createdAt|updatedAt|x|z)": ("[^"]*"|-?\d+)/g, '"$1": 0')
  }
  const placed = { component: 'Badge', target: 'para01', props: { label: 'Placed' }, position: 'after' as const }
  const here = [
    await outcome((frame) => insertInstance(canvasId, { frameId: frame.id, ...placed }, user, ids)),
    await outcome((frame) => {
      const changed = changeInstances(canvasId, frame.id, changes, user, ids)
      return { ...changed, instances: instancesIn(changed.frame) }
    }),
  ]
  expect(jobsRun()).toEqual([])
  const away = [await outcome((frame) => insert(frame, placed)), await outcome((frame) => change(frame, changes))]
  expect(jobsRun()).toEqual(['insertInstance', 'changeInstances'])
  expect(away).toEqual(here)
  expect(here[0]).toContain('>Placed</span></b>plain text')
  expect(here[1]).toContain('"missing": [\n   "none01"')
})

it('works a change out again over what changed while the worker had it', async () => {
  const frame = screen()
  meanwhile(() => {
    updateComponent(
      canvasId,
      badge,
      { html: '<b class="badge">Fresh <span data-doop-prop="label">New</span></b>' },
      user,
    )
    actions.updateFrame(frame.id, { html: frame.html.replace('>Text<', '>Edited<') }, user)
  })
  await change(frame, [{ instanceId: 'inst01', props: { label: 'One' } }])
  expect(jobsRun()).toEqual(['changeInstances', 'changeInstances'])
  expect(frame.html).toContain('>Edited</p>')
  expect(frame.html).toMatch(/Fresh <span[^>]*>One</)
  meanwhile(() => actions.deleteFrame(frame.id, user))
  await expect(insert(frame)).rejects.toThrow(`no frame ${frame.id} on this canvas`)
})

it('is refused as on this thread, with nothing written', async () => {
  const frame = screen()
  const { html, updatedAt } = frame
  await expect(insert(frame, { component: 'Nothing' })).rejects.toThrow(ComponentError)
  await expect(insert(frame, { target: 'gone01' })).rejects.toThrow('no element “gone01” in this frame')
  await expect(change(frame, [{ instanceId: 'inst01', props: { size: 'big' } }])).rejects.toThrow('has no prop “size”')
  let value = 1
  meanwhile(() => actions.createTokens(canvasId, [{ name: `--t${value++}`, type: 'color', value: '#123456' }], user), 3)
  await expect(insert(frame)).rejects.toThrow(RetryLaterError)
  expect(labels(frame)).toEqual([
    ['inst01', undefined],
    ['inst02', 'Two'],
  ])
  expect(frame).toMatchObject({ html, updatedAt })
})

it('cuts every instance loose in the background, frame by frame, also in one that changed meanwhile', async () => {
  const frames = [screen(), screen()]
  screen('<p>None here</p>')
  meanwhile(() => actions.updateFrame(frames[0]!.id, { html: frames[0]!.html.replace('>Text<', '>Edited<') }, user))
  expect(await detachAll()).toMatchObject({ queued: true, instances: 4, frames: 2 })
  await propagation.whenIdle()
  expect(jobsRun()).toEqual(['changeInstances', 'changeInstances', 'changeInstances'])
  for (const frame of frames) {
    expect(instancesIn(frame)).toEqual([])
    expect(frame.html).toMatch(/<b class="badge"[^>]*><span[^>]*>Two</)
  }
  expect(frames[0]!.html).toContain('>Edited</p>')
  expect(JSON.stringify(sent)).toContain('detached 4 instances of “Badge” in 2 frames')
})

it('changes small frames on this thread', async () => {
  const frame = screen('<p>Small</p>')
  const { instanceId } = await insert(frame)
  await change(frame, [{ instanceId, props: { label: 'One' } }])
  expect(labels(frame)).toEqual([[instanceId, 'One']])
  await detachAll()
  await propagation.whenIdle()
  expect(instancesIn(frame)).toEqual([])
  expect(jobsRun()).toEqual([])
})
