import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Anthropic from '@anthropic-ai/sdk'
import type { AgentTask } from '../shared/types.ts'
import type { LocalHarnessRequest } from '../server/models/localAgentRuns.ts'
import type { LocalAgentResult } from '../shared/localAgent.ts'
import type { AgentTurnRequest } from '../server/models/agentModel.ts'
import { storeTasks } from './support/persistStandIn.ts'

/* What a resident run has to look at before it may finish (server/agents/changeChecks.ts), on the
   API path and on the Claude Plan's desktop harness, which learns it from tool results. */
const mocks = vi.hoisted(() => ({ pickModel: vi.fn() }))

/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/agents/agentFeedback.ts', () => ({ recordAgentFeedback: async () => ({ ok: true, id: 'report' }) }))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/models/agentModel.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/models/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const resident = await import('../server/agents/resident.ts')
const screenshot = await import('../server/render/screenshot.ts')
const website = await import('../server/agents/website.ts')
const { WebsiteCaptureUnavailableError } = await import('../server/imports/websiteAccess.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { stillToCheck } = await import('../server/agents/changeChecks.ts')
const { instancesIn } = await import('../server/canvas/components/componentActions.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

type RunState = Parameters<typeof resident.execTool>[3]

const OWNER = 'ann'
const STILL_TO_CHECK = 'Still to check before you finish'
const ALL_CHECKED = 'Everything this run changed has been checked'
const REMINDER = 'You have not visually verified'
const actor = () => actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' })
const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

const runState = (vision = true) => resident.newRunState({ vision })

let calls = 0
const call = (name: string, input: Record<string, unknown>): Anthropic.ToolUseBlockParam => ({
  type: 'tool_use',
  id: `t${++calls}`,
  name,
  input,
})

function text(result: Anthropic.ToolResultBlockParam): string {
  const content = result.content
  if (typeof content === 'string') return content
  return (content ?? []).map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
}

let canvasId: string
let mainFrameId: string
let poolId: string
let bookedId: string
let notesId: string
let hoursId: string

/** One tool call of a run, its result as text, failing the test on a tool error. */
async function exec(state: RunState, name: string, input: Record<string, unknown>, onCanvas = canvasId) {
  const result = await resident.execTool(call(name, input), onCanvas, actor(), state)
  expect(result.is_error, text(result)).toBeUndefined()
  return text(result)
}
const pending = (state: RunState) => resident.uncheckedChanges(state, canvasId)
const squareCorners = () =>
  call('update_component', { component: 'Button', css: '.btn { border-radius: 0; background: #111; color: #fff }' })
const shot = (frameId: string) => call('screenshot_frame', { frame_id: frameId })
const editNotes = () => call('edit_frame_html', { frame_id: notesId, old_str: 'Lanes', new_str: 'Pools' })
const buttonOwed = [expect.objectContaining({ component: expect.objectContaining({ name: 'Button' }) })]

/* A Button component on two screens, as in the playtest, and two plain frames. */
beforeEach(async () => {
  actions.wire(
    () => {},
    () => {},
  )
  mocks.pickModel.mockReset()
  vi.spyOn(screenshot, 'renderFrame').mockResolvedValue(Buffer.from('image'))
  canvasId = store.createCanvas('checks', OWNER).id
  const created = await exec(runState(), 'create_component', {
    name: 'Button',
    html: '<a class="btn"><span data-doop-prop="label">Book</span></a>',
    css: '.btn { border-radius: 999px; background: #111; color: #fff }',
  })
  mainFrameId = JSON.parse(created.split('\n')[0]!).main_frame_id
  const screen = (name: string, body: string) =>
    actions.createFrame(canvasId, { name, width: 390, height: 844, html: page(body), x: 0, y: 0 }, actor())!.id
  poolId = screen('Pool – pick a slot', '<doop-use component="Button" label="Book"></doop-use>')
  bookedId = screen(
    'Booked',
    '<doop-use component="Button" label="Add"></doop-use><doop-use component="Button"></doop-use>',
  )
  notesId = screen('Notes', '<h1>Lanes</h1>')
  hoursId = screen('Hours', '<p>Open late</p>')
  await propagation.whenIdle()
})

afterEach(() => {
  vi.restoreAllMocks()
})

it('checks the capture delay before rendering a frame for the agent', async () => {
  const state = runState()
  const invalid = await resident.execTool(
    call('screenshot_frame', { frame_id: notesId, delay_ms: -1 }),
    canvasId,
    actor(),
    state,
  )
  expect(invalid.is_error).toBe(true)
  expect(screenshot.renderFrame).not.toHaveBeenCalled()
  await exec(state, 'screenshot_frame', { frame_id: notesId, delay_ms: 1500 })
  expect(screenshot.renderFrame).toHaveBeenCalledWith(
    expect.objectContaining({ id: notesId }),
    1,
    expect.objectContaining({ delayMs: 1500 }),
  )
})

it('lets the resident request a fresh screenshot without finishing animations', async () => {
  const state = runState()
  await exec(state, 'screenshot_frame', { frame_id: bookedId })
  await exec(state, 'screenshot_frame', { frame_id: bookedId, finish_animations: false })
  expect(vi.mocked(screenshot.renderFrame).mock.calls.map(([, , opts]) => opts?.finishAnimations)).toEqual([
    true,
    false,
  ])
})

it('reads agent instance IDs and one binding, refusing a mixed property edit without detaching', async () => {
  const state = runState()
  const read = async (inspect_instances: object) =>
    JSON.parse((await exec(state, 'get_frame_html', { frame_id: bookedId, inspect_instances })).split('\n')[0]!) as {
      instances: { instance_id: string }[]
      binding: unknown
    }
  const { instances } = await read({})
  expect(instances).toHaveLength(2)
  const instance_id = instances[1]!.instance_id
  expect(instance_id).not.toBe(instances[0]!.instance_id)
  const { binding } = await read({ instance_id, property: 'label' })
  expect(binding).toMatchObject({ instance_id, assignment: null, value: 'Book' })
  const mixed = call('update_instances', {
    frame_id: bookedId,
    instances: [{ instance_id, detach: true, property_edit: { binding, next: 'New' } }],
  })
  const result = await resident.execTool(mixed, canvasId, actor(), state)
  expect(result.is_error).toBe(true)
  expect(text(result)).toContain('alone')
  expect((await read({})).instances).toEqual(instances)
})

it('distinguishes component markers from text and URLs when inspecting a property', async () => {
  const { inspectFrameInstances } = await import('../server/canvas/frames/frameRead.ts')
  const frame = store.getFrame(bookedId)!
  const instance_id = instancesIn(frame)[0]!.instance_id
  const inspect = (html: string) => inspectFrameInstances({ ...frame, html }, { instance_id, property: 'label' })
  for (const marker of ['data-doop-component', 'data-doop-overrides', 'data-doop-lost-use']) {
    const value = 'Try ' + marker + '=here'
    const label = frame.html.replace('>Add<', '>' + value + '<').replace('&quot;Add&quot;', '&quot;' + value + '&quot;')
    expect(label).not.toBe(frame.html)
    expect(await inspect(label)).toMatchObject({ binding: { instance_id, value } })
    expect(await inspect(frame.html + '<a href="/?' + marker + '=foo">Demo</a>')).toMatchObject({
      binding: { instance_id },
    })
    expect(await inspect(frame.html + '<template>' + value + '</template>')).toMatchObject({ binding: { instance_id } })
  }
  for (const marker of ['data-doop-overrides', 'data-doop-lost-use']) {
    const real = '<p ' + marker + ' = "real">Example</p>'
    expect((await inspect(frame.html + real)).error).toBeTruthy()
    expect((await inspect(frame.html + '<template><template>' + real + '</template></template>')).error).toBeTruthy()
  }
  const inert = frame.html + '<template><p data-doop-instance="other" data-doop-id="abc123"></p></template>'
  expect((await inspect(inert)).error).toBeTruthy()
  expect(await inspectFrameInstances({ ...frame, html: inert }, {})).toEqual(await inspectFrameInstances(frame, {}))
})

it('allows property inspection beside a main but refuses a placement inside it', async () => {
  const { inspectFrameInstances } = await import('../server/canvas/frames/frameRead.ts')
  const frame = store.getFrame(bookedId)!
  const { instance_id, component_id } = instancesIn(frame)[0]!
  const inspect = (html: string) => inspectFrameInstances({ ...frame, html }, { instance_id, property: 'label' })
  const main = `<section data-doop-component="${component_id}">Book</section>`
  for (const sibling of [main, '<template><template>' + main + '</template></template>']) {
    expect(await inspect(frame.html.replace('</body>', sibling + '</body>'))).toMatchObject({
      binding: { instance_id, value: 'Add' },
    })
  }
  const inside = frame.html
    .replace('<body>', '<body><section data-doop-component="owner">')
    .replace('</body>', '</section></body>')
  expect(await inspect(inside)).toMatchObject({ error: 'Edit this placement through its main.' })
})

it('requires one screenshot on the first acknowledged retry, even after a lost reply', async () => {
  const writes = await import('../server/canvas/canvasWrites.ts')
  const save = vi
    .spyOn(writes, 'runPropertyWrite')
    .mockResolvedValueOnce({ kind: 'pending' })
    .mockResolvedValue({ kind: 'repeated', changed: true, version: 2 })
  const state = resident.newRunState({ requesterId: OWNER, vision: true })
  const instance_id = instancesIn(store.getFrame(poolId)!)[0]!.instance_id
  const inspected = await exec(state, 'get_frame_html', {
    frame_id: poolId,
    inspect_instances: { instance_id, property: 'label' },
  })
  const { binding } = JSON.parse(inspected.split('\n')[0]!)
  const input = { frame_id: poolId, instances: [{ instance_id, property_edit: { binding, next: 'New' } }] }
  const first = await resident.execTool(call('update_instances', input), canvasId, actor(), state)
  expect(first.is_error).toBe(true)
  expect(text(first)).toContain('Save pending')
  expect(state.frameWrites).toBe(0)
  await exec(state, 'update_instances', input)
  expect(pending(state)).toEqual([expect.objectContaining({ frameIds: [poolId] })])
  await resident.execTool(shot(poolId), canvasId, actor(), state)
  await exec(state, 'update_instances', input)
  expect(pending(state)).toEqual([])
  expect(state.frameWrites).toBe(1)
  expect(save).toHaveBeenCalledTimes(3)
  expect(save.mock.calls[0]![3]).toBe(OWNER)
})

describe('what a run still has to check', () => {
  it('checks a component change with one look at any frame showing it', async () => {
    const state = runState()
    /* the result says what is left, so an agent with no reminder turn knows */
    const updated = await exec(state, 'update_component', squareCorners().input as Record<string, unknown>)
    expect(updated).toContain(STILL_TO_CHECK)
    expect(updated).toContain('component Button')
    /* the main and the other screen only follow the component: they were not edited */
    expect(await exec(state, 'screenshot_frame', { frame_id: bookedId })).toContain(ALL_CHECKED)
    expect(pending(state)).toEqual([])
    expect(resident.deliveredWork(state)).toBe(true)
  })

  it("counts the component's own preview as a look", async () => {
    const state = runState()
    await resident.execTool(squareCorners(), canvasId, actor(), state)
    await exec(state, 'screenshot_component', { component: 'Button' })
    expect(pending(state)).toEqual([])
  })

  it('asks for a new look after a later change, which a deletion does not excuse', async () => {
    const state = runState()
    await resident.execTool(squareCorners(), canvasId, actor(), state)
    await resident.execTool(shot(poolId), canvasId, actor(), state)
    expect(
      await exec(state, 'update_component', { component: 'Button', css: '.btn { border-radius: 4px }' }),
    ).toContain(STILL_TO_CHECK)
    /* the deletion keeps the look that change gave */
    await exec(state, 'delete_component', { component: 'Button' })
    expect(pending(state)).toEqual(buttonOwed)
  })

  it('still asks for a look at a frame the run wrote itself', async () => {
    const state = runState()
    await resident.execTool(squareCorners(), canvasId, actor(), state)
    const instanceId = instancesIn(store.getFrame(poolId)!)[0]?.instance_id
    expect(instanceId).toBeDefined()
    await exec(state, 'update_instances', { frame_id: poolId, instances: [{ instance_id: instanceId, props: {} }] })
    /* the main shows the component change, not the screen that was written */
    await resident.execTool(shot(mainFrameId), canvasId, actor(), state)
    expect(pending(state)).toEqual([expect.objectContaining({ frameIds: [poolId] })])
  })

  it('does not count a look at a frame that no longer uses the component', async () => {
    const state = runState()
    await resident.execTool(squareCorners(), canvasId, actor(), state)
    await exec(state, 'set_frame_html', {
      frame_id: poolId,
      html: page('<h1>No slots today</h1><p>Come back tomorrow.</p>'),
    })
    await resident.execTool(shot(poolId), canvasId, actor(), state)
    expect(pending(state)).toEqual(buttonOwed)
  })

  it('lets go of a frame deleted later in the run', async () => {
    const state = runState()
    await resident.execTool(editNotes(), canvasId, actor(), state)
    expect(pending(state)).toHaveLength(1)
    actions.deleteFrame(notesId, actor())
    expect(pending(state)).toEqual([])
  })

  it('takes a deletion as work with nothing to look at, and a repeated import as no work', async () => {
    const deleted = runState()
    await exec(deleted, 'delete_component', { component: 'Button' })
    expect([resident.deliveredWork(deleted), pending(deleted)]).toEqual([true, []])

    const source = store.createCanvas('kit', OWNER).id
    await exec(runState(), 'create_component', { name: 'Badge', html: '<span>New</span>' }, source)
    const imported = async () => {
      const state = { ...runState(), requesterId: OWNER }
      await exec(state, 'import_component', { source_canvas_id: source, component: 'Badge' })
      return resident.deliveredWork(state)
    }
    expect(await imported()).toBe(true)
    expect(await imported()).toBe(false)
  })

  it('says nothing about checks to a model that cannot see, or after a call that changed nothing', async () => {
    const blind = await resident.execTool(squareCorners(), canvasId, actor(), runState(false))
    expect(text(blind)).not.toContain(STILL_TO_CHECK)
    const read = await exec(runState(), 'get_component', { component: 'Button' })
    expect(read).not.toContain(STILL_TO_CHECK)
    expect(read).not.toContain(ALL_CHECKED)
  })

  it('names a few of the frames showing a component, and counts the rest', () => {
    const line = stillToCheck(
      [{ frameIds: ['a'] }, { frameIds: ['m', 'b', 'c', 'd', 'e', 'f'], component: { id: 'c1', name: 'Button' } }],
      (id) => id.toUpperCase(),
    )
    expect(line).toBe(
      'Still to check before you finish: screenshot_frame "A" (a); component Button: screenshot_frame any one of "M" (m), "B" (b), "C" (c), "D" (d) (or 2 more using it), or screenshot_component.',
    )
  })
})

/* ---- whole runs ---- */

let cardCount = 0

/** Queue one card, run the resident on it, and answer the card once it settles. */
async function runCard(model: unknown, given: Partial<AgentTask> = {}, another = false): Promise<AgentTask> {
  const id = `card-${++cardCount}`
  const card: AgentTask = {
    id,
    agentName: '',
    color: '#000',
    status: 'make the button corners square',
    startedAt: 1000,
    queuedBy: 'Ann',
    queuedByUserId: OWNER,
    stage: 0,
    ...given,
  }
  storeTasks(canvasId, another ? [card, { ...card, id: `${id}-also`, status: 'Edit the notes' }] : [card])
  mocks.pickModel.mockResolvedValue(model)
  resident.onFeedback(canvasId)
  const settled = async () => (await persist.readTasks(canvasId)).find((t) => t.id === id)
  await vi.waitFor(
    async () => {
      const card = await settled()
      expect(card?.endedAt ?? card?.failedAt).toBeDefined()
    },
    { timeout: 5000 },
  )
  return (await settled())!
}

const LIMIT: LocalAgentResult = { success: false, text: 'Reached maximum number of turns (200)', limitReached: true }

it('looks up design resources on demand from both the CLI and API startup prompts', async () => {
  const canvas = store.getCanvas(canvasId)!
  const guide = '# Sheet spacing\nUse the footer inset from the approved spacing scale.'
  actions.setGuideline(canvasId, 'sheet-spacing', guide, actor())
  canvas.tokens = [{ name: '--sheet-inset', type: 'spacing', value: '12px', order: 0, updatedAt: 1, updatedBy: OWNER }]
  canvas.components![0]!.description = 'Shared pool booking button'

  const prompts: string[] = []
  const task = { status: 'Fix the padding', scope: { frameId: notesId, selector: '#sheet' } }
  await runCard(
    {
      provider: 'claude-local',
      label: 'Claude CLI',
      userId: OWNER,
      runHarness(req: LocalHarnessRequest) {
        prompts.push(req.system + req.prompt)
        return Promise.resolve({ success: false, text: 'End of test' })
      },
    },
    task,
  )
  await runCard(
    {
      provider: 'anthropic-key',
      label: 'Claude API',
      userId: OWNER,
      run(req: AgentTurnRequest) {
        prompts.push(JSON.stringify([req.system, req.messages[0]]))
        return Promise.resolve({ stop_reason: 'refusal', content: [] })
      },
    },
    task,
  )

  expect(prompts).toHaveLength(2)
  for (const prompt of prompts) {
    expect(prompt).toContain('#sheet')
    expect(prompt).toContain('list_guidelines')
    expect(prompt).not.toContain('approved spacing scale')
    expect(prompt).not.toContain('--sheet-inset')
    expect(prompt).not.toContain('Shared pool booking button')
    expect(prompt).not.toContain('Hosted fonts, which render')
  }
  const state = runState()
  expect(JSON.parse(await exec(state, 'list_guidelines', {})).guidelines).toEqual([
    expect.objectContaining({ name: 'sheet-spacing', summary: 'Sheet spacing' }),
  ])
  expect(await exec(state, 'get_guidelines', { name: 'Sheet-Spacing' })).toBe(guide)
  expect(await exec(state, 'get_tokens', { name_pattern: '--sheet-*' })).toContain('--sheet-inset')
  expect(await exec(state, 'list_components', { query: 'pool booking' })).toContain('Shared pool booking button')
  expect(JSON.parse(await exec(state, 'list_fonts', {})).webFonts.length).toBeGreaterThan(0)
})

describe('a run on the Claude Plan', () => {
  it('sends the same selected edit on a 10-frame and a 1,600-frame canvas', async () => {
    const canvas = store.getCanvas(canvasId)!
    const target = store.getFrame(notesId)!
    const unrelatedHtml = page('x'.repeat(65_000))
    const prompts: string[] = []
    for (const size of [10, 1600]) {
      while (canvas.frames.length < size) {
        const id = `unrelated-${canvas.frames.length}`
        canvas.frames.push({ ...target, id, name: id, html: unrelatedHtml })
      }
      await runCard(
        {
          provider: 'claude-local',
          label: 'Claude CLI',
          userId: OWNER,
          runHarness: (req: LocalHarnessRequest) => {
            expect(req.tools.map((tool) => tool.name)).toContain('list_frames')
            expect(req.prompt).toContain(notesId)
            expect(req.prompt).toContain('#sheet')
            expect(req.prompt).toContain(hoursId)
            prompts.push(req.system + '\n' + req.prompt)
            return Promise.resolve({ success: false, text: 'End of test' })
          },
        },
        { status: 'Fix the bottom padding', scope: { frameId: notesId, selector: '#sheet' }, attachments: [hoursId] },
      )
    }
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).not.toContain('unrelated-')
    expect(prompts[1]).toBe(prompts[0])
  })

  it.each([
    ['finishes a component change checked on one screen using it', () => [squareCorners(), shot(bookedId)], undefined],
    ['still fails a change nobody looked at', () => [editNotes()], /could not verify/],
    /* a later call means the screenshot's answer reached the model */
    [
      'takes a run stopped at its limit after its check was seen',
      () => [squareCorners(), shot(poolId), call('get_component', { component: 'Button' })],
      undefined,
      LIMIT,
    ],
    ['does not count a screenshot the limit cut off', () => [squareCorners(), shot(poolId)], /hit its limit/, LIMIT],
  ])('%s', async (_name, script, failure, result: LocalAgentResult = { success: true, text: 'Done.' }) => {
    const card = await runCard({
      provider: 'claude-local',
      label: 'Claude CLI (sonnet)',
      userId: OWNER,
      run: vi.fn(),
      runHarness: vi.fn(async (req: LocalHarnessRequest) => {
        for (const block of script()) await req.execute(block)
        return result
      }),
    })
    if (failure) expect(card.failureReason).toMatch(failure)
    else expect([card.failureReason, card.endedAt]).toEqual([undefined, expect.any(Number)])
  })
})

describe('a run through the API', () => {
  it('explains how to get a frame ID after a truncated edit without duplicating existing frames', async () => {
    const prompts: (Anthropic.MessageParam['content'] | undefined)[] = []
    await runCard({
      provider: 'anthropic-key',
      label: 'Claude (sonnet)',
      userId: OWNER,
      run: async (req: AgentTurnRequest) => {
        prompts.push(req.messages.at(-1)?.content)
        if (prompts.length === 1) return { stop_reason: 'tool_use', content: [editNotes()] }
        if (prompts.length === 2) return { stop_reason: 'max_tokens', content: [] }
        if (prompts.length === 3) return { stop_reason: 'tool_use', content: [shot(notesId)] }
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] }
      },
    })
    expect(prompts[2]).toMatch(/create_frame.*returned frame ID.*begin_frame_rewrite/)
    expect(prompts[2]).toContain('existing frame ID')
  })

  /** A model whose turns are `turns` in order (no tools: it finishes), and the reminders it was sent. */
  async function runApi(turns: (() => Anthropic.ToolUseBlockParam[])[]) {
    let turn = 0
    const reminders: string[] = []
    const card = await runCard({
      provider: 'anthropic-key',
      label: 'Claude (sonnet)',
      userId: OWNER,
      run: vi.fn(async (req: AgentTurnRequest) => {
        const last = req.messages[req.messages.length - 1]
        if (typeof last?.content === 'string' && last.content.includes(REMINDER)) reminders.push(last.content)
        const blocks = turns[turn++]?.() ?? []
        return {
          stop_reason: blocks.length ? 'tool_use' : 'end_turn',
          content: blocks.length ? blocks : [{ type: 'text', text: 'Done.' }],
        }
      }),
    })
    return { card, reminders }
  }

  it.each([
    [
      'another frame',
      () => call('edit_frame_html', { frame_id: hoursId, old_str: 'Open late', new_str: 'Open till ten' }),
      () => hoursId,
    ],
    [
      'the frame it had just checked',
      () => call('edit_frame_html', { frame_id: notesId, old_str: 'Pools', new_str: 'Pools near you' }),
      () => notesId,
    ],
  ])('is reminded again when its fix-up changes %s', async (_what, fixUp, checked) => {
    const { card, reminders } = await runApi([
      () => [editNotes()],
      () => [],
      () => [shot(notesId), fixUp()],
      () => [],
      () => [shot(checked())],
    ])
    expect(reminders).toHaveLength(2)
    expect(card.endedAt).toBeDefined()
  })

  it('names a component change in the reminder, and fails a run that never looks', async () => {
    const { card, reminders } = await runApi([() => [squareCorners()]])
    /* a few reminders, then the safety check stands */
    expect(reminders).toHaveLength(3)
    expect(reminders[0]).toContain('component Button')
    expect(card.failureReason).toMatch(/could not verify/)
  })
})

