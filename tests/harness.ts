import { spawn, type ChildProcess } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, inject } from 'vitest'
import WebSocket from 'ws'
import { isRecord } from '../shared/isRecord.ts'
import { withDefaultHeaders } from '../server/lib/defaultHeaders.ts'
import { optionalEnv } from '../server/optionalEnv.ts'

/**
 * Shared rig for the integration tests: a REAL server, spawned as a child
 * process on a fresh PGlite database in a temp directory, exercised over HTTP
 * and WebSocket exactly like the browser and MCP clients. No mocks — this is
 * the same surface a self-hoster exposes to the internet.
 */

const ROOT = path.resolve(import.meta.dirname, '..') // from this file, so a run started elsewhere (a bench) finds the server

/** the last process started on each data directory, so a reboot can wait for it */
const exits = new Map<string, Promise<void>>()

declare module 'vitest' {
  interface ProvidedContext {
    /** a data directory with every migration applied, built once per run by
     *  tests/globalSetup.server.ts (and kept between local runs while the
     *  server's code is unchanged); fresh servers copy it instead of replaying
     *  the journal on an empty PGlite (~1s per boot). Only the server and
     *  browser projects get it (vite.config.ts): read it through runTemplate() */
    templateDir?: string
    /** NODE_COMPILE_CACHE shared by every server of the run (tests/globalSetup.server.ts) */
    compileCache?: string
    /** where the run lends its shared servers from (servePool in tests/globalSetup.server.ts):
     *  read through sharedServer() */
    serverPool?: string
  }
}

export interface Server {
  base: string
  port: number
  startupUrl: string
  /** PGlite lives here; pass it back to startServer to reboot the same database */
  dataDir: string
  /** Stops the server the way SIGTERM does (its debounced writes flushed) and resolves once the
   *  process is gone and, unless `keepData`, its data directory removed. */
  stop(opts?: { keepData?: boolean }): Promise<void>
  /** Ends the server the way a crash does: at once, with nothing it still had to write written. Its
   *  data directory stays, for startServer to reboot. */
  kill(): Promise<void>
  /** Resolves once the writes the server's persistence has waiting have landed (a frame row on
   *  its debounce, a version, a component, a canvas row; persist.settleWrites): what a test
   *  awaits before it stops the server to read or reboot its database, instead of sleeping past
   *  the debounce. */
  settleWrites(): Promise<void>
  /** Drops from memory what nobody is using, as the idle sweep does, and resolves with whether the
   *  canvas named (every canvas, when none is) is gone. The next request reads it from storage:
   *  what a test uses to check stored state, instead of a restart. Agents' presence ends too, and
   *  the next edit starts a new entry in the design history (POST /test/drop-idle). */
  dropIdle(canvasId?: string): Promise<boolean>
  /** Runs one SQL statement on the server's database and resolves with its rows: a test looks at
   *  what is stored, or stands in for someone changing it by hand (POST /test/sql). */
  sql(statement: string): Promise<Record<string, unknown>[]>
}

/** An OS-assigned port, released again so a child can bind it. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

/**
 * Boot a server on an OS-assigned port (or `env.PORT`, for a caller that had
 * to know it first). `env` overrides the process environment; BETTER_AUTH_URL
 * defaults to the server's own origin. Pass `reuseDir` (a previous server's
 * dataDir) to reboot the same database on the same port.
 */
export function startServer(env: Record<string, string> = {}, reuseDir?: string): Promise<Server> {
  const { templateDir, compileCache } = runTemplate()
  return boot(env, reuseDir, templateDir, compileCache)
}

/** Where a server lent to a test file lives: what a lend answers, and enough to reach it. */
export type ServerAddress = Pick<Server, 'base' | 'port' | 'startupUrl' | 'dataDir'>

/**
 * A default-env server lent to this file alone while it runs, instead of one booted for it: the
 * run keeps a pool of them in its main process (servePool in tests/globalSetup.server.ts), and a
 * file that finishes hands its server to the next. So the files of a run share a few servers,
 * one per file running at a time, rather than booting one each. Call it in beforeAll, and
 * `stop()` in afterAll gives the server back.
 *
 * The server is not reset between files: it holds the earlier files' accounts, canvases and
 * rate-limit budgets. A file that uses one makes its own accounts under addresses no other file
 * uses, asserts nothing about the server as a whole, and never reboots it. A file that fails here
 * and passes with `DOOP_TEST_OWN_SERVER=1` (a server of its own, booted as startServer() does) was
 * broken by what ran before it; the run's end names those files (reportSharedFailures).
 */
