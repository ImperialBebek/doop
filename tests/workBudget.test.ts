import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

import { buildMcpServer } from '../server/agents/mcp.ts'
import { store } from '../server/canvas/store.ts'
import * as actions from '../server/canvas/actions.ts'
import * as propagation from '../server/canvas/frames/propagation.ts'
import { blankComponent } from '../server/canvas/components/components.ts'
import { parse, runOperation, usage, WorkBudgetError } from '../server/canvas/workBudget.ts'
import type { Actor } from '../shared/types.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import { updateComponent } from '../server/canvas/frames/frameComponents.ts'

const OWNER = 'owner-budget'
const actor = { name: 'Tester', kind: 'user', color: '#000', clientId: 'x' } as unknown as Actor

const doc = (body: string, css = '') =>
  `<!doctype html><html><head><style>${css}</style></head><body>${body}</body></html>`

const framed = (id: string) => store.getFrame(id)!.html
/* markup the engine has to read but that changes nothing: what makes a frame expensive */
const filler = (bytes: number) => `<p>${'lorem ipsum '.repeat(Math.ceil(bytes / 12))}</p>`

function setup(pages = 2) {
  const canvas = store.createCanvas('budget test', OWNER)
  const def = blankComponent({ name: 'Button', by: 'Tester' })
  store.saveComponent(canvas.id, def)
  const mainFrame = actions.createFrame(canvas.id, { name: 'Main', html: '' }, actor)!
  actions.updateFrame(
    mainFrame.id,
    {
      html: doc(
        `<button class="btn" ${DOOP_ATTR.component}="${def.id}"><span data-doop-prop="label">Buy</span></button>`,
        '.btn { padding: 8px }',
      ),
    },
    actor,
  )
  const frames = Array.from({ length: pages }, (_, index) => {
    const frame = actions.createFrame(canvas.id, { name: `Page ${index}`, html: '' }, actor)!
    actions.updateFrame(frame.id, { html: doc(`<doop-use component="Button" label="Go ${index}"></doop-use>`) }, actor)
    return frame
  })
  return { canvas, def, mainFrame, frames }
}

const snapshot = (canvasId: string) => ({
  frames: store.getCanvas(canvasId)!.frames.map((frame) => [frame.id, frame.html, frame.updatedAt]),
  components: [...store.getComponents(canvasId)],
})

afterEach(async () => {
  vi.restoreAllMocks()
  unstubAllEnvs()
  await propagation.whenIdle()
})

