import { beforeEach, expect, it, vi } from 'vitest'

/* These tests care about what a run tells Glassray, so persistence is stubbed
   and the signals are held in memory. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
const sent: Record<string, unknown>[] = []
vi.mock('@glassray/signals', () => ({
  init: () => {},
  flush: async () => {},
  signal: (input: Record<string, unknown>) => {
    sent.push(input)
  },
}))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { execTool, newRunState, RESIDENT_TOOL_NAMES } = await import('../server/agents/resident.ts')
const { ToolFailures } = await import('../server/agents/glassray.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const actor = () => actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' })
const run = () => ({
  ...newRunState(),
  signals: {
    feedbackCount: 2,
    failures: new ToolFailures(),
    searchMisses: new Set<string>(),
    corrections: new Set<number>(),
  },
})
let calls = 0
const call = (name: string, input: unknown) => ({ type: 'tool_use' as const, id: `t${++calls}`, name, input })
const html = '<!doctype html><html><body><h1>Pricing</h1></body></html>'

let canvasId: string
let frameId: string

beforeEach(() => {
  sent.length = 0
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('signals', 'owner').id
  frameId = actions.createFrame(canvasId, { name: 'Home', width: 390, height: 844, html, x: 0, y: 0 }, actor())!.id
})

it('a failed call sends nothing by itself: the run sends each distinct failure once', async () => {
  const runState = run()
  for (const id of ['nope-1', 'nope-2', 'nope-3']) {
    const result = await execTool(call('get_frame_html', { frame_id: id }), canvasId, actor(), runState)
    expect(result.is_error).toBe(true)
  }
  expect(sent).toHaveLength(0)
  runState.signals.failures.send({ canvasId, userId: 'u1' })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ source: 'agent', kind: 'tool_failure', tool: 'get_frame_html', value: 3 })
})

it('keeps a failed provider response with the agent and out of signals', async ({ onTestFinished }) => {
  const imageGen = await import('../server/agents/imageGen.ts')
  const detail = 'Gemini did not generate an image: private prompt echoed by provider'
  const generate = vi.spyOn(imageGen, 'generateImage').mockRejectedValue(new Error(detail))
  onTestFinished(() => {
    generate.mockRestore()
  })
  const runState = run()
  const result = await execTool(call('generate_image', { prompt: 'private prompt' }), canvasId, actor(), runState)
  expect(result).toMatchObject({ is_error: true, content: detail })
  runState.signals.failures.send({ canvasId })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ kind: 'tool_failure', tool: 'generate_image' })
  expect(JSON.stringify(sent)).not.toContain('private prompt')
})

it('does not send an unrecognized tool name as telemetry', async () => {
  const runState = run()
  const result = await execTool(call('private-unknown-tool', {}), canvasId, actor(), runState)
  expect(result.is_error).toBe(true)
  runState.signals.failures.send({ canvasId })
  expect(sent[0]).toMatchObject({ kind: 'tool_failure', tool: 'unknown' })
  expect(JSON.stringify(sent)).not.toContain('private-unknown-tool')
})

it('a call its parameters refused answers the model, and is not a failure, as over MCP', async () => {
  const runState = run()
  const refused = await execTool(call('set_status', { status: 'x'.repeat(141) }), canvasId, actor(), runState)
  expect(refused.is_error).toBe(true)
  runState.signals.failures.send({ canvasId })
  expect(sent).toHaveLength(0)
})

it('a search that finds nothing answers the model with an error, and is not a failure', async () => {
  const runState = run()
  const miss = await execTool(call('get_frame_html', { frame_id: frameId, query: 'tabs' }), canvasId, actor(), runState)
  expect(miss.is_error).toBe(true)
  expect(String(miss.content)).toContain('query not found in frame HTML: tabs')
  const hit = await execTool(
    call('get_frame_html', { frame_id: frameId, query: 'Pricing' }),
    canvasId,
    actor(),
    runState,
  )
  expect(hit.is_error).toBeUndefined()
  runState.signals.failures.send({ canvasId })
  expect(sent).toHaveLength(0)
})

it('mark_correction notes which replies say the work was wrong', async () => {
  const runState = run()
  runState.noChange = {}
  const noted = await execTool(call('mark_correction', { feedback: 2 }), canvasId, actor(), runState)
  expect(noted.is_error).toBeUndefined()
  expect(runState.noChange).toEqual({})
  expect([...runState.signals.corrections]).toEqual([2])
  for (const feedback of ['the second', 0, 1.5, 3]) {
    const bad = await execTool(call('mark_correction', { feedback }), canvasId, actor(), runState)
    expect(bad.is_error).toBe(true)
  }
  expect([...runState.signals.corrections]).toEqual([2])
})

it('does not offer or accept corrections when signals are disabled', async () => {
  expect(RESIDENT_TOOL_NAMES).not.toContain('mark_correction')
  const result = await execTool(call('mark_correction', { feedback: 1 }), canvasId, actor(), newRunState())
  expect(result.is_error).toBe(true)
})
