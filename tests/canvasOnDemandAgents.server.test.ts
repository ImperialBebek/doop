import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'
import { until } from './support/until.ts'

/* Canvases on demand, for agents: a canvas nothing uses leaves the server's memory, and an MCP call
   that names it, or names only one of its frames, reads it again (toolLoads.ts, store.openFrame).
   Its decisions are read from Postgres each time. canvasOnDemand.server.test.ts covers the
   routes and the sweep's own timing. */

let server: Server
let agent: McpClient
let canvas: Canvas
let frame: Frame

beforeAll(async () => {
  server = await startServer()
  const owner = await new Client(server).signUp('ondemand-agent@test.dev', 'On Demand')
  canvas = await (await owner.post('/api/canvases', { name: 'Agent canvas' })).json()
  frame = await (
    await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Card', html: '<p>kept card</p>' })
  ).json()
  const { secret } = (await (await owner.post('/api/agent-keys', { name: 'On demand' })).json()) as { secret: string }
  agent = new McpClient({ name: 'on-demand-agent', version: '1.0.0' })
  await agent.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', server.base), {
      requestInit: { headers: { Authorization: `Bearer ${secret}` } },
    }),
  )
}, 120_000)

afterAll(async () => {
  await agent?.close()
  await server?.stop()
})

/** canvases in the server's memory, as /healthz/store reports them */
async function inMemory(): Promise<number> {
  return ((await (await fetch(`${server.base}/healthz/store`)).json()) as { canvases: number }).canvases
}

/** The canvas leaves memory, the agent's presence on it with it; resolves with how many are left. */
async function dropped(): Promise<number> {
  await until(() => server.dropIdle(canvas.id), { interval: 50, what: 'the canvas to leave memory' })
  return inMemory()
}

/** A tool's text answer; throws on an error answer. */
async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const result = (await agent.callTool({ name, arguments: { ...args, agent_name: 'Tester' } })) as {
    isError?: boolean
    content: { type: string; text?: string }[]
  }
  const text = result.content.find((part) => part.type === 'text')?.text ?? ''
  if (result.isError) throw new Error(`${name}: ${text}`)
  return text
}

it('answers MCP calls on a dropped canvas, by its id and by a frame alone', async () => {
  expect(await call('save_decision', { canvas_id: canvas.id, decision: 'Keep the card corners round' })).toContain(
    'Saved to the canvas Memory',
  )
  await call('set_guidelines', { canvas_id: canvas.id, name: 'brand', markdown: '- Round corners' })
  const others = await dropped()

  /* listed without being opened: its style guides counted from the table */
  const listed = JSON.parse(await call('list_canvases', {})) as { id: string; guidelinesCount: number }[]
  expect(listed.find((entry) => entry.id === canvas.id)?.guidelinesCount).toBe(1)
  expect(await inMemory()).toBe(others)

  /* only the frame named: its canvas is found by the frame's row, and opened */
  expect(await call('get_frame', { frame_id: frame.id })).toContain('kept card')
  expect(await inMemory()).toBe(others + 1)

  /* its decisions are still there */
  expect(await call('save_decision', { canvas_id: canvas.id, decision: 'Keep the card corners round' })).toContain(
    'Already in Memory',
  )
}, 120_000)

it('edits the exact instance read after an option was retired, keeping its siblings across reloads', async () => {
  const canvas_id = canvas.id
  await call('create_component', {
    canvas_id,
    name: 'Button',
    html: '<button><span data-doop-prop="label">Start</span></button>',
    props: [{ name: 'tone', type: 'enum', options: ['solid', 'ghost'] }],
  })
  const frames: string[] = []
  for (const repeat of [0, 2000, 7500]) {
    const html = `<!doctype html><html><head></head><body>
      <doop-use component="Button" tone="ghost" label="First"></doop-use>
      <doop-use component="Button" tone="ghost" label="Second"></doop-use>
      <p>${'A sample paragraph. '.repeat(repeat)}</p></body></html>`
    const created = JSON.parse(await call('create_frame', { canvas_id, html, name: `Buttons ${repeat}` })) as {
      frame: { id: string }
    }
    frames.push(created.frame.id)
  }
  await dropped()
  await call('update_component', {
    canvas_id,
    component: 'Button',
    props: [
      { name: 'tone', type: 'enum', options: ['solid', 'light'] },
      { name: 'label', type: 'text' },
    ],
  })
  await dropped()

  async function tags(frame_id: string) {
    const { html } = JSON.parse(await call('get_frame', { frame_id })) as { html: string }
    return html.match(/<doop-use [^>]+><\/doop-use>/g) ?? []
  }

  for (const frame_id of frames) {
    const [first, second] = await tags(frame_id)
    expect(first).toContain('tone="ghost"')
    expect(second).toContain('tone="ghost"')
    const next = first!.replace('First', 'Next')
    await call('edit_frame_html', { frame_id, old_str: first, new_str: next })
    expect(await tags(frame_id)).toEqual([next, second])
  }
  await dropped()
  for (const frame_id of frames) {
    const [next, second] = await tags(frame_id)
    expect(next).toContain('label="Next" tone="ghost"')
    expect(second).toContain('label="Second" tone="ghost"')
    const light = next!.replace('ghost', 'light')
    await call('edit_frame_html', { frame_id, old_str: next, new_str: light })
    expect(await tags(frame_id)).toEqual([light, second])
  }
}, 120_000)
