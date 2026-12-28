import { Piscina } from 'piscina'
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import type { Actor, Frame, ServerMessage } from '../shared/types.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const components = await import('../server/canvas/components/componentActions.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { RetryLaterError } = await import('../server/lib/retryLater.ts')

const user: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Bot', kind: 'agent', color: '#2743ee' }
const FILLER = 'plain text '.repeat(3500)
const LARGE = `<!doctype html><html><head><style>.card{color:red}</style></head><body><div class="card" data-doop-id="card01"><h2>Title</h2></div>${FILLER}</body></html>`
const JOBS = ['componentFromElement', 'updateComponent', 'restoreRevision', 'undeleteComponent']
const ALL_JOBS = ['componentFromHtml', ...JOBS]
let run: MockInstance<typeof Piscina.prototype.run>
let sent: ServerMessage[]
let canvasId: string

beforeEach(() => {
  newCanvas()
  run = vi.spyOn(Piscina.prototype, 'run')
})
afterEach(async () => {
  await propagation.whenIdle()
  vi.restoreAllMocks()
})

function newCanvas() {
  sent = []
  canvasId = store.createCanvas('components', 'ada').id
  actions.wire(
    /* as it is sent: the frame in it is the live one */
    (_room, message) => void sent.push(JSON.parse(JSON.stringify(message)) as ServerMessage),
    () => {},
  )
}

const ids = { seed: 'the-same-each-time' }
const screen = (html = LARGE) => actions.createFrame(canvasId, { name: 'Card', html }, user)!
const jobsRun = () =>
  run.mock.calls.map(([task]) => (task as { job?: string }).job ?? '').filter((job) => ALL_JOBS.includes(job))
const card = (frame: Frame) => ({ name: 'Card', frameId: frame.id, element: 'card01' })

const make = (frame: Frame, actor = user) =>
  runCanvasWrite(canvasId, {
    type: 'create-component',
    from: { kind: 'element', ...card(frame) },
    actor,
    ids: { ...ids, components: ['ccard00001'] },
  })
const update = (input: Parameters<typeof components.updateComponent>[2], actor = user) =>
  runCanvasWrite(canvasId, { type: 'update-component', component: 'Card', input, actor, ids })
const restoreRevision = (rev: number) =>
  runCanvasWrite(canvasId, { type: 'restore-component-version', component: 'Card', rev, actor: user, ids })
const undelete = () => runCanvasWrite(canvasId, { type: 'restore-component', component: 'Card', actor: user, ids })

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

const REDRAWN = {
  html: '<div class="card wide"><h2 data-doop-prop="title">New</h2></div>',
  css: '.card{color:blue}.gone{color:red}',
  name: 'Wide card',
  props: [{ name: 'title', type: 'text' as const }],
}

