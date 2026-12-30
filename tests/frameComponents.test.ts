import { Piscina } from 'piscina'
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from 'vitest'
import type { UpdateInput } from '../shared/componentCommands.ts'
import type { Actor, Frame, ServerMessage } from '../shared/types.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { ComponentError, deleteComponent } = await import('../server/canvas/components/componentActions.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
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
const update = (input: UpdateInput, actor = user) =>
  runCanvasWrite(canvasId, { type: 'update-component', component: 'Card', input, actor, ids })
const restoreRevision = (rev: number) =>
  runCanvasWrite(canvasId, { type: 'restore-component-version', component: 'Card', rev, actor: user, ids })
const undelete = () => runCanvasWrite(canvasId, { type: 'restore-component', component: 'Card', actor: user, ids })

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

const REDRAWN = {
  html: '<div class="card wide"><h2 data-doop-prop="title">New</h2></div>',
  css: '.card{color:blue}.gone{color:red}',
  name: 'Wide card',
  props: [{ name: 'title', type: 'text' as const }],
}

it('makes, changes, deletes and brings one back, and tells the room', async () => {
  const frame = screen()
  sent = []
  const { changed, component } = await make(frame)
  expect(changed).toEqual([frame])
  expect(component).toMatchObject({ id: 'ccard00001', name: 'Card', rev: 1, mainFrameId: frame.id })
  const use = screen('<doop-use component="Card" id="inst01"></doop-use>')
  const redrawn = await update(REDRAWN)
  expect(actions.peekComponentIssues(frame.id)).toMatchObject([{ code: 'css_not_kept' }])
  expect(redrawn).toMatchObject({ component: { name: 'Wide card' }, propagation: { status: 'queued' } })
  await propagation.whenIdle()
  expect(use.html).toContain('class="card wide"')
  const write = { component: 'Wide card', actor: user, ids }
  const back = await runCanvasWrite(canvasId, { type: 'restore-component-version', rev: 1, ...write })
  expect(back.component.template).toContain('Title')
  await propagation.whenIdle()
  expect(use.html).toContain('>Title</h2>')
  deleteComponent(canvasId, 'Wide card', user, ids)
  const { component: undeleted } = await runCanvasWrite(canvasId, { type: 'restore-component', ...write })
  expect(undeleted.deletedAt).toBeUndefined()
  expect(jobsRun()).toEqual(JOBS)
  expect(store.getComponents(canvasId)).toEqual([undeleted])
  expect(JSON.stringify(sent)).toContain('made “Card” a component')
})

it('makes one of markup, on the Components page there is by then', async () => {
  const from = { kind: 'html', name: 'Long', html: '<b class="long">Long</b>', css: '.long{color:red}.gone{}' } as const
  const own = { ...ids, components: ['clong00001'], frames: ['framelong1'], page: 'page-long' }
  const create = () => runCanvasWrite(canvasId, { type: 'create-component', from, actor: agent, ids: own })
  const { changed, component } = await create()
  expect(changed).toEqual([])
  expect(component).toMatchObject({ id: 'clong00001', mainFrameId: 'framelong1' })
  expect(actions.peekComponentIssues('framelong1')).toMatchObject([{ code: 'css_not_kept' }])
  expect(store.getFrame('framelong1')!.pageId).toBe('page-long')
  expect(jobsRun()).toEqual(['componentFromHtml'])
  /* someone else's component made the page while the worker had this one */
  actions.deleteFrame('framelong1', user)
  newCanvas()
  const small = { name: 'Small', html: '<b>Small</b>' }
  meanwhile(() => createComponentFromHtml(canvasId, small, user, { page: 'page-first' }))
  await create()
  expect(store.getFrame('framelong1')!.pageId).toBe('page-first')
})

it('makes many at once, each after the ones it may use, beside other writes of the canvas', async () => {
  const create = (at: number) =>
    runCanvasWrite(canvasId, {
      type: 'create-component',
      from: {
        kind: 'html',
        name: `Part ${at}`,
        html: `<b>${at ? '<doop-use component="Part 0"></doop-use>' : 'First'}</b>`,
      },
      actor: agent,
    })
  const place = (frame: Frame) =>
    runCanvasWrite(canvasId, {
      type: 'insert-instance',
      input: { frameId: frame.id, component: 'Part 0' },
      actor: user,
    })
  const main = store.getFrame((await create(0)).component.mainFrameId!)!
  const frames = Array.from({ length: 8 }, () => screen('<p>Text</p>'))
  /* before them, in between and after, with the frame of a main that one of them changes */
  await Promise.all([
    ...frames.slice(0, 4).map(place),
    ...Array.from({ length: 12 }, (_, at) => create(at + 1)),
    place(main).catch(() => {}),
    runCanvasWrite(canvasId, {
      type: 'update-component',
      component: 'Part 0',
      input: { find: 'First', replace: 'Second' },
      actor: agent,
    }),
    ...frames.slice(4).map(place),
    runCanvasWrite(canvasId, { type: 'delete-component', component: 'Part 1', actor: agent }),
  ])
  await propagation.whenIdle()
  const left = store.getComponents(canvasId)
  expect(left.filter((def) => def.template.includes('<doop-use'))).toHaveLength(12)
  expect(left.filter((def) => def.deletedAt).map((def) => def.name)).toEqual(['Part 1'])
  for (const frame of frames) expect(frame.html).toContain('Second')
  /* nothing was worked out twice */
  expect(jobsRun().filter((job) => job === 'componentFromHtml')).toHaveLength(13)
})

it('gives a component a new main when its frame is deleted while the worker had it', async () => {
  const frame = screen()
  await make(frame)
  meanwhile(() => actions.deleteFrame(frame.id, user))
  const { component } = await update({ css: '.card{color:blue}' })
  expect(component.mainFrameId).not.toBe(frame.id)
  expect(store.getFrame(component.mainFrameId!)!.html).toContain('color:blue')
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

it('makes one of the element that was in that place when it was sent, whatever else is in line', async () => {
  const frame = screen('<!doctype html><html><head></head><body><div><h2>Title</h2></div></body></html>')
  const other = runCanvasWrite(canvasId, {
    type: 'create-component',
    from: { kind: 'html', name: 'Other', html: '<b>Other</b>' },
    actor: agent,
  })
  const picked = runCanvasWrite(canvasId, {
    type: 'create-component',
    from: { kind: 'element', name: 'Card', frameId: frame.id, element: 'body > div:nth-of-type(1)' },
    actor: user,
  })
  const saved = runCanvasWrite(canvasId, {
    type: 'write-frame',
    frameId: frame.id,
    patch: { html: frame.html.replace('<body>', '<body><div>First</div>') },
    actor: user,
  })
  const [, { component }] = await Promise.all([other, picked, saved])
  expect(component.template).toContain('Title')
  expect(frame.html).toContain('<div>First</div>')
})

it('changes a component and brings it back, also when its main is gone', async () => {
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
  deleteComponent(canvasId, 'Card', user)
  actions.deleteFrame(component.mainFrameId!, user)
  await undelete()
  expect(jobsRun()).toEqual([
    'componentFromHtml',
    'updateComponent',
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

it('is refused with nothing written', async () => {
  const frame = screen()
  await make(frame)
  const { html, updatedAt } = frame
  await expect(make(frame)).rejects.toThrow(ComponentError)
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

it('is told to come back when the canvas keeps changing under it', async () => {
  const frame = screen()
  await make(frame)
  meanwhile(() => actions.updateFrame(frame.id, { html: frame.html.replace('text', 'texts') }, user), Infinity)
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
