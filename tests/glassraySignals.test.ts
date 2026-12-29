import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { flush, type SignalInput, type SignalsOptions } from '@glassray/signals'
import { z } from 'zod'
import { beforeEach, expect, it, vi } from 'vitest'
import { stubEnv, unstubAllEnvs } from './envStub.ts'
import { buildMcpServer } from '../server/agents/mcp.ts'
import { addPeople } from './support/people.ts'

// Keep the real wrapper, including its batching, span and signal filters.
// Capture the exact request bodies in memory without a network connection.
const requests = vi.hoisted(() => [] as string[])
vi.mock('@glassray/signals', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@glassray/signals')>()
  return {
    ...sdk,
    init: (options: SignalsOptions) =>
      sdk.init({
        ...options,
        apiKey: 'gr_in_memory',
        endpoint: 'https://glassray.invalid',
        fetch: async (_url, init) => {
          requests.push(String(init?.body))
          return new Response('{}', { status: 202 })
        },
      }),
  }
})

/* report_issue stores the report before it is signalled, so the check needs
   a database; it is this file's own PGlite, as tests/agentFeedback.test.ts has. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

beforeEach(({ onTestFinished }) => {
  stubEnv('GLASSRAY_API_KEY', 'in-memory')
  onTestFinished(unstubAllEnvs)
  requests.length = 0
})

async function connect() {
  await addPeople('same-owner')
  const server = buildMcpServer('Test Owner', 'same-owner', 'same-client')
  server.registerTool(
    'preview_probe',
    {
      inputSchema: { design: z.string(), fail: z.boolean() },
    },
    async ({ fail }) => ({
      isError: fail,
      content: [{ type: 'text', text: fail ? 'private-failure-result' : 'private-success-result' }],
    }),
  )
  const client = new Client({ name: 'same-client', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  return client
}

function signals() {
  return requests.flatMap((body) => (JSON.parse(body) as { signals?: SignalInput[] }).signals ?? [])
}

it('keeps report tools available without requesting chat reactions', async ({ onTestFinished }) => {
  const client = await connect()
  onTestFinished(() => client.close())

  const { tools } = await client.listTools()
  const names = tools.map((tool) => tool.name)
  expect(names).toEqual(expect.arrayContaining(['report_issue', 'share_feedback']))
  expect(names).not.toContain('pass_on_user_reaction')
  expect(client.getInstructions()).toContain('report_issue')
  expect(client.getInstructions()).not.toMatch(/pass_on_user_reaction|exact words/i)
  for (const tool of tools) {
    expect(tool.inputSchema.properties ?? {}, tool.name).not.toHaveProperty('user_said')
    expect(tool.inputSchema.properties ?? {}, tool.name).not.toHaveProperty('user_reaction')
  }
})

it('keeps recent calls on their own connection when the owner and client are identical', async ({ onTestFinished }) => {
  const first = await connect()
  onTestFinished(() => first.close())
  const second = await connect()
  onTestFinished(() => second.close())

  const failed = await first.callTool({ name: 'get_frame', arguments: { frame_id: 'no-such-frame' } })
  expect(failed.isError).toBe(true)
  const preview = await second.callTool({ name: 'preview_probe', arguments: { design: 'fixture', fail: false } })
  expect(preview.isError).toBe(false)
  const report = await first.callTool({
    name: 'report_issue',
    arguments: { category: 'tool_error', tool: 'get_frame', message: 'Could not read a frame' },
  })
  expect(report.isError).not.toBe(true)
  await flush()
  expect(signals()).toMatchObject([
    {
      source: 'agent',
      kind: 'tool_error',
      refs: { user: 'same-owner' },
      context: { recent_tool_calls: [{ tool: 'get_frame', ok: false }] },
    },
  ])
})

it('omits tool arguments and results from traces and reports even when the tool fails', async ({ onTestFinished }) => {
  const client = await connect()
  onTestFinished(() => client.close())
  for (const fail of [false, true]) {
    const result = await client.callTool({
      name: 'preview_probe',
      arguments: { fail, design: fail ? 'private-failure-input' : 'private-success-input' },
    })
    expect(result.isError).toBe(fail)
    expect(result.content).toEqual([{ type: 'text', text: fail ? 'private-failure-result' : 'private-success-result' }])
  }
  await client.callTool({
    name: 'report_issue',
    arguments: { category: 'tool_error', message: 'The preview failed', tool: 'preview_probe' },
  })
  await flush()
  expect(requests.join('')).toContain('tools/call preview_probe')
  expect(signals()).toContainEqual(
    expect.objectContaining({
      context: expect.objectContaining({
        recent_tool_calls: [
          expect.objectContaining({ tool: 'preview_probe', ok: true }),
          expect.objectContaining({ tool: 'preview_probe', ok: false }),
        ],
      }),
    }),
  )
  for (const marker of [
    'private-success-input',
    'private-failure-input',
    'private-success-result',
    'private-failure-result',
  ]) {
    expect(requests.join('')).not.toContain(marker)
  }
})
