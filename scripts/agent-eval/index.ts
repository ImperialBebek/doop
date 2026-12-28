/* `bun run agent-eval [--tasks a,b] [--agents x,y] [--repeat n]`: real agents doing real requests on a canvas with
   components, scored by what the canvas holds afterwards. Not part of `bun run test` or CI: it runs models, costs
   their subscriptions and takes a while (about an hour for every task and agent once).

   Compare changes to component editing by tracking which tasks succeed, whether references survive
   and how often agents send expanded markup back to the server.

   What a run does: starts a disposable local app through `bun run local`, in production mode and afresh (a new
   build of this checkout on a new database: a running one would serve the server code it started with), signs in
   its default account and makes it an agent key, then for each task and agent seeds a canvas of its own
   (canvas.ts), hands the agent the request through its own CLI, headless, with the doop MCP server as its only
   tools (agents.ts), and checks the canvas afterwards (tasks.ts). Every tool call goes through a recording proxy
   (proxy.ts), so the counts mean the same for every agent. Agents run side by side, each through its tasks in turn.

   Before a run: Claude Code, Codex and Antigravity's CLI (`agy`) installed and signed in as you use them, no MCP
   server in agy's global config, Chrome installed (or CHROME_PATH set) for the checks, and no bench running
   (`bun run local` would disturb its numbers).

   The table, per task and agent (means over the repeats):
     done         runs where the change asked for is there and nothing else moved (tasks.ts says what each checks)
     written out  writes that sent a component copy as markup rather than <doop-use> (proxy.ts)
     refused      written-out writes the server refused
     retries      failed tool calls the agent then called again
     tool calls   every MCP tool call of the run
     time, cost   wall time; cost where the CLI reports it (Claude Code, an estimate on a subscription)
   Under it, why each run that was not done failed. Every run keeps its transcript, its tool calls and the canvas
   before and after in ~/.doop-agent-eval/<time>/<task>-<agent>-<n>/, with the table as table.md. */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { AGENTS, RUNS, type Agent, type RunContext } from './agents.ts'
import { readCanvas, seedCanvas, type CanvasState } from './canvas.ts'
import { launchBrowser } from '../../server/render/screenshot.ts'
import { startProxy, tally } from './proxy.ts'
import { lookIn } from './look.ts'
import { TASKS, type Task } from './tasks.ts'

const APP = `agent-eval-${randomUUID().slice(0, 18)}`
const EMAIL = 'dev@doop.test'
const PASSWORD = 'password12345'

const { values } = parseArgs({
  options: { tasks: { type: 'string' }, agents: { type: 'string' }, repeat: { type: 'string', default: '1' } },
})

function pick<T extends { id: string }>(all: T[], list: string | undefined, what: string): T[] {
  if (!list) return all
  return list.split(',').map((id) => {
    const found = all.find((item) => item.id === id.trim())
    if (!found) throw new Error(`no ${what} ${id}: ${all.map((item) => item.id).join(', ')}`)
    return found
  })
}

const tasks = pick(TASKS, values.tasks, 'task')
const agents = pick(AGENTS, values.agents, 'agent')
const repeat = Number(values.repeat)
if (!Number.isSafeInteger(repeat) || repeat < 1)
  throw new Error(`--repeat must be a positive integer, not ${values.repeat}`)

