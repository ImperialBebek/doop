import { Piscina } from 'piscina'
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import type { InstanceChange } from '../shared/componentCommands.ts'
import type { Actor, Frame, ServerMessage } from '../shared/types.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml, updateComponent } = await import('../server/canvas/frames/frameComponents.ts')
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { ComponentError, instancesIn } = await import('../server/canvas/components/componentActions.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { RetryLaterError } = await import('../server/lib/retryLater.ts')

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Bot', kind: 'agent', color: '#2743ee' }
const FILLER = 'plain text '.repeat(3500)
const LARGE = `<!doctype html><html><head></head><body><p data-doop-id="para01">Text</p>${FILLER}<doop-use component="Badge" id="inst01"></doop-use><doop-use component="Badge" id="inst02" label="Two"></doop-use></body></html>`
const ids = { seed: 'the-same-each-time' }
let run: MockInstance<typeof Piscina.prototype.run>
let sent: ServerMessage[]
let canvasId: string
let badge: string

beforeEach(async () => {
  sent = []
  canvasId = store.createCanvas('instances', 'ada').id
  actions.wire(
    (_room, message) => void sent.push(message),
    () => {},
  )
  const html = '<b class="badge"><span data-doop-prop="label">New</span></b>'
  badge = (await createComponentFromHtml(canvasId, { name: 'Badge', html }, user)).component.id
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
const change = (frame: Frame, changes: InstanceChange[], actor = user) =>
  runCanvasWrite(canvasId, { type: 'change-instances', frameId: frame.id, changes, actor, ids, view: true })
const detachAll = () => runCanvasWrite(canvasId, { type: 'detach-instances', component: badge, actor: user })

/** Something else happens each time the worker has answered, until it has `times`. */
function meanwhile(happens: () => unknown, times = 1) {
  run.mockRestore()
  const real = Piscina.prototype.run
  run = vi.spyOn(Piscina.prototype, 'run').mockImplementation(async function (this: Piscina, ...args) {
    const reply: unknown = await real.apply(this, args)
    if (times-- > 0) await happens()
    return reply
  })
}

it('places, changes and detaches, answers the instances the frame has then, and tells the room', async () => {
  const frame = screen()
  sent = []
  const placed = await insert(frame, { target: 'para01', props: { label: 'Placed' } })
  expect(frame.html).toContain('>Placed</span></b>')
  const changed = await change(frame, [
    { instanceId: 'inst01', props: { label: 'One' } },
    { instanceId: 'inst02', detach: true },
    { instanceId: 'none01', reset: true },
  ])
  expect(jobsRun()).toEqual(['insertInstance', 'changeInstances'])
  expect(changed).toMatchObject({ missing: ['none01'] })
  expect(changed.instances).toEqual(instancesIn(frame))
  expect(Object.fromEntries(labels(frame))).toEqual({ [placed.instanceId]: 'Placed', inst01: 'One' })
  const told = sent.flatMap((message) => (message.type === 'frame:updated' ? [message.frame.html] : []))
  expect(told).toHaveLength(2)
  expect(told[1]).toBe(frame.html)
})

it('works a change out again over what changed while the worker had it', async () => {
  const frame = screen()
  meanwhile(async () => {
    /* an agent's, which does not wait for a person's job */
    await updateComponent(
      canvasId,
      badge,
      { html: '<b class="badge">Fresh <span data-doop-prop="label">New</span></b>' },
      agent,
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

it('is refused with nothing written', async () => {
  const frame = screen()
  const { html, updatedAt } = frame
  await expect(insert(frame, { component: 'Nothing' })).rejects.toThrow(ComponentError)
  await expect(insert(frame, { target: 'gone01' })).rejects.toThrow('no element “gone01” in this frame')
  await expect(change(frame, [{ instanceId: 'inst01', props: { size: 'big' } }])).rejects.toThrow('has no prop “size”')
  let value = 1
  meanwhile(
    () => actions.createTokens(canvasId, [{ name: `--t${value++}`, type: 'color', value: '#123456' }], user),
    Infinity,
  )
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

it('cuts them loose however often the canvas changes meanwhile', async () => {
  const frame = screen()
  let value = 1
  meanwhile(() => actions.createTokens(canvasId, [{ name: `--t${value++}`, type: 'color', value: '#123456' }], user), 8)
  await detachAll()
  await propagation.whenIdle()
  expect(jobsRun()).toHaveLength(9)
  expect(instancesIn(frame)).toEqual([])
})

it('takes the same way in a small frame', async () => {
  const frame = screen('<p>Small</p>')
  const { instanceId } = await insert(frame)
  await change(frame, [{ instanceId, props: { label: 'One' } }])
  expect(labels(frame)).toEqual([[instanceId, 'One']])
  await detachAll()
  await propagation.whenIdle()
  expect(instancesIn(frame)).toEqual([])
  expect(jobsRun()).toEqual(['insertInstance', 'changeInstances', 'changeInstances'])
})
