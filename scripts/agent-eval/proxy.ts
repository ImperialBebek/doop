/* A recording proxy in front of the app's MCP endpoints, so every agent's tool calls are counted the same way
   whatever its CLI prints. An agent is pointed at http://127.0.0.1:<port>/<run>/mcp (or /<run>/local-agent/mcp/<job>
   for the Doop Agent); the request goes on to the app unchanged and each tools/call is kept with its run: the tool,
   its arguments, whether it failed, and whether it wrote a copy out.

   A write "writes a copy out" when it sends a component copy as markup rather than as <doop-use>: any argument holding
   a data-doop-instance marker, or an edit_frame_html whose old_str is not in the frame's short form but is in its
   written-out one (the edit lands inside a copy). */
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mcp } from './canvas.ts'

export interface Call {
  tool: string
  args: Record<string, unknown>
  /** the error text the tool answered with */
  error?: string
  writtenOut: boolean
}

const MARKER = /data-doop-instance\s*=/
const NOT_OK = /^\s*\{\s*"ok"\s*:\s*false/
/** The tools that write markup into a frame or a component, MCP's and the Doop Agent's: the marker anywhere else (a
 *  search, a report quoting it) writes nothing. */
const WRITES = new Set([
  'create_frame',
  'set_frame_html',
  'append_frame_html',
  'edit_frame_html',
  'append_frame_rewrite',
  'create_component',
  'create_components',
  'update_component',
  'update_instances',
  'insert_instance',
])

function holdsMarker(value: unknown): boolean {
  if (typeof value === 'string') return MARKER.test(value)
  if (Array.isArray(value)) return value.some(holdsMarker)
  if (value && typeof value === 'object') return Object.values(value).some(holdsMarker)
  return false
}

/** Whether an edit_frame_html finds its text only inside a written-out copy. */
async function editsInsideCopy(app: string, key: string, args: Record<string, unknown>): Promise<boolean> {
  const find = args.old_str
  if (typeof find !== 'string' || typeof args.frame_id !== 'string') return false
  try {
    const short = await mcp<{ html: string }>(app, key, 'get_frame', { frame_id: args.frame_id })
    if (short.html.includes(find)) return false
    const full = await mcp<{ html: string }>(app, key, 'get_frame', {
      frame_id: args.frame_id,
      expand_components: true,
    })
    return full.html.includes(find)
  } catch {
    /* no such frame: the edit fails on its own */
    return false
  }
}

interface RpcMessage {
  id?: unknown
  method?: string
  params?: { name?: string; arguments?: Record<string, unknown> }
  result?: { isError?: boolean; content?: { text?: string }[] }
  error?: { message?: string }
}

/** The JSON-RPC messages of a response body, plain JSON or server-sent events. */
function messagesOf(body: string, type: string): RpcMessage[] {
  const parse = (text: string): RpcMessage[] => {
    try {
      const value = JSON.parse(text) as RpcMessage | RpcMessage[]
      return Array.isArray(value) ? value : [value]
    } catch {
      return []
    }
  }
  if (!type.includes('text/event-stream')) return parse(body)
  return body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .flatMap((line) => parse(line.slice(5).trim()))
}

function read(req: IncomingMessage): Promise<Buffer<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const PASSED = ['authorization', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']

export interface Proxy {
  url(run: string): string
  calls(run: string): Call[]
  close(): Promise<void>
}

/** A proxy to the app at `app`; `key` reads frames for the edit check. */
export async function startProxy(app: string, key: string): Promise<Proxy> {
  const runs = new Map<string, Call[]>()
  const server = createServer((req, res) => {
    void (async () => {
      const [, run = '', ...rest] = (req.url ?? '/').split('/')
      const body = req.method === 'POST' ? await read(req) : undefined
      const headers = Object.fromEntries(
        PASSED.flatMap((name) => (typeof req.headers[name] === 'string' ? [[name, req.headers[name]]] : [])),
      )
      const sent = body?.length ? messagesOf(body.toString('utf8'), 'application/json') : []
      const pending = new Map<unknown, Call>()
      for (const message of sent) {
        if (message.method !== 'tools/call' || !message.params?.name) continue
        const args = message.params.arguments ?? {}
        const tool = message.params.name
        const writtenOut =
          WRITES.has(tool) &&
          (holdsMarker(args) || (tool === 'edit_frame_html' && (await editsInsideCopy(app, key, args))))
        pending.set(message.id, { tool, args, writtenOut })
      }
      const record = () => {
        if (pending.size) runs.set(run, [...(runs.get(run) ?? []), ...pending.values()])
      }
      let answer: Response
      let text = ''
      try {
        answer = await fetch(`${app}/${rest.join('/')}`, { method: req.method, headers, body })
        /* a GET opens the server's own event stream, which stays open: passed through as it comes */
        if (req.method === 'POST') text = await answer.text()
      } catch (error) {
        /* the app never answered: each call failed */
        for (const call of pending.values()) call.error = `no answer: ${String(error)}`
        record()
        throw error
      }
      const type = answer.headers.get('content-type') ?? ''
      const out: Record<string, string> = {}
      for (const name of ['content-type', 'mcp-session-id', 'www-authenticate'])
        if (answer.headers.get(name)) out[name] = answer.headers.get(name)!
      if (req.method !== 'POST') {
        res.writeHead(answer.status, out)
        if (answer.body) for await (const chunk of answer.body) res.write(chunk)
        return res.end()
      }
      for (const message of messagesOf(text, type)) {
        const call = pending.get(message.id)
        if (!call) continue
        const said = message.result?.content?.[0]?.text ?? ''
        if (message.error) call.error = message.error.message ?? 'error'
        else if (message.result?.isError) call.error = said || 'error'
        /* a batch (create_components) answers its refused entries in a result that says ok: false */
        else if (NOT_OK.test(said)) call.error = said.slice(0, 500)
      }
      /* refused before any tool ran (a run token gone, say): no answer names the calls, each failed */
      if (!answer.ok) for (const call of pending.values()) call.error ??= `HTTP ${answer.status} ${text.slice(0, 200)}`
      record()
      res.writeHead(answer.status, out)
      res.end(text)
    })().catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(502)
      res.end(String(error))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  return {
    url: (run) => `http://127.0.0.1:${port}/${run}`,
    calls: (run) => runs.get(run) ?? [],
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

const failed = (call: Call) => call.error !== undefined && !call.error.startsWith('query not found')

/** What a run's calls add up to: tool calls, failed calls the agent tried again (the same tool called after it
 *  failed), writes that sent a copy written out, and those of them that were refused. */
export function tally(calls: Call[]) {
  return {
    calls: calls.length,
    errors: calls.filter(failed).length,
    retries: calls.filter((call, i) => failed(call) && calls.slice(i + 1).some((later) => later.tool === call.tool))
      .length,
    writtenOut: calls.filter((call) => call.writtenOut).length,
    refused: calls.filter((call) => call.writtenOut && call.error).length,
  }
}
