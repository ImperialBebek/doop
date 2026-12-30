import { once } from 'node:events'
import { inspect } from 'node:util'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import * as keys from '../server/accounts/agentKeys.ts'
import * as auth from '../server/accounts/auth.ts'
import * as oauth from '../server/accounts/mcpOAuth.ts'
import * as imageGen from '../server/agents/imageGen.ts'
import { createApp, mountFallbacks } from '../server/app.ts'
import { store } from '../server/canvas/store.ts'
import { RetryLaterError } from '../server/lib/retryLater.ts'
import * as analytics from '../server/ops/analytics.ts'
import * as access from '../server/workspaces/access.ts'
import type { Canvas, Frame } from '../shared/types.ts'

let url: string
const edit = {
  jsonrpc: '2.0',
  id: 'private-rpc-id',
  method: 'tools/call',
  params: {
    name: 'edit_frame_html',
    arguments: { frame_id: 'private-frame', old_str: '<p>private-edit</p>', new_str: 'new', agent_name: 'Test' },
  },
}

beforeAll(async () => {
  const app = createApp((_req, _res, next) => next())
  mountFallbacks(app)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test server address')
  url = `http://127.0.0.1:${address.port}/mcp?token=private-query`
  return () => server[Symbol.asyncDispose]()
})

beforeEach(() => {
  vi.spyOn(keys, 'verifyAgentKey').mockResolvedValue({ userId: 'owner', keyId: 'test' })
  vi.spyOn(auth, 'isBanned').mockResolvedValue(false)
  vi.spyOn(auth, 'getUserName').mockResolvedValue('Owner')
  vi.spyOn(analytics, 'analyticsEnabled').mockReturnValue(true)
  vi.spyOn(analytics, 'capture').mockImplementation(() => {})
  vi.spyOn(analytics, 'captureThrottled').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  const output = [console.error, console.warn, analytics.capture, analytics.captureThrottled].map(
    (fn) => vi.mocked(fn).mock.calls,
  )
  vi.restoreAllMocks()
  expect(inspect(output, { depth: null })).not.toContain('private-')
})

