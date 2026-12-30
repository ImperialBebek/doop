import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { execTool, newRunState } = await import('../server/agents/resident.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const actor = () => actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' })
let calls = 0
const call = (name: string, input: unknown) => ({ type: 'tool_use' as const, id: `t${++calls}`, name, input })
const html = '<!doctype html><html><body><h1>Pricing</h1></body></html>'

let canvasId: string
let frameId: string

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('tools', 'owner').id
  frameId = actions.createFrame(canvasId, { name: 'Home', width: 390, height: 844, html, x: 0, y: 0 }, actor())!.id
})

it('returns a provider failure to the agent', async ({ onTestFinished }) => {
  const imageGen = await import('../server/agents/imageGen.ts')
  const detail = 'Gemini did not generate an image'
  const generate = vi.spyOn(imageGen, 'generateImage').mockRejectedValue(new Error(detail))
  onTestFinished(() => generate.mockRestore())
  const result = await execTool(call('generate_image', { prompt: 'a tree' }), canvasId, actor(), newRunState())
  expect(result).toMatchObject({ is_error: true, content: detail })
})

it('refuses unknown tools and invalid parameters', async () => {
  const state = newRunState()
  expect((await execTool(call('unknown-tool', {}), canvasId, actor(), state)).is_error).toBe(true)
  expect((await execTool(call('set_status', { status: 'x'.repeat(141) }), canvasId, actor(), state)).is_error).toBe(
    true,
  )
})

it('an empty frame search answers the model with an error and a later search still works', async () => {
  const runState = newRunState()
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
})