export async function sharedServer(): Promise<Server> {
  if (process.env.DOOP_TEST_OWN_SERVER === '1') return startServer()
  const pool = inject('serverPool')
  if (!pool) throw new Error('no shared servers in this project: a file that lends one must be named *.server.test.ts')
  const file = expect.getState().testPath ?? 'an unnamed file'
  const lent = await fetch(`${pool}/lend`, { method: 'POST', body: JSON.stringify({ file }) })
  if (!lent.ok) throw new Error(`no shared server was lent: ${lent.status} ${await lent.text()}`)
  const { id, ...address } = (await lent.json()) as ServerAddress & { id: number }
  let returned = false
  return serverAt(address, async ({ keepData } = {}) => {
    if (keepData) throw new Error('a shared server cannot be stopped to reboot it: boot one with startServer()')
    if (returned) return
    returned = true
    await fetch(`${pool}/return`, { method: 'POST', body: JSON.stringify({ id }) })
  })
}

/** The run's migrated template and compile cache. Only a file whose name ends in
 *  `.server.test.ts` or `.browser.test.ts` runs in a project that builds them
 *  (vite.config.ts), so any other file that boots a server fails here, by name. */
export function runTemplate(): { templateDir: string; compileCache: string } {
  const templateDir = inject('templateDir')
  const compileCache = inject('compileCache')
  if (!templateDir || !compileCache)
    throw new Error(
      'no database template in this project: a test file that starts a server must be named *.server.test.ts (see vite.config.ts)',
    )
  return { templateDir, compileCache }
}

/** How a server process starts: Node itself running the source, as in production, with the
 *  run's compile cache sparing every boot after the first the reparse. Never the tsx CLI: it ran
 *  the server as its child and SIGKILLed it unless it acknowledged a relayed SIGTERM within
 *  30 ms, so a server busy on a loaded runner died mid-flush of its debounced writes */
export function serverCommand(
  compileCache?: string,
  checkout = ROOT,
): { command: string; args: string[]; env: Record<string, string> } {
  // The shared pool and benchmark also boot servers outside Vitest workers.
  // Clear every optional setting, including credentials the local launcher keeps.
  // A test can still supply explicit overrides when it boots the server.
  const env = Object.fromEntries(Object.keys(optionalEnv).map((key) => [key, '']))
  if (compileCache) env.NODE_COMPILE_CACHE = compileCache
  return {
    command: process.execPath,
    args: [path.join(checkout, 'server', 'index.ts')],
    env,
  }
}

/** Boot a server on `reuseDir`, or on a fresh temp directory (a copy of `templateDir` when given).
 *  Tests go through startServer; the bench (scripts/bench) calls this directly, outside vitest. */