// Register cleanup as each resource becomes available. All callbacks still run if one fails.
await using cleanup = new AsyncDisposableStack()
// A signal would otherwise exit Node without running the stack, leaving detached workers behind.
const controller = new AbortController()
const { signal } = controller
for (const [name, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const) {
  const interrupt = () => {
    if (signal.aborted) return
    process.exitCode = code
    controller.abort()
  }
  process.on(name, interrupt)
  cleanup.defer(() => {
    process.off(name, interrupt)
  })
}
const appDir = path.join(homedir(), '.doop-local', APP)
if (existsSync(appDir)) throw new Error(`The app ${APP} already exists`)
const local = path.join(import.meta.dirname, '..', 'local', 'index.ts')
const record = path.join(appDir, 'app.json')
// The launcher records the app before the build and signup steps can fail.
cleanup.defer(() => {
  if (existsSync(record)) execFileSync(process.execPath, [local, 'down', APP, '--delete'], { stdio: 'inherit' })
})
execFileSync(process.execPath, [local, 'up', APP, '--prod', '--seed', 'none', '--no-sign-in'], { stdio: 'inherit' })
const app = JSON.parse(readFileSync(record, 'utf8')) as {
  url: string
  apiPort: number
}
const base = `http://127.0.0.1:${app.apiPort}`

/** A REST client signed in as the app's default account, with the app's own URL as the Origin auth checks. */
async function signIn(): Promise<RunContext['api']> {
  let cookie = ''
  const call = async (method: string, apiPath: string, body?: unknown, requestSignal = signal) => {
    const res = await fetch(base + apiPath, {
      method,
      signal: requestSignal,
      headers: { 'content-type': 'application/json', origin: app.url, cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const set = res.headers.getSetCookie()
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ')
    const text = await res.text()
    if (!res.ok) throw new Error(`${method} ${apiPath}: ${res.status} ${text.slice(0, 300)}`)
    return text ? (JSON.parse(text) as unknown) : null
  }
  await call('POST', '/api/auth/sign-in/email', { email: EMAIL, password: PASSWORD })
  return call as RunContext['api']
}

interface Result {
  task: string
  agent: string
  run: number
  done: boolean
  /** why it is not done */
  reason?: string
  ms: number
  costUsd?: number
  counts: ReturnType<typeof tally>
}

const api = await signIn()
const key = await api<{ id: string; secret: string }>('POST', '/api/agent-keys', { name: 'agent eval' })
cleanup.defer(async () => {
  await api('DELETE', `/api/agent-keys/${key.id}`, undefined, AbortSignal.timeout(10_000))
})
const proxy = await startProxy(base, key.secret)
cleanup.defer(() => proxy.close())
/* the server's headless Chrome, for the checks that ask what a screen shows (look.ts) */
// Puppeteer's own Ctrl+C handler exits immediately, before our cleanup can run.
const browser = await launchBrowser(undefined, undefined, { handleSignals: false })
cleanup.defer(() => browser.close())
const look = lookIn(() => browser.newPage())
const out = path.join(RUNS, new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(out, { recursive: true })
console.log(`\n${tasks.length} tasks × ${agents.length} agents × ${repeat}, runs kept in ${out}\n`)

async function run(task: Task, agent: Agent, n: number): Promise<Result> {
  const name = `${task.id}-${agent.id}-${n}`
  const dir = path.join(out, name)
  mkdirSync(dir, { recursive: true })
  const canvasId = await seedCanvas(base, key.secret, `${task.id} · ${agent.label} · ${n}`, signal)
  const before = await readCanvas(base, key.secret, canvasId, signal)
  const prompt = `My Doop canvas: ${app.url}/c/${canvasId}\n\n${task.prompt}`
  const started = performance.now()
  const output = await agent
    .run({ prompt, canvasId, mcp: proxy.url(name), key: key.secret, api, dir, signal })
    .catch((error: unknown) => ({ ok: false, failure: String(error), costUsd: undefined }))
  signal.throwIfAborted()
  const ms = performance.now() - started
  const calls = proxy.calls(name)
  let after: CanvasState | undefined
  let reason: string | undefined
  try {
    after = await readCanvas(base, key.secret, canvasId, signal)
    reason = await task.check(before, after, look)
  } catch (error) {
    reason = `the check could not read the canvas: ${error instanceof Error ? error.message : String(error)}`
  }
  if (!output.ok && !calls.length) reason = `not run: ${output.failure}`
  else if (!output.ok && reason) reason += ` (the run ended in error: ${output.failure})`
  const result: Result = {
    task: task.id,
    agent: agent.id,
    run: n,
    done: !reason,
    reason,
    ms,
    costUsd: output.costUsd,
    counts: tally(calls),
  }
  writeFileSync(path.join(dir, 'prompt.txt'), prompt)
  writeFileSync(path.join(dir, 'calls.json'), JSON.stringify(calls, null, 2))
  writeFileSync(path.join(dir, 'canvas.json'), JSON.stringify({ canvasId, before, after }, null, 2))
  writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result, null, 2))
  console.log(`${result.done ? 'done    ' : 'not done'}  ${name}${reason ? `: ${reason}` : ''}`)
  return result
}

/** One agent's runs, one after the other; a run the eval itself could not carry out is counted as not done. */
async function lane(agent: Agent): Promise<Result[]> {
  const results: Result[] = []
  for (const task of tasks)
    for (let n = 1; n <= repeat; n++) {
      if (signal.aborted) return results
      try {
        results.push(await run(task, agent, n))
      } catch (error) {
        if (signal.aborted) return results
        const reason = `the eval failed: ${error instanceof Error ? error.message : String(error)}`
        console.log(`not done  ${task.id}-${agent.id}-${n}: ${reason}`)
        results.push({ task: task.id, agent: agent.id, run: n, done: false, reason, ms: 0, counts: tally([]) })
      }
    }
  return results
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
const figure = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1))

function row(label: string, agent: Agent, results: Result[]): string {
  const counts = (pick: (r: Result) => number) => figure(mean(results.map(pick)))
  const costs = results.flatMap((r) => (r.costUsd === undefined ? [] : [r.costUsd]))
  return `| ${label} | ${agent.label} | ${results.filter((r) => r.done).length}/${results.length} | ${counts((r) => r.counts.writtenOut)} | ${counts((r) => r.counts.refused)} | ${counts((r) => r.counts.retries)} | ${counts((r) => r.counts.calls)} | ${figure(Math.round(mean(results.map((r) => r.ms)) / 1000))} s | ${costs.length ? `$${mean(costs).toFixed(2)}` : '-'} |`
}

function table(results: Result[]): string {
  const lines = [
    '| task | agent | done | written out | refused | retries | tool calls | time | cost |',
    '| ---- | ----- | ---- | ----------- | ------- | ------- | ---------- | ---- | ---- |',
  ]
  for (const task of tasks)
    for (const agent of agents)
      lines.push(
        row(
          task.id,
          agent,
          results.filter((r) => r.task === task.id && r.agent === agent.id),
        ),
      )
  for (const agent of agents)
    lines.push(
      row(
        '**all**',
        agent,
        results.filter((r) => r.agent === agent.id),
      ),
    )
  const failed = results.filter((r) => !r.done)
  if (failed.length) {
    lines.push('', 'Not done:', '')
    for (const r of failed) lines.push(`- ${r.task} · ${r.agent} #${r.run}: ${r.reason}`)
  }
  return lines.join('\n')
}

if (agents.some((agent) => agent.id === 'doop-agent'))
  cleanup.defer(async () => {
    await api('PUT', '/api/local-agent', { enabled: false, model: 'opus' }, AbortSignal.timeout(10_000))
  })

const results = (await Promise.all(agents.map(lane))).flat()
if (!signal.aborted) {
  const text = table(results)
  writeFileSync(path.join(out, 'table.md'), text + '\n')
  console.log(`\n${text}\n\nkept in ${out}`)
}
