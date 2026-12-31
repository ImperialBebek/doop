import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Request, Response } from 'express'
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js'
import { recordOf } from '../../../shared/isRecord.ts'
import { store } from '../../canvas/store.ts'
import { InputError } from '../../http/inputError.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { isExpectedRefusal, reportError } from '../../ops/errorReports.ts'
import { TOOL_SHAPES } from '../agentToolShapes.ts'

/* A handler may catch an exception to give the agent a useful reply. Concurrent calls
   in one batch need separate reporters, and the cause must never travel on the reply. */
const caught = new AsyncLocalStorage<(cause: unknown) => void>()

export function reportCaughtToolError(cause: unknown) {
  const report = caught.getStore()
  if (!report) return false
  report(cause)
  return true
}

export interface McpCall {
  tool: string
  canvasId?: string
  reported?: boolean
}

function identifier(value: unknown) {
  return typeof value === 'string' && /^[\w-]{1,64}$/.test(value) ? value : undefined
}

/* A provider error can echo the whole edit, including on the first lines of its stack. */
function sourceLocations(cause: unknown) {
  if (!(cause instanceof Error)) return []
  try {
    const stack = cause.stack
    if (!stack) return []
    const header = Error.prototype.toString.call(cause)
    if (!stack.startsWith(header + '\n')) return []
    const frames: string[] = []
    for (const line of stack.slice(header.length).split('\n', 32)) {
      const match = /^\s+at .*\/((?:server|shared)\/[\w./-]+\.ts:\d+:\d+)\)?$/.exec(line)
      if (match) frames.push(`    at ${match[1]}`)
    }
    return frames
  } catch {
    return []
  }
}

function safeError(where: string, tool: string | undefined, cause: unknown) {
  const error = new Error(`${where} failed${tool ? ` (${tool})` : ''}`)
  if (cause instanceof TypeError) error.name = 'TypeError'
  if (cause instanceof RangeError) error.name = 'RangeError'
  if (cause instanceof SyntaxError) error.name = 'SyntaxError'
  error.stack = [error.toString(), ...sourceLocations(cause)].join('\n')
  return error
}

export function observeMcpRequest(req: Request, res: Response) {
  res.locals.mcp ??= start(req, res)
  return res.locals.mcp as McpDiagnostics
}

function start(req: Request, res: Response) {
  const started = performance.now()
  const requestId = identifier(req.get('x-railway-request-id')) ?? randomUUID()
  res.set('X-Request-Id', requestId)
  const registered = new Set<string>()
  const calls = new Map<RequestId, McpCall>()
  let userId: string | undefined
  let requestReported = false
  let authFailed = false

  function toolName(name: unknown) {
    if (typeof name !== 'string') return 'unknown'
    return registered.has(name) || Object.hasOwn(TOOL_SHAPES, name) ? name : 'unknown'
  }

  function target(id?: RequestId): McpCall | undefined {
    const body: unknown = req.body
    if (id === undefined && Array.isArray(body)) return { tool: 'batch' }
    const request = recordOf(body)
    const key = id ?? request.id
    const call = typeof key === 'string' || typeof key === 'number' ? calls.get(key) : undefined
    if (call) return call
    const message = Array.isArray(body) ? recordOf(body.find((msg) => recordOf(msg).id === id)) : request
    if (message.method !== 'tools/call') return undefined
    const params = recordOf(message.params)
    const args = recordOf(params.arguments)
    const frameId = identifier(args.frame_id ?? (Array.isArray(args.frame_ids) ? args.frame_ids[0] : undefined))
    const canvasId = identifier(args.canvas_id) ?? (userId && frameId ? store.getFrame(frameId)?.canvasId : undefined)
    return { tool: toolName(params.name), canvasId }
  }

  function fields(call?: McpCall) {
    return { requestId, tool: call?.tool, durationMs: Math.round(performance.now() - started) }
  }

  function warn(event: string, call?: McpCall, details?: { status?: number; rpcCode?: number }) {
    console.warn(
      `[mcp] ${event}`,
      JSON.stringify({ ...fields(call), userId, canvasId: identifier(call?.canvasId), ...details }),
    )
  }

  function failure(where: string, cause: unknown, call?: McpCall, status?: number) {
    reportError(safeError(where, call?.tool, cause), {
      where,
      req,
      userId,
      canvasId: identifier(call?.canvasId),
      mcp: fields(call),
      status,
    })
  }

  function requestFailed(error: unknown) {
    if (requestReported) return
    requestReported = true
    const status = res.headersSent ? res.statusCode : 500
    failure('mcp.request', error, target(), status >= 400 ? status : undefined)
  }

  function exception(call: McpCall, error: unknown, executing: boolean) {
    if (call.reported || error instanceof InputError || error instanceof RetryLaterError || isExpectedRefusal(error))
      return
    call.reported = true
    failure(executing ? 'mcp.tool' : 'mcp.load', error, call)
  }

  res.locals.reportRouteError = requestFailed
  res.once('finish', () => {
    if (requestReported || res.statusCode < 400) return
    const call = target()
    if (res.statusCode >= 500) {
      requestReported = true
      failure('mcp.http', undefined, call, res.statusCode)
    } else if (req.method === 'POST' && (res.statusCode !== 401 || (call && !authFailed))) {
      warn('http', call, { status: res.statusCode })
    }
  })
  res.once('close', () => {
    if (!res.writableFinished) warn('disconnect', target())
  })

  return {
    registered,
    toolName,
    requestFailed,
    grantFailed: (error: unknown) => {
      authFailed = true
      failure('mcp.auth', error, target())
      return null
    },
    identify(id: string) {
      userId = id
    },
    begin(id: RequestId, tool: string) {
      const call: McpCall = { tool }
      calls.set(id, call)
      return call
    },
    exception,
    run<T>(call: McpCall, handler: () => T) {
      return caught.run((error) => exception(call, error, true), handler)
    },
    reply(message: JSONRPCMessage) {
      if (!('id' in message) || message.id == null) return
      if (!('error' in message) && !('result' in message && message.result.isError)) return
      const call = target(message.id)
      if (call?.reported) return
      if ('error' in message) warn('rpc_error', call, { rpcCode: message.error.code })
      else warn('tool_error', call)
    },
  }
}

export type McpDiagnostics = ReturnType<typeof start>