export async function boot(
  env: Record<string, string>,
  reuseDir: string | undefined,
  templateDir?: string,
  compileCache?: string,
): Promise<Server> {
  const start = serverCommand(compileCache)
  const dataDir = reuseDir ?? mkdtempSync(path.join(tmpdir(), 'doop-test-'))
  /* a reboot on the same port: the previous process must be gone first, or
     /healthz answers from a server that is still flushing on its way out */
  if (reuseDir) await exits.get(reuseDir)
  if (!reuseDir && templateDir) cpSync(templateDir, dataDir, { recursive: true })
  /* a reboot keeps its port: clients created against the first server (and
     the BETTER_AUTH_URL baked into its sessions) stay valid across it */
  const portFile = path.join(dataDir, 'port')
  const fixed = env.PORT ?? (reuseDir && existsSync(portFile) ? readFileSync(portFile, 'utf8') : undefined)
  /* The server must know its origin before it binds (BETTER_AUTH_URL is baked
     into responses), so the port is picked up front. Between that pick and
     the bind a parallel worker can be handed the same number; the child's own
     "bound" log line is the proof it won, and a child that died first (EADDRINUSE)
     is simply started again on another port. */
  for (let attempt = 1; ; attempt++) {
    const port = fixed ? Number(fixed) : await freePort()
    const host = env.HOST?.includes(':') ? `[${env.HOST}]` : 'localhost'
    const base = `http://${host}:${port}`
    const proc: ChildProcess = spawn(start.command, start.args, {
      cwd: dataDir, // PGlite persists to <cwd>/data — isolated per run
      env: {
        ...process.env,
        ...start.env,
        PORT: String(port),
        NODE_ENV: undefined as unknown as string,
        BETTER_AUTH_URL: base,
        /* always the embedded PGlite in dataDir, never a DATABASE_URL
             exported in the developer's shell */
        DATABASE_URL: '',
        /* never the live PostHog project: a key in a developer's shell or
             .env would turn every test signup into an account_created event,
             and the lifecycle-email workflows act on those */
        POSTHOG_KEY: '',
        VITE_POSTHOG_KEY: '',
        /* and never the live Glassray: a key in a developer's shell or .env
             would file every test run's tool calls and reactions as real ones */
        GLASSRAY_API_KEY: '',
        GLASSRAY_ENDPOINT: '',
        /* a store write outside any write boundary is an error here (server/db/writes/journal.ts),
             so a path that escapes the all-or-nothing guarantee fails the test that takes it */
        DOOP_WRITE_BOUNDARY: 'throw',
        /* and so is writing out a canvas of frames in one turn (server/canvas/frames/writeOutGuard.ts) */
        DOOP_WRITE_OUT_GUARD: 'throw',
        /* POST /test/settle-writes, behind Server.settleWrites */
        DOOP_TEST_HOOKS: 'true',
        ...env,
      },
      /* the IPC channel is how stop() asks for a graceful shutdown (server/shutdown.ts) */
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
    })
    const stopped = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
    exits.set(dataDir, stopped)
    const startupUrl = await waitForBind(proc, port)
    if (!startupUrl) {
      if (fixed || attempt >= 5) throw new Error(`server did not bind port ${port}`)
      continue
    }
    writeFileSync(portFile, String(port))
    const deadline = Date.now() + 60_000
    for (;;) {
      try {
        const res = await fetch(`${base}/healthz`)
        if (res.ok) break
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error('server did not boot within 60s')
      await new Promise((r) => setTimeout(r, 50))
    }
    const server = serverAt({ base, port, startupUrl, dataDir }, async ({ keepData } = {}) => {
      await stopProcess(proc, stopped)
      if (!keepData) removeDataDir(dataDir)
    })
    server.kill = async () => {
      proc.kill('SIGKILL')
      await stopped
    }
    return server
  }
}

/** A running server as a test drives it: its address, its test hooks, and how `stop` ends it. */
function serverAt(address: ServerAddress, stop: Server['stop']): Server {
  const { base } = address
  return {
    ...address,
    stop,
    kill: () => Promise.reject(new Error('a shared server cannot be killed: boot one with startServer()')),
    async settleWrites() {
      /* under the 30 s test timeout, so a write that never lands fails here, by name */
      const res = await fetch(`${base}/test/settle-writes`, { method: 'POST', signal: AbortSignal.timeout(25_000) })
      if (!res.ok) throw new Error(`settling the server's writes failed: ${res.status} ${await res.text()}`)
    },
    async dropIdle(canvasId?: string) {
      const query = canvasId ? `?canvasId=${encodeURIComponent(canvasId)}` : ''
      const res = await fetch(`${base}/test/drop-idle${query}`, {
        method: 'POST',
        signal: AbortSignal.timeout(25_000),
      })
      if (!res.ok) throw new Error(`dropping idle canvases failed: ${res.status} ${await res.text()}`)
      return ((await res.json()) as { dropped: boolean }).dropped
    },
    async sql(statement: string) {
      const res = await fetch(`${base}/test/sql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: statement }),
      })
      if (!res.ok) throw new Error(`the statement failed: ${res.status} ${await res.text()}`)
      return ((await res.json()) as { rows: Record<string, unknown>[] }).rows
    },
  }
}

/** Asks the server to shut down over its IPC channel and waits for it to exit. Not `kill()`:
 *  SIGTERM runs the server's flush of its debounced writes, but on Windows a signal cannot be
 *  caught and `kill()` ends the process at once, so a restart lost what the first server had
 *  waiting. A server that does not exit in time is killed, so a wedged one cannot hang the test. */
async function stopProcess(proc: ChildProcess, stopped: Promise<void>): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  if (proc.connected) proc.send('shutdown', (error) => error && proc.kill())
  else proc.kill()
  const hardStop = setTimeout(() => proc.kill('SIGKILL'), 10_000)
  await stopped
  clearTimeout(hardStop)
}

/** Windows can release a dead process's file handles a moment after its exit event, and a virus
 *  scanner can hold a file it is reading; both fail a removal with EPERM or EBUSY, which
 *  `maxRetries` waits out. */
function removeDataDir(dataDir: string): void {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

/** Resolves with the startup URL once the child is listening, or undefined if
 *  it exits first. The log keeps draining afterwards so a full pipe can
 *  never stall the server. */
function waitForBind(proc: ChildProcess, port: number): Promise<string | undefined> {
  const out = proc.stdout
  if (!out) throw new Error('server stdout is not piped')
  return new Promise((resolve) => {
    let log = ''
    const listening = new RegExp(`doop server     (http://\\S+:${port})(?:\\s|$)`)
    const onData = (chunk: Buffer) => {
      log += chunk.toString()
      const match = listening.exec(log)
      if (!match) return
      out.off('data', onData)
      out.resume()
      resolve(match[1])
    }
    out.on('data', onData)
    proc.once('exit', () => resolve(undefined))
  })
}

/** Build the per-run template: boot once on an empty directory so the server
 *  applies the migration journal, and keep the resulting data directory. */
export async function buildTemplate(dir: string, compileCache?: string): Promise<void> {
  const server = await boot({}, undefined, undefined, compileCache)
  await server.stop({ keepData: true })
  cpSync(server.dataDir, dir, { recursive: true })
  removeDataDir(server.dataDir)
}

export interface SentMail {
  subject: string
  text: string
}

/** The mail a server sent to `address`, oldest first: GET /test/mail, which
 *  DOOP_TEST_HOOKS serves outside production. */
export async function mailTo(server: Server, address: string): Promise<SentMail[]> {
  const res = await fetch(`${server.base}/test/mail?to=${encodeURIComponent(address)}`)
  if (!res.ok) throw new Error(`reading the mail failed: ${res.status}`)
  return (await res.json()) as SentMail[]
}

/** The newest mail to `address`, and its link as a path on that server. */
export async function newestMail(server: Server, address: string): Promise<SentMail & { link: string }> {
  const mail = (await mailTo(server, address)).at(-1)
  const url = mail?.text.match(/https?:\/\/\S+/)?.[0]
  if (!mail || !url) throw new Error(`no link mailed to ${address}`)
  const { pathname, search } = new URL(url)
  return { ...mail, link: pathname + search }
}

/** Minimal cookie-jar client: better-auth drives everything through cookies. */
export class Client {
  cookies = new Map<string, string>()

  private server: Server

  constructor(server: Server) {
    this.server = server
  }

  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async req(pathname: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(this.server.base + pathname, {
      ...init,
      headers: withDefaultHeaders({ 'Content-Type': 'application/json', Cookie: this.header() }, init.headers),
      redirect: 'manual',
    })
    for (const c of res.headers.getSetCookie()) {
      const [pair = ''] = c.split(';')
      const idx = pair.indexOf('=')
      this.cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
    }
    return res
  }

  get(p: string) {
    return this.req(p)
  }

  /** A GET the way a browser navigates to a page: `Sec-Fetch-Mode: navigate`, which fetch
   *  cannot send (it says `cors` whatever the request asks for). better-auth answers a
   *  navigation with a redirect and a fetch with JSON naming where to go, so a test of where
   *  the browser is sent needs this. Never follows the redirect. */
  navigate(pathname: string): Promise<{ status: number; location: string | null; body: string }> {
    return new Promise((resolve, reject) => {
      const headers = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', Cookie: this.header() }
      const req = httpRequest(this.server.base + pathname, { method: 'GET', headers }, (res) => {
        for (const c of res.headers['set-cookie'] ?? []) {
          const [pair = ''] = c.split(';')
          const idx = pair.indexOf('=')
          this.cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
        }
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            location: res.headers.location ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      })
      req.on('error', reject)
      req.end()
    })
  }

  post(p: string, body?: unknown) {
    return this.req(p, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
  }

  patch(p: string, body: unknown) {
    return this.req(p, { method: 'PATCH', body: JSON.stringify(body) })
  }

  put(p: string, body: unknown) {
    return this.req(p, { method: 'PUT', body: JSON.stringify(body) })
  }

  delete(p: string) {
    return this.req(p, { method: 'DELETE' })
  }

  async signUp(email: string, name: string) {
    const res = await this.post('/api/auth/sign-up/email', { email, password: 'password12345', name })
    if (res.status !== 200) throw new Error(`sign-up failed: ${res.status} ${await res.text()}`)
    return this
  }

  /** Proves the address the way its owner would, with no SMTP: asks for the
   *  verification mail, reads it back (mailTo) and opens its link. */
  async verifyEmail(email: string) {
    const sent = await this.post('/api/auth/send-verification-email', { email })
    if (sent.status !== 200) throw new Error(`verification mail failed: ${sent.status} ${await sent.text()}`)
    const opened = await this.get((await newestMail(this.server, email)).link)
    if (opened.status !== 302) throw new Error(`verification link failed: ${opened.status} ${await opened.text()}`)
    return this
  }

  /** join a canvas room over WS; resolves with how the server answered */
  joinWs(canvasId: string): Promise<{ kind: 'init' } | { kind: 'closed'; code: number }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${this.server.port}/ws`, { headers: { Cookie: this.header() } })
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error('ws join timed out'))
      }, 8000)
      ws.on('open', () =>
        ws.send(JSON.stringify({ type: 'join', canvasId, clientId: `t-${Math.random()}`, name: 't', kind: 'user' })),
      )
      ws.on('message', (d) => {
        const message: unknown = JSON.parse(String(d))
        if (isRecord(message) && message.type === 'init') {
          clearTimeout(timer)
          ws.close()
          resolve({ kind: 'init' })
        }
      })
      ws.on('close', (code) => {
        clearTimeout(timer)
        resolve({ kind: 'closed', code })
      })
      ws.on('error', () => {}) // close event carries the verdict
    })
  }
}
