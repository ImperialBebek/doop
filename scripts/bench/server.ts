/* The bench's server: started on the seeded database the way the tests start theirs
   (tests/harness.ts `boot`), with the memory probe preloaded, and reached the way agents reach it. */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client, boot, freePort, type Server } from '../../tests/harness.ts'

export interface Row {
  name: string
  unit: 'ms' | 'MB'
  values: number[]
  /** the server's CPU time per round, in ms: steadier than the wall clock on a busy machine */
  cpu?: number
  /** the share of the row's time the server's event loop was busy, 0 to 1 */
  busy?: number
  /** the event loop's worst delay during the row, in ms */
  delay?: number
}

/** How the server's event loop fared since the last call: its busy and idle time and its worst
 *  delay, in ms. */
export interface Loop {
  active: number
  idle: number
  delay: number
}

export async function loop(env: Record<string, string>): Promise<Loop> {
  const res = await fetch(`http://127.0.0.1:${env.BENCH_PROBE_PORT}/loop`)
  return (await res.json()) as Loop
}

/** Resolves once the server's component work queue (server/canvas/frames/propagation.ts) is empty. */
export async function propagationIdle(env: Record<string, string>): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${env.BENCH_PROBE_PORT}/idle`)
  await res.arrayBuffer()
}

/** The server's environment: production's write checks, no actors, and the memory probe
 *  (memory-probe.ts) on a port of its own. */
export async function benchEnv(): Promise<Record<string, string>> {
  const probe = pathToFileURL(path.join(import.meta.dirname, 'memory-probe.ts')).href
  return {
    PORT: String(await freePort()),
    BENCH_PROBE_PORT: String(await freePort()),
    NODE_OPTIONS: `--expose-gc --import=${probe}`,
    DOOP_WRITE_BOUNDARY: '',
    DURABLE_ACTORS_CONTROL_PLANE_URL: '',
  }
}

/** The CPU time the server has used since it started, in ms. */
export async function serverCpu(env: Record<string, string>): Promise<number> {
  const res = await fetch(`http://127.0.0.1:${env.BENCH_PROBE_PORT}/cpu`)
  return ((await res.json()) as { micros: number }).micros / 1000
}

/** Heap and RSS after GC, plus the process high water mark since boot. All in MiB. */
export async function memory(env: Record<string, string>): Promise<{ heap: number; rss: number; peakRss: number }> {
  const res = await fetch(`http://127.0.0.1:${env.BENCH_PROBE_PORT}/memory`)
  const { heapUsed, rss, peakRssKiB } = (await res.json()) as { heapUsed: number; rss: number; peakRssKiB: number }
  return { heap: heapUsed / 2 ** 20, rss: rss / 2 ** 20, peakRss: peakRssKiB / 1024 }
}

/** One stateless MCP tools/call with an agent key, as agents send them; its text. */
export async function mcpCall(server: Server, key: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  if (res.status !== 200) throw new Error(`${name}: HTTP ${res.status} ${await res.text()}`)
  const body = (await res.json()) as { result: { isError?: boolean; content: { text?: string }[] } }
  const text = body.result.content.map((block) => block.text ?? '').join('\n')
  if (body.result.isError) throw new Error(`${name}: ${text}`)
  return text
}

/** `count` timed boots on the same database, one after the other; the last one is left running.
 *  The compile cache is kept between runs, so only a first run parses the server's source. */
export async function boots(
  dir: string,
  compileCache: string,
  count: number,
): Promise<{ server: Server; env: Record<string, string>; rows: Row[] }> {
  const ready: number[] = []
  const cpu: number[] = []
  const busy: number[] = []
  const delay: number[] = []
  const heap: number[] = []
  const rss: number[] = []
  for (let i = 0; i < count; i++) {
    const env = await benchEnv()
    const started = performance.now()
    const server = await boot(env, dir, undefined, compileCache)
    const ms = performance.now() - started
    let used: { heap: number; rss: number }
    try {
      cpu.push(await serverCpu(env))
      /* the first read covers the process from its start */
      const booted = await loop(env)
      busy.push(booted.active / (booted.active + booted.idle))
      delay.push(booted.delay)
      used = await memory(env)
    } catch (error) {
      await server.stop({ keepData: true })
      throw error
    }
    ready.push(ms)
    heap.push(used.heap)
    rss.push(used.rss)
    if (i === count - 1)
      return {
        server,
        env,
        rows: [
          {
            name: 'boot to ready',
            unit: 'ms',
            values: ready,
            cpu: median(cpu),
            busy: median(busy),
            delay: Math.max(...delay),
          },
          { name: 'heap after boot', unit: 'MB', values: heap },
          { name: 'RSS after boot', unit: 'MB', values: rss },
        ],
      }
    await server.stop({ keepData: true })
  }
  throw new Error('no boot')
}

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1] ?? NaN
}

/** A signed-in person: a harness client holding the session cookie. Sent with an Origin, as a
 *  browser sends it (better-auth checks it outside tests). */
export async function signedIn(server: Server, path: 'sign-up' | 'sign-in', body: Record<string, string>) {
  const client = new Client(server)
  const res = await client.req(`/api/auth/${path}/email`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { Origin: server.base },
  })
  if (res.status !== 200) throw new Error(`${path} failed: ${res.status} ${await res.text()}`)
  return client
}
