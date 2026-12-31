import { expectText } from './support/expectText.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { connectPeer } from '../cli/doop/mcpPeer.ts'
import { CliError } from '../cli/doop/errors.ts'

afterEach(() => vi.unstubAllGlobals())

function fixture(selections: Record<string, unknown>) {
  const calls: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(expectText(init.body))
    const headers = new Headers(init.headers)
    const host = new URL(url).hostname
    calls.push([host, method, id, headers.get('MCP-Protocol-Version'), headers.get('Mcp-Session-Id')])
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result =
      method === 'initialize'
        ? selections[host]
        : method === 'tools/list'
          ? { tools: [{ name: 'read' }] }
          : { content: [{ type: 'text', text: 'ok' }] }
    if (method === 'initialize') expect(params.protocolVersion).toBe('2025-06-18')
    const message = {
      jsonrpc: '2.0',
      id,
      ...(result instanceof Error ? { error: { message: result.message } } : { result }),
    }
    if (host === 'desktop.invalid')
      return new Response('data: ' + JSON.stringify(message) + '\n\n', {
        headers: {
          'Content-Type': 'text/event-stream',
          ...(method === 'initialize' && { 'Mcp-Session-Id': 'desktop' }),
        },
      })
    return Response.json(message)
  })
  return calls
}

it('keeps the selected revision independent of sessions and other HTTP peers', async () => {
  const current = '2025-06-18'
  const older = '2025-03-26'
  const a = 'paper.invalid'
  const b = 'desktop.invalid'
  const calls = fixture({ [a]: { protocolVersion: current }, [b]: { protocolVersion: older } })
  const paper = await connectPeer('https://' + a, 'Paper')
  const desktop = await connectPeer('http://' + b, 'Desktop')
  expect(await paper.tools()).toEqual(['read'])
  expect(await desktop.tools()).toEqual(['read'])
  expect(await desktop.call('read', {})).toEqual(['ok'])
  expect(await paper.call('read', {})).toEqual(['ok'])
  paper.close()
  desktop.close()
  expect(calls).toEqual([
    [a, 'initialize', 1, null, null],
    [a, 'notifications/initialized', undefined, current, null],
    [b, 'initialize', 1, null, null],
    [b, 'notifications/initialized', undefined, older, 'desktop'],
    [a, 'tools/list', 3, current, null],
    [b, 'tools/list', 3, older, 'desktop'],
    [b, 'tools/call', 4, older, 'desktop'],
    [a, 'tools/call', 4, current, null],
  ])
})

it.each([
  [{}, 'missing MCP protocol version'],
  [{ protocolVersion: 42 }, 'missing MCP protocol version'],
  [{ protocolVersion: '2099-01-01' }, 'unsupported MCP protocol version'],
  [new Error('initialization refused'), 'initialization refused'],
] as const)('stops before notifying for %j', async (selection, message) => {
  const calls = fixture({ 'paper.invalid': selection })
  const peer = connectPeer('https://paper.invalid', 'Paper')
  await expect(peer).rejects.toBeInstanceOf(CliError)
  await expect(peer).rejects.toThrow(message)
  expect(calls).toHaveLength(1)
})