it('leaves what the same commands on this thread leave, and tells the room the same', async () => {
  /** What the commands left behind: their answers, the frame, the definitions and what the room heard. */
  async function outcome(commands: ((frame: Frame) => unknown)[]) {
    newCanvas()
    const frame = screen()
    const user = screen('<doop-use component="Card" id="inst01"></doop-use>')
    sent = []
    const answers = []
    for (const command of commands) {
      const answer = await command(frame)
      answers.push({ answer, issues: actions.peekComponentIssues(frame.id) })
    }
    await propagation.whenIdle()
    return JSON.stringify({ answers, frame, user, defs: store.getComponents(canvasId), sent }, null, 1)
      .replaceAll(canvasId, 'CANVAS')
      .replaceAll(frame.id, 'FRAME')
      .replaceAll(user.id, 'USER')
      .replace(/"(id|at|\w+At|x|z)": ("(?!c?card)[^"]*"|-?\d+)/g, '"$1": 0')
  }
  const made = { ...ids, components: ['ccard00001'] }
  const here = await outcome([
    (frame) => components.createComponentFromElement(canvasId, card(frame), user, made),
    () => components.updateComponent(canvasId, 'Card', REDRAWN, user, ids),
    () => components.restoreComponentVersion(canvasId, 'Wide card', 1, user, ids),
    () => components.deleteComponent(canvasId, 'Wide card', user, ids),
    () => components.restoreComponent(canvasId, 'Wide card', user, ids),
  ])
  expect(jobsRun()).toEqual([])
  const write = { component: 'Wide card', actor: user, ids }
  const away = await outcome([
    async (frame) => {
      const { changed, ...answer } = await make(frame)
      expect(changed).toEqual([frame])
      return answer
    },
    () => update(REDRAWN),
    () => runCanvasWrite(canvasId, { type: 'restore-component-version', rev: 1, ...write }),
    () => components.deleteComponent(canvasId, 'Wide card', user, ids),
    () => runCanvasWrite(canvasId, { type: 'restore-component', ...write }),
  ])
  expect(jobsRun()).toEqual(JOBS)
  expect(away).toBe(here)
  expect(here).toContain('made “Card” a component')
  expect(here).toContain('"code": "css_not_kept"')
  expect(here).toContain('"status": "queued"')
})

it('makes one of large markup as this thread does, on the Components page there is by then', async () => {
  const markup = { name: 'Long', html: `<section class="long">${FILLER}</section>`, css: '.long{color:red}.gone{}' }
  const own = { ...ids, components: ['clong00001'], frames: ['framelong1'], page: 'page-long' }
  const outcome = async (create: () => unknown) => {
    /* the same id again: also ends the reveal of the last one */
    actions.deleteFrame('framelong1', user)
    newCanvas()
    const answer = await create()
    const { pages, frames, components } = store.getCanvas(canvasId)!
    const left = { answer, issues: actions.peekComponentIssues('framelong1'), pages, frames, components, sent }
    return JSON.stringify(left, null, 1)
      .replaceAll(canvasId, 'CANVAS')
      .replace(/"(id|at|\w+At|x|z)": ("(?!clong|frame|page)[^"]*"|-?\d+)/g, '"$1": 0')
  }
  const command = { type: 'create-component', from: { kind: 'html', ...markup }, actor: agent, ids: own } as const
  const here = await outcome(() => components.createComponentFromHtml(canvasId, markup, agent, own))
  expect(jobsRun()).toEqual([])
  const create = async () => {
    const { changed, ...answer } = await runCanvasWrite(canvasId, command)
    expect(changed).toEqual([])
    return answer
  }
  expect(await outcome(create)).toBe(here)
  expect(jobsRun()).toEqual(['componentFromHtml'])
  expect(here).toContain('page-long')
  /* someone else's component made the page while the worker had this one */
  const small = { name: 'Small', html: '<b>Small</b>' }
  meanwhile(() => components.createComponentFromHtml(canvasId, small, user, { page: 'page-first' }))
  await outcome(create)
  expect(store.getFrame('framelong1')!.pageId).toBe('page-first')
})

it('works a change out again over what changed while the worker had it', async () => {
  const frame = screen()
  const edit = () => void actions.updateFrame(frame.id, { html: frame.html.replace('>Title<', '>Edited<') }, user)
  meanwhile(edit)
  const { component } = await make(frame)
  expect(component.template).toContain('>Edited</h2>')
  meanwhile(() => actions.updateFrame(frame.id, { html: frame.html.replace('plain text', 'Plain words') }, user))
  await update({ html: '<div class="card"><h2>Redrawn</h2></div>' })
  expect(jobsRun()).toEqual(['updateComponent', 'updateComponent'])
  expect(frame.html).toMatch(/Redrawn<\/h2><\/div>Plain words/)
})

it('leaves an element alone that is named by its place in a frame that changed meanwhile', async () => {
  const frame = screen()
  const pick = (element: string) =>
    runCanvasWrite(canvasId, {
      type: 'create-component',
      from: { kind: 'element', name: 'Card', frameId: frame.id, element },
      actor: user,
    })
  const { html } = frame
  meanwhile(() => actions.updateFrame(frame.id, { html: html.replace('<body>', '<body><div>First</div>') }, user))
  await expect(pick('body > div:nth-of-type(1)')).rejects.toThrow('The frame changed in the meantime')
  expect(store.getComponents(canvasId)).toEqual([])
  /* moved, it has the same element in that place */
  meanwhile(() => {
    actions.updateFrame(frame.id, { x: 900 }, user)
  })
  await pick('body > div:nth-of-type(1)')
  expect(store.getComponents(canvasId)[0]!.template).toContain('First')
})

it('leaves it alone also where the frame changed while the command waited its turn', async () => {
  const pick = (frame: Frame, element: string) =>
    runCanvasWrite(canvasId, {
      type: 'create-component',
      from: { kind: 'element', name: 'Card', frameId: frame.id, element },
      actor: user,
    })
  const save = (frame: Frame, to: string) =>
    runCanvasWrite(canvasId, {
      type: 'write-frame',
      frameId: frame.id,
      patch: { html: frame.html.replace('<body>', to) },
      actor: user,
    })
  /* `div` is the first one of the page, `header` an element's id in the last frame */
  for (const element of ['body > div:nth-of-type(1)', 'div']) {
    const frame = screen()
    const saved = save(frame, '<body><div>First</div>')
    await expect(pick(frame, element)).rejects.toThrow('The frame changed in the meantime')
    await saved
    expect(frame.html).toContain('<div>First</div>')
  }
  expect(store.getComponents(canvasId)).toEqual([])
  const frame = screen(LARGE.replace('card01', 'header'))
  const saved = save(frame, '<body><header>First</header>')
  const { component } = await pick(frame, 'header')
  await saved
  expect(component.template).toContain('Title')
})

it('gives a component that is large by itself to a worker, wherever its main is', async () => {
  const large = `<section class="long">${FILLER}</section>`
  const { component } = await runCanvasWrite(canvasId, {
    type: 'create-component',
    from: { kind: 'html', name: 'Card', html: large },
    actor: user,
  })
  await update({ description: 'Long' })
  await update({ html: '<section>Short</section>' })
  await update({ description: 'Short' })
  await restoreRevision(1)
  components.deleteComponent(canvasId, 'Card', user)
  actions.deleteFrame(component.mainFrameId!, user)
  await undelete()
  expect(jobsRun()).toEqual([
    'componentFromHtml',
    'updateComponent',
    'updateComponent',
    'restoreRevision',
    'undeleteComponent',
  ])
  expect(store.getComponents(canvasId)[0]).toMatchObject({
    template: expect.stringContaining(FILLER.trim()),
    description: 'Short',
  })
})

it('is refused as on this thread, with nothing written', async () => {
  const frame = screen()
  await make(frame)
  const { html, updatedAt } = frame
  await expect(make(frame)).rejects.toThrow(components.ComponentError)
  await expect(make(frame)).rejects.toThrow('already has a component named “Card”')
  await expect(update({ css: '.card{}', expectedRev: 7 })).rejects.toThrow('is at revision 1, not 7')
  await expect(restoreRevision(9)).rejects.toThrow('revision 9 of “Card” is not kept')
  await expect(undelete()).rejects.toThrow('is not deleted, so there is nothing to restore')
  await expect(update({ html: '<div><doop-use component="Card"></div>' }, agent)).rejects.toThrow(
    'is opened and never closed',
  )
  expect(frame).toMatchObject({ html, updatedAt })
  expect(store.getComponents(canvasId)).toHaveLength(1)
})

it('is told to come back once the canvas has changed three times under it', async () => {
  const frame = screen()
  await make(frame)
  meanwhile(() => actions.updateFrame(frame.id, { html: frame.html.replace('text', 'texts') }, user), 3)
  const { rev } = store.getComponents(canvasId)[0]!
  await expect(update({ css: '.card{color:blue}' })).rejects.toThrow(RetryLaterError)
  expect(store.getComponents(canvasId)[0]!.rev).toBe(rev)
})

it('gives a component a main of its own where its frame no longer has it', async () => {
  const frame = screen()
  await make(frame)
  store.saveComponent(canvasId, { ...store.getComponents(canvasId)[0]!, id: 'cother0001', name: 'Other' })
  const { html } = frame
  const input = { html: '<div class="other">Other</div>' }
  const { component } = await runCanvasWrite(canvasId, {
    type: 'update-component',
    component: 'Other',
    input,
    actor: user,
  })
  expect(component.mainFrameId).not.toBe(frame.id)
  expect(store.getFrame(component.mainFrameId!)!.html).toContain('class="other"')
  expect(frame.html).toBe(html)
})