function post(body: unknown = edit, options: { token?: string; signal?: AbortSignal; requestId?: string } = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${options.token ?? 'dpk_private-key'}`,
      'content-type': 'application/json',
      'x-railway-request-id': options.requestId ?? 'request-123',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: options.signal,
  })
}

function expectFailure(where: string, properties: Record<string, unknown> = {}) {
  expect(console.error).toHaveBeenCalledOnce()
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`[error] ${where} POST /mcp`), expect.any(Error))
  expect(analytics.capture).toHaveBeenCalledOnce()
  expect(analytics.capture).toHaveBeenCalledWith(
    'owner',
    '$exception',
    expect.objectContaining({
      where,
      request_id: 'request-123',
      tool: 'edit_frame_html',
      duration_ms: expect.any(Number),
      ...properties,
    }),
  )
}

it('reports a 500 swallowed inside the HTTP adapter', async () => {
  vi.spyOn(store, 'getFrame').mockReturnValue({ canvasId: 'cached' } as Frame)
  vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, 'handleRequest').mockRejectedValueOnce(
    new Error('private-error'),
  )
  const response = await post()
  expect(response.status).toBe(500)
  expect(response.headers.get('x-request-id')).toBe('request-123')
  expectFailure('mcp.http', { status: 500, canvas_id: 'cached' })
})

it('reports a thrown transport error only once even when the catch answers 500', async () => {
  vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockRejectedValueOnce(new Error('private-error'))
  const response = await post()
  expect(response.status).toBe(500)
  expect(await response.json()).toMatchObject({ error: { code: -32603 } })
  expectFailure('mcp.request', { status: 500 })
})

it('tracks a frame load failure on the resolved canvas even when the SDK answers 200', async () => {
  vi.spyOn(store, 'openFrame').mockResolvedValueOnce({ canvasId: 'board' } as Frame)
  vi.spyOn(store, 'open').mockRejectedValueOnce(new Error('private-database-error'))
  const response = await post()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ result: { isError: true } })
  expectFailure('mcp.load', { canvas_id: 'board' })
  expect(vi.mocked(analytics.capture).mock.calls[0]?.[2]).not.toHaveProperty('status')
  expect(console.warn).not.toHaveBeenCalled()
})

it('distinguishes a handler exception from a failure to load its target', async () => {
  const failure = new TypeError('private-edit\n    at /server/private-edit.ts:3:4', {
    cause: new Error('private-cause'),
  })
  failure.stack = `${failure}\n    at private-function (/private-root/server/agents/mcp/tools/frames.ts:270:9)`
  vi.spyOn(store, 'openFrame').mockResolvedValue(undefined)
  vi.spyOn(store, 'getFrame')
    .mockReturnValueOnce(undefined)
    .mockImplementation(() => {
      throw failure
    })
  const response = await post()
  expect(await response.json()).toMatchObject({ result: { isError: true } })
  expectFailure('mcp.tool', {
    $exception_list: [
      expect.objectContaining({
        type: 'TypeError',
        stacktrace: {
          type: 'raw',
          frames: [expect.objectContaining({ filename: 'server/agents/mcp/tools/frames.ts', lineno: 270 })],
        },
      }),
    ],
  })
  expect(console.warn).not.toHaveBeenCalled()
})

function imageCall(canvasId: string, prompt: string) {
  return {
    jsonrpc: '2.0',
    id: canvasId,
    method: 'tools/call',
    params: { name: 'generate_image', arguments: { canvas_id: canvasId, prompt, agent_name: 'Test' } },
  }
}

function allowImageCalls() {
  vi.spyOn(store, 'open').mockResolvedValue(undefined)
  vi.spyOn(store, 'getCanvas').mockImplementation((id) => ({ id }) as Canvas)
  vi.spyOn(access, 'canvasRole').mockResolvedValue('edit')
}

it('reports caught provider failures on the right call and keeps the tool reply intact', async () => {
  allowImageCalls()
  const failure = new Error('private-provider-detail')
  failure.stack = `${failure}\n    at provider (/app/server/agents/imageGen.ts:123:7)`
  vi.spyOn(imageGen, 'generateImage').mockImplementation(async (_user, { prompt }) => {
    await Promise.resolve()
    if (prompt === 'private-prompt') throw failure
    throw new RetryLaterError('private-retry')
  })
  const response = await post([imageCall('board-one', 'private-prompt'), imageCall('board-two', 'retry')])
  expect(response.status).toBe(200)
  expect(await response.json()).toContainEqual(
    expect.objectContaining({
      id: 'board-one',
      result: { isError: true, content: [{ type: 'text', text: 'Error: private-provider-detail' }] },
    }),
  )
  expectFailure('mcp.tool', { tool: 'generate_image', canvas_id: 'board-one' })
  expect(inspect(vi.mocked(analytics.capture).mock.calls, { depth: null })).toContain('server/agents/imageGen.ts')
  expect(console.warn).toHaveBeenCalledOnce()
  expect(console.warn).toHaveBeenCalledWith('[mcp] tool_error', expect.stringContaining('board-two'))
})

it('treats an invalid prompt as a refusal without sending a provider exception', async () => {
  allowImageCalls()
  const response = await post(imageCall('board', '  '))
  expect(await response.json()).toMatchObject({
    result: { isError: true, content: [{ text: 'Error: prompt must be a non-empty string' }] },
  })
  expect(console.warn).toHaveBeenCalledOnce()
  expect(analytics.capture).not.toHaveBeenCalled()
  expect(console.error).not.toHaveBeenCalled()
})

it('keeps validation errors, unknown tools and retryable refusals out of exception tracking', async () => {
  vi.spyOn(store, 'openFrame').mockRejectedValueOnce(new RetryLaterError('private-retry'))
  const invalid = { ...edit, id: 0, params: { name: 'edit_frame_html', arguments: {} } }
  const unknown = { ...edit, id: 2, params: { name: 'private-tool', arguments: {} } }
  const method = { jsonrpc: '2.0', id: 3, method: 'private-method' }
  const response = await post([unknown, edit, invalid, method])
  expect(response.status).toBe(200)
  expect(await response.json()).toHaveLength(4)
  expect(console.warn).toHaveBeenCalledTimes(4)
  expect(console.warn).toHaveBeenCalledWith('[mcp] rpc_error', expect.stringContaining('"rpcCode":-32601'))
  expect(console.warn).toHaveBeenCalledWith('[mcp] tool_error', expect.stringContaining('"tool":"unknown"'))
  expect(console.warn).toHaveBeenCalledWith('[mcp] tool_error', expect.stringContaining('"tool":"edit_frame_html"'))
  expect(console.error).not.toHaveBeenCalled()
  expect(analytics.capture).not.toHaveBeenCalled()
})

it('keeps the canvases of batched calls separate even when PostHog throttles a repeated failure', async () => {
  vi.spyOn(store, 'open').mockRejectedValue(new Error('private-query'))
  const calls = ['board-one', 'board-two'].map((canvas_id, id) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'get_canvas', arguments: { canvas_id } },
  }))
  expect(await (await post(calls)).json()).toHaveLength(2)
  expect(console.error).toHaveBeenCalledTimes(2)
  for (const canvas of ['board-one', 'board-two']) {
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`canvas=${canvas} request=request-123`),
      expect.any(Error),
    )
  }
  expect(analytics.capture).toHaveBeenCalledOnce()
  expect(console.warn).not.toHaveBeenCalled()
})

it('reports a failed credential lookup but keeps the challenge response', async () => {
  vi.spyOn(oauth, 'mcpGrant').mockRejectedValueOnce(new Error('private-token'))
  const response = await post(edit, { token: 'private-token' })
  expect(response.status).toBe(401)
  expect(analytics.capture).toHaveBeenCalledWith(
    'doop-server',
    '$exception',
    expect.objectContaining({ where: 'mcp.auth' }),
  )
  expect(console.warn).not.toHaveBeenCalled()
})

it('sanitizes an exception before transport setup in the Express error handler', async () => {
  vi.mocked(auth.getUserName).mockRejectedValueOnce(new TypeError('private-user'))
  const response = await post()
  expect(response.status).toBe(500)
  expectFailure('mcp.request', { status: 500 })
})

it('leaves a successful request quiet', async () => {
  const response = await post({ jsonrpc: '2.0', id: 1, method: 'ping' })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ id: 1, result: {} })
  expect(console.warn).not.toHaveBeenCalled()
  expect(console.error).not.toHaveBeenCalled()
  expect(analytics.capture).not.toHaveBeenCalled()
})

it('covers malformed JSON before dispatch and replaces invalid request IDs', async () => {
  const response = await post('{"private-body":', { requestId: 'invalid private-id' })
  expect(response.status).toBe(400)
  const id = response.headers.get('x-request-id')
  expect(id).toMatch(/^[0-9a-f-]{36}$/)
  expect(console.warn).toHaveBeenCalledWith('[mcp] http', expect.stringContaining(`"requestId":"${id}"`))
  expect(analytics.capture).not.toHaveBeenCalled()
})

it('records an interrupted request with its tool, without attributing the cause', async () => {
  let resume!: () => void
  const pause = new Promise<void>((resolve) => {
    resume = resolve
  })
  const lookup = vi.spyOn(store, 'openFrame').mockImplementationOnce(async () => {
    await pause
    return undefined
  })
  const controller = new AbortController()
  const pending = post(edit, { signal: controller.signal })
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce())
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() =>
      expect(console.warn).toHaveBeenCalledWith('[mcp] disconnect', expect.stringContaining('edit_frame_html')),
    )
    expect(analytics.capture).not.toHaveBeenCalled()
  } finally {
    resume()
  }
})