describe('finishing a card', () => {
  const unreachable = () => call('view_website', { url: 'https://unreachable.example' })
  const WEBSITE = /The website returned HTTP 404\. .*attach screenshots/
  beforeEach(() => {
    vi.spyOn(website, 'viewWebsite').mockRejectedValue(
      new WebsiteCaptureUnavailableError('The website returned HTTP 404'),
    )
  })

  /** A Claude Plan run making `steps` in order (a call, or something done beside the run);
   *  the card and every call's result. */
  async function onPlan(
    steps: (Anthropic.ToolUseBlockParam | (() => Promise<unknown>))[],
    given?: Partial<AgentTask>,
    reply = 'Done.',
  ) {
    const results: Anthropic.ToolResultBlockParam[] = []
    let prompt = ''
    const card = await runCard(
      {
        provider: 'claude-local',
        label: 'Claude CLI (sonnet)',
        userId: OWNER,
        run: vi.fn(),
        runHarness: vi.fn(async (req: LocalHarnessRequest) => {
          prompt = req.prompt
          for (const step of steps)
            if (typeof step === 'function') await step()
            else results.push(await req.execute(step))
          return { success: true, text: reply }
        }),
      },
      given,
    )
    return { card, results, prompt }
  }

  /** An API run making one turn of each of `turns`, then finishing; the card, every call's
   *  result and every nudge the run sent the model. */
  async function onApi(turns: Anthropic.ToolUseBlockParam[][], given: Partial<AgentTask> = {}, another = false) {
    const results: Anthropic.ToolResultBlockParam[] = []
    const nudges: string[] = []
    let turn = 0
    const model = {
      provider: 'anthropic-key',
      label: 'Claude (sonnet)',
      userId: OWNER,
      run: vi.fn(async (req: AgentTurnRequest) => {
        const last = req.messages[req.messages.length - 1]
        if (typeof last?.content === 'string') nudges.push(last.content)
        else if (turn > 0)
          for (const block of last?.content ?? []) if (block.type === 'tool_result') results.push(block)
        const blocks = turns[turn++] ?? []
        return {
          stop_reason: blocks.length ? 'tool_use' : 'end_turn',
          content: blocks.length ? blocks : [{ type: 'text', text: 'Done.' }],
        }
      }),
    }
    const card = await runCard(model, given, another)
    return { card, results, prompt: nudges[0], nudges: nudges.slice(1) }
  }

  const noChange = (answer = 'The labels are easy to read.') =>
    call('finish_without_changes', { reason: 'review', answer })

  it('puts the completion instruction beside the request only when the tool is available', async () => {
    const review = { status: 'Please review this design.' }
    expect((await onPlan([noChange()], review)).prompt).toContain('finish_without_changes')
    expect((await onApi([[noChange()]], review)).prompt).toContain('finish_without_changes')
    expect((await onApi([], review, true)).prompt).not.toContain('finish_without_changes')
  })

  it('can report a problem to Doop during a review without losing the answer', async () => {
    const { card, results } = await onPlan(
      [
        call('report_issue', { category: 'bug', message: 'A preview was missing.' }),
        call('share_feedback', { category: 'idea', message: 'Show a placeholder.' }),
        noChange(),
      ],
      { status: 'Review only' },
    )
    expect(results.map((result) => !!result.is_error)).toEqual([false, false, false])
    expect(card.endedAt).toBeDefined()
  })

  it('targets the selected section, counts its edit as delivery and allows a read-only review', async () => {
    const page = store.getCanvas(canvasId)!.pages![0]!
    page.sections = [{ id: 'flow', name: 'Checkout', x: 0, y: 0, width: 600, height: 900 }]
    const scope = { pageId: page.id, sectionId: 'flow' }
    const update = call('update_section', { pageId: page.id, section_id: 'flow', name: 'Payment' })
    const edit = await onApi([[update]], { status: 'Rename this to Payment', scope })
    expect(edit.prompt).toContain(JSON.stringify({ section_id: scope.sectionId, pageId: page.id }))
    expect(edit.card.endedAt).toBeDefined()
    expect(edit.nudges).toEqual([])
    const review = await onPlan([call('list_sections', {}), noChange('Payment')], {
      status: 'What is its name?',
      scope,
    })
    expect(review.prompt).toContain('Payment')
    expect(review.card.reply).toBe('Payment')
  })

  it('accepts a scoped review after looking, with no push to edit', async () => {
    const { card, results, nudges } = await onApi([[shot(notesId)], [noChange()]], {
      status: 'Review only. Do not edit.',
      scope: { frameId: notesId },
    })
    expect(results.map((result) => !!result.is_error)).toEqual([false, false])
    expect(nudges).toEqual([])
    expect(card.endedAt).toBeDefined()
    expect(card.reply).toBe('The labels are easy to read.')
  })

  it('uses the acknowledgement even when the desktop supplies a fallback closing message', async () => {
    const { card } = await onPlan(
      [call('finish_without_changes', { reason: 'stop', answer: 'Paused.' })],
      { status: '先暂停吧' },
      'OpenCode finished without a closing message.',
    )
    expect(card.endedAt).toBeDefined()
    expect(card.reply).toBe('Paused.')
  })

  it('requires an actual answer and a valid reason', async () => {
    const silent = await onPlan(
      [noChange(' ')],
      { status: 'Review only' },
      'OpenCode finished without a closing message.',
    )
    expect(silent.card.failureReason).toMatch(/without changing/)
    const invalid = await onPlan([call('finish_without_changes', { reason: 'edit_failed', answer: 'Done.' })])
    expect(invalid.results[0]?.is_error).toBe(true)
    expect(invalid.card.failureReason).toMatch(/without changing/)
  })

  it('keeps closing tool tags out of the reply and rejects tags alone', async () => {
    const tags = '</answer>\n</invoke>'
    const review = { status: 'Review only' }
    const { card } = await onPlan([noChange('Try a clearer label. ' + tags)], review)
    expect(card.reply).toBe('Try a clearer label.')
    expect((await onPlan([noChange(tags)], review)).card.failureReason).toMatch(/without changing/)
  })

  it('can recover when the first reply omitted the tool', async () => {
    const { card, nudges } = await onApi([[], [noChange()]], { status: 'Any suggestions?' })
    expect(nudges[0]).toContain('finish_without_changes')
    expect(card.endedAt).toBeDefined()
  })

  it('still rejects a claim of work without a change or an explicit answer-only result', async () => {
    const { card, nudges } = await onApi([])
    expect(nudges).toHaveLength(1)
    expect(card.failureReason).toMatch(/without changing/)
  })

  it('does not let a review excuse a second queued request', async () => {
    const { card, results } = await onApi([[noChange()]], { status: 'Review only' }, true)
    expect(results[0]?.is_error).toBe(true)
    expect(card.failureReason).toMatch(/without changing/)
  })

  it('rejects a failed edit followed by a no-change claim', async () => {
    const { card, results } = await onPlan([
      call('edit_frame_html', { frame_id: notesId, old_str: 'missing', new_str: 'Pools' }),
      noChange(),
    ])
    expect(results.map((result) => !!result.is_error)).toEqual([true, true])
    expect(card.failureReason).toMatch(/without changing/)
  })

  it('does not excuse an unchecked edit or let an edit follow a no-change result', async () => {
    const { card, results } = await onPlan([editNotes(), noChange()])
    expect(results[1]?.is_error).toBe(true)
    expect(card.failureReason).toMatch(/could not verify/)
    const later = await onPlan([noChange(), squareCorners()], { status: 'Review only' })
    expect(later.results.map((result) => !!result.is_error)).toEqual([false, true])
  })

  /* A website the run could not reach fails that one call, never the calls after it: the run
     carries on and is judged by its work. One that stops there to ask for screenshots, as the
     error tells it to, fails with the website's words and is not pushed to make the change. */
  it('fails only that call on the Claude Plan, and the work after it lands', async () => {
    const { card, results } = await onPlan([unreachable(), editNotes(), shot(notesId)])
    expect(results.map((result) => [!!result.is_error, text(result)])).toEqual([
      [true, expect.stringMatching(WEBSITE)],
      [false, expect.any(String)],
      [false, expect.any(String)],
    ])
    expect([card.failureReason, card.endedAt]).toEqual([undefined, expect.any(Number)])
  })

  it('fails only that call through the API, and the work after it lands', async () => {
    const { card, results } = await onApi([[unreachable()], [editNotes()], [shot(notesId)]])
    expect(results.map((result) => [!!result.is_error, text(result)])).toEqual([
      [true, expect.stringMatching(WEBSITE)],
      [false, expect.any(String)],
      [false, expect.any(String)],
    ])
    expect([card.failureReason, card.endedAt]).toEqual([undefined, expect.any(Number)])
  })

  it('fails a run that stops there with the website, on the Claude Plan', async () => {
    const { card } = await onPlan([unreachable()])
    expect(card.failureReason).toMatch(WEBSITE)
  })

  /* only the run's own work after it gets past it, a frame written again included */
  it.each([
    ['fails a run that stops there after checked work', () => [editNotes(), shot(notesId), unreachable()], WEBSITE],
    [
      'fails a run that stops there while someone else edits its frame',
      () => [
        editNotes(),
        shot(notesId),
        unreachable(),
        () => exec(runState(), 'edit_frame_html', { frame_id: notesId, old_str: 'Pools', new_str: 'Pools by Ben' }),
      ],
      WEBSITE,
    ],
    [
      'finishes a run that writes the same frame again after it',
      () => [
        editNotes(),
        unreachable(),
        call('edit_frame_html', { frame_id: notesId, old_str: 'Pools', new_str: 'Pools near you' }),
        shot(notesId),
      ],
      undefined,
    ],
  ])('%s', async (_name, steps, failure) => {
    const { card } = await onPlan(steps())
    if (failure) expect(card.failureReason).toMatch(failure)
    else expect([card.failureReason, card.endedAt]).toEqual([undefined, expect.any(Number)])
  })

  it('fails a run that stops there with the website through the API, without a push to change a frame', async () => {
    const { card, nudges } = await onApi([[unreachable()]])
    expect(nudges).toEqual([])
    expect(card.failureReason).toMatch(WEBSITE)
  })

  /* Brand Compliance reviews: its card asks for no change. Each website answers from its second visit. */
  it.each([
    ['finishes a read-only run that reaches the website on a later call', ['https://unreachable.example'], undefined],
    [
      'fails a read-only run that reaches one website of two',
      ['https://unreachable.example', 'https://acme.example'],
      WEBSITE,
    ],
  ])('%s', async (_name, sites, failure) => {
    const visited = new Set<string>()
    vi.mocked(website.viewWebsite).mockImplementation(async (url) => {
      if (visited.has(url))
        return {
          title: url,
          finalUrl: url,
          description: '',
          text: 'Acme',
          textTruncated: false,
          screenshot: Buffer.from('jpeg'),
          shotCropped: false,
          pageHeight: 800,
        }
      visited.add(url)
      throw new WebsiteCaptureUnavailableError('The website returned HTTP 404')
    })
    const view = (url: string) => call('view_website', { url })
    /* every website once, then the last one again */
    const { card, results } = await onPlan([...sites.map(view), view(sites[sites.length - 1]!)], {
      pipeline: ['brand'],
    })
    expect(results.map((result) => !!result.is_error)).toEqual([...sites.map(() => true), false])
    if (failure) expect(card.failureReason).toMatch(failure)
    else expect([card.failureReason, card.endedAt]).toEqual([undefined, expect.any(Number)])
  })
})
