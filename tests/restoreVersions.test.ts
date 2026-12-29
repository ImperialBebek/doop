import { Piscina } from 'piscina'
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import type { Actor, Frame, FrameVersion, ServerMessage } from '../shared/types.ts'
import { filedVersions } from './support/persistStandIn.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml, updateComponent } = await import('../server/canvas/frames/frameComponents.ts')
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { restingHtml } = await import('../shared/frameRest.ts')
const { composedHtml } = await import('../server/canvas/frames/frameCompose.ts')
const { versionAsShown } = await import('../server/canvas/frames/frameRestore.ts')
const { RetryLaterError } = await import('../server/lib/retryLater.ts')

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Bot', kind: 'agent', color: '#2743ee' }
const FILLER = 'plain text '.repeat(3500)
const doc = (body: string) => `<!doctype html><html><head><title>Page</title></head><body>${body}</body></html>`
let run: MockInstance<typeof Piscina.prototype.run>
let sent: ServerMessage[]
let canvasId: string
let badge: string

beforeEach(async () => {
  filedVersions.length = 0
  sent = []
  canvasId = store.createCanvas('versions', 'ada').id
  actions.wire(
    (_room, message) => void sent.push(message),
    () => {},
  )
  actions.createTokens(canvasId, [{ name: '--ink', type: 'color', value: '#123456' }], user)
  badge = (await createComponentFromHtml(canvasId, { name: 'Badge', html: '<b class="badge">New</b>' }, user)).component
    .id
  run = vi.spyOn(Piscina.prototype, 'run')
})
afterEach(() => vi.restoreAllMocks())

/** A frame, and the version of it filed for `html`, stored as versions are: instances as references. */
function screen(html: string) {
  const frame = actions.createFrame(canvasId, { name: 'Screen', html: doc('<p>now</p>') }, user)!
  const version: FrameVersion = {
    id: `v-${frame.id}`,
    frameId: frame.id,
    canvasId,
    width: 700,
    height: 500,
    savedBy: 'Grace',
    savedAt: 1,
    htmlBytes: html.length,
    html,
  }
  filedVersions.push(version)
  return { frame, version }
}
const EARLIER = doc(
  `<style>p{color:var(--ink)}</style><p>then</p>${FILLER}<doop-use component="Badge" id="b1"></doop-use>`,
)
const restore = (frame: Frame) =>
  runCanvasWrite(canvasId, {
    type: 'restore-version',
    frameId: frame.id,
    versionId: `v-${frame.id}`,
    actor: user,
  })
const jobsRun = () => run.mock.calls.map(([task]) => (task as { job: string }).job)

/** Something else happens each time the worker has answered, until it has `times`. */
function meanwhile(happens: () => unknown, times = 1) {
  run.mockRestore()
  const real = Piscina.prototype.run
  run = vi.spyOn(Piscina.prototype, 'run').mockImplementation(async function (this: Piscina, ...args) {
    const reply = await real.apply(this, args)
    if (times-- > 0) await happens()
    return reply
  })
}

it('leaves what a restore on this thread leaves, and tells the room the same', async () => {
  async function outcome(put: (frame: Frame, version: FrameVersion) => unknown) {
    const { frame, version } = screen(EARLIER)
    sent = []
    const answer = await put(frame, version)
    const versions = filedVersions.filter((v) => v.frameId === frame.id && v !== version)
    return JSON.stringify({ answer, frame, sent, versions }, null, 1)
      .replaceAll(frame.id, 'FRAME')
      .replace(/(data-doop-(?:id|part-key|key)=\\?")[\w-]+/g, '$1ID')
      .replace(/"(id|at|savedAt|createdAt|updatedAt|x|z)": ("[^"]*"|-?\d+)/g, '"$1": 0')
  }
  const here = await outcome((frame, version) => actions.restoreFrameVersion(frame.id, version, user))
  expect(run).not.toHaveBeenCalled()
  const away = await outcome(restore)
  expect(jobsRun()).toEqual(['restoreFrame'])
  expect(away).toBe(here)
  expect(here).toContain('class=\\"badge\\"')
  expect(here).toContain('restored “Screen” to an earlier version by Grace')
})

it('writes nothing when the frame shows that version already', async () => {
  const { frame, version } = screen(EARLIER)
  await restore(frame)
  /* as it is stored, with the ids it was given */
  version.html = restingHtml(frame.html, store.getComponents(canvasId))
  const { updatedAt } = frame
  sent = []
  expect(await restore(frame)).toMatchObject({ frame: { updatedAt } })
  expect(sent).toEqual([])
})

it('restores over what changed while the worker had it, which can be brought back', async () => {
  const { frame } = screen(EARLIER)
  meanwhile(async () => {
    /* an agent's, which does not wait for a person's job */
    await updateComponent(canvasId, badge, { html: '<b class="badge">Fresh</b>' }, agent)
    actions.updateFrame(frame.id, { html: doc('<p>in between</p>') }, user, { replace: true })
  })
  const { replaced } = (await restore(frame))!
  expect(jobsRun().filter((job) => job === 'restoreFrame')).toHaveLength(2)
  expect(frame.html).toContain('<p>then</p>')
  expect(frame.html).toContain('>Fresh</b>')
  expect(replaced.html).toContain('<p>in between</p>')
  expect(filedVersions.at(-1)!.html).toContain('<p>in between</p>')
})

it('writes nothing on a canvas that keeps changing, and answers a frame that is gone', async () => {
  const { frame } = screen(EARLIER)
  let value = 1
  meanwhile(() => actions.setTokens(canvasId, [{ name: '--ink', value: `#00000${value++}` }], user), Infinity)
  await expect(restore(frame)).rejects.toThrow(RetryLaterError)
  expect(frame.html).toContain('<p>now</p>')
  meanwhile(() => actions.deleteFrame(frame.id, user))
  expect(await restore(frame)).toBeUndefined()
})

it('restores a small version on this thread', async () => {
  const { frame } = screen(doc('<p>small</p>'))
  await restore(frame)
  expect(run).not.toHaveBeenCalled()
  expect(frame).toMatchObject({ width: 700, height: 500, html: expect.stringContaining('<p>small</p>') })
})

it('shows a large version as this thread would', async () => {
  const { frame, version } = screen(EARLIER)
  const shown = await versionAsShown(frame, version.html)
  expect(jobsRun()).toEqual(['showVersion'])
  const ids = /(data-doop-(?:id|part-key|key)=")[\w-]+/g
  const here = composedHtml(canvasId, store.wakeHtml(canvasId, version.html, frame.id))
  expect(shown.replace(ids, '$1ID')).toBe(here.replace(ids, '$1ID'))
  expect(shown).toContain('#123456')
})