describe('the work budget', () => {
  it('leaves a normal edit alone, and far below the limit', async () => {
    const { mainFrame, frames } = setup()
    const spent = runOperation('PATCH /api/frames/main', undefined, () => {
      actions.updateFrame(mainFrame.id, { html: framed(mainFrame.id).replace('class="btn"', 'class="btn big"') }, actor)
      return usage()
    })
    /* a small frame costs a few of its own size to prepare: kilobytes against a 96 MB limit */
    expect(spent.parsedBytes).toBeGreaterThan(0)
    expect(spent.parsedBytes).toBeLessThan(64 * 1024)
    await propagation.whenIdle()
    expect(framed(frames[0]!.id)).toContain('btn big')
  })

  it('charges each operation on its own, and work outside one is never refused', () => {
    stubEnv('DOOP_WORK_BUDGET_PARSE_MB', '1')
    const big = doc(filler(700 * 1024))
    const once = () => runOperation('one', undefined, () => parse(big) && usage().parsedBytes)
    expect(once()).toBe(big.length)
    expect(once()).toBe(big.length)
    expect(() => runOperation('twice', undefined, () => [parse(big), parse(big)])).toThrow(WorkBudgetError)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => [parse(big), parse(big)]).not.toThrow()
    expect(logged).toHaveBeenCalledTimes(1)
  })

  it('refuses a request that goes over, naming it and its canvas, and writes nothing', () => {
    const { canvas, def, mainFrame } = setup()
    stubEnv('DOOP_WORK_BUDGET_PARSE_MB', '1')
    const before = snapshot(canvas.id)
    const saves = vi.spyOn(store, 'saveComponent')
    const frameWrites = vi.spyOn(store, 'keepFrame')
    /* a changed main in a frame big enough that preparing it parses more than the limit */
    const html = framed(mainFrame.id)
      .replace('class="btn"', 'class="btn big"')
      .replace('</body>', `${filler(300 * 1024)}</body>`)

    let refusal: unknown
    try {
      runOperation('PATCH /api/frames/main', undefined, () => actions.updateFrame(mainFrame.id, { html }, actor))
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(WorkBudgetError)
    const error = refusal as WorkBudgetError
    expect(error.operation).toBe('PATCH /api/frames/main')
    expect(error.canvasId).toBe(canvas.id)
    expect(error.message).toContain('PATCH /api/frames/main')
    expect(error.message).toContain(canvas.id)
    expect(error.message).toContain('Nothing was changed')

    /* the main had been folded into its definition before the budget ran out: that is undone */
    expect(saves.mock.calls.length).toBeGreaterThan(0)
    expect(frameWrites).not.toHaveBeenCalled()
    expect(snapshot(canvas.id)).toEqual(before)
    expect(store.getComponents(canvas.id).find((d) => d.id === def.id)).toBe(before.components[0])
    expect(propagation.pendingFrames(canvas.id)).toBe(0)
  })

  it('refuses a token rename whose restyle runs past its limit, and changes nothing', () => {
    const { canvas, frames } = setup(3)
    runOperation('mcp create_tokens', canvas.id, () =>
      actions.createTokens(canvas.id, [{ name: '--ink', type: 'color', value: '#111' }], actor),
    )
    for (const frame of frames)
      actions.updateFrame(
        frame.id,
        { html: framed(frame.id).replace('<body>', '<body style="color:var(--ink)">') },
        actor,
      )
    const before = snapshot(canvas.id)
    stubEnv('DOOP_WORK_BUDGET_RESTYLE_MS', '15')
    /* a clock on which every frame's restyle takes at least 10 ms: the pass goes over */
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10))

    let refusal: unknown
    try {
      runOperation('mcp set_tokens', canvas.id, () =>
        actions.setTokens(canvas.id, [{ name: '--ink', newName: '--text' }], actor),
      )
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(WorkBudgetError)
    const error = refusal as WorkBudgetError
    expect(error.reason).toBe('restyle')
    expect(error.message).toContain('Nothing was changed')
    expect(error.message).toContain('fewer tokens at a time')
    expect(snapshot(canvas.id)).toEqual(before)
    expect(store.getTokens(canvas.id).map((token) => token.name)).toEqual(['--ink'])
  })

  it('puts a component back when its update ran out part of the way', async () => {
    const { canvas, mainFrame } = setup()
    actions.updateFrame(
      mainFrame.id,
      { html: framed(mainFrame.id).replace('</body>', `${filler(400 * 1024)}</body>`) },
      actor,
    )
    const before = snapshot(canvas.id)
    stubEnv('DOOP_WORK_BUDGET_PARSE_MB', '1')
    await expect(
      runOperation('mcp update_component', canvas.id, () =>
        updateComponent(
          canvas.id,
          'Button',
          { name: 'Renamed', props: [{ name: 'tone', type: 'enum', options: ['a', 'b'] }] },
          actor,
        ),
      ),
    ).rejects.toThrow(WorkBudgetError)
    expect(snapshot(canvas.id)).toEqual(before)
  })

  it('skips a frame over budget in the queue, leaves it as it was and carries on', async () => {
    const { mainFrame, frames } = setup(3)
    const heavy = frames[1]!
    actions.updateFrame(heavy.id, { html: framed(heavy.id).replace('</body>', `${filler(600 * 1024)}</body>`) }, actor)
    await propagation.whenIdle()
    const before = framed(heavy.id)
    actions.updateFrame(mainFrame.id, { html: framed(mainFrame.id).replace('class="btn"', 'class="btn big"') }, actor)
    stubEnv('DOOP_WORK_BUDGET_PARSE_MB', '1')
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    await propagation.whenIdle()
    expect(framed(heavy.id)).toBe(before)
    expect(framed(frames[0]!.id)).toContain('btn big')
    expect(framed(frames[2]!.id)).toContain('btn big')
    expect(logged.mock.calls.some(([line]) => String(line).includes(`frame ${heavy.id} skipped`))).toBe(true)
  })

  it('reaches an agent as a tool error it can act on', async () => {
    const { canvas, mainFrame } = setup()
    const before = snapshot(canvas.id)
    stubEnv('DOOP_WORK_BUDGET_PARSE_MB', '1')
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await buildMcpServer('Owner', OWNER).connect(serverSide)
    const client = new Client({ name: 'budget-test', version: '0' })
    await client.connect(clientSide)
    const html = framed(mainFrame.id)
      .replace('class="btn"', 'class="btn big"')
      .replace('</body>', `${filler(400 * 1024)}</body>`)

    const response = (await client.callTool({
      name: 'set_frame_html',
      arguments: {
        frame_id: mainFrame.id,
        html,
        version: String(store.getFrame(mainFrame.id)!.updatedAt),
        agent_name: 'Tester',
      },
    })) as { content: { text?: string }[]; isError?: boolean }
    expect(response.isError).toBe(true)
    const text = response.content.map((block) => block.text ?? '').join('\n')
    expect(text).toContain('mcp set_frame_html')
    expect(text).toContain(canvas.id)
    expect(snapshot(canvas.id)).toEqual(before)
    await client.close()
  })
})
