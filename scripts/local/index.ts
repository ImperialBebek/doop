/* `bun run local`: a running copy of the app to try a change in, signed in and seeded, several side by side.

     bun run local up [name] [--seed small|none|<file.ts>] [--user <email>]… [--prod] [--fresh]
                             [--onboarding] [--no-sign-in] [--no-open]
     bun run local sign-in [name] [--user <email>] [--no-open]
     bun run local status
     bun run local down [name] [--all] [--delete]

   Each app has a name (default: the checkout's branch) and lives at http://<name>.doop.localhost:<port>. Chrome
   resolves every *.localhost name to this machine and keeps cookies per name, so apps on other names never sign
   each other out. Its database and uploads are its own, in ~/.doop-local/<name>/ (the server keeps them under
   its working directory), never the checkout's data/; `down` keeps them for the next `up`, `--fresh` starts over.

   Dev mode (the default) runs the checkout's server with --watch and Vite, as `bun run dev` does; --prod builds
   the web app and serves it from the server in production mode, for performance work. Accounts are made over
   REST with one password, the sign-in link redeems a one-time token from that session in the browser
   (src/lib/localSignIn.ts), and a seed is a module whose default export gets the signed-in API. How agents use
   it: .claude/skills/local-app/SKILL.md. */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { optionalLocalSettings } from '../../server/optionalEnv.ts'

const PASSWORD = 'password12345'
const DEFAULT_USER = 'dev@doop.test'
const ROOT = path.join(homedir(), '.doop-local')
const SEEDS = path.join(import.meta.dirname, 'seeds')
/* the web ports `up` picks from; the API takes the one 100 above (dev mode). 4300/4400 stay free for `bun run dev` */
const FIRST_PORT = 4301
const LAST_PORT = 4399
/* services a throwaway app must not reach with the checkout's .env */
const SILENCED = [
  /* product analytics */
  'POSTHOG_KEY',
  'VITE_POSTHOG_KEY',
  /* Keep test accounts and canvases off configured actor services. */
  'DURABLE_ACTORS_CONTROL_PLANE_URL',
  'DURABLE_ACTORS_PROJECT_ID',
  'DURABLE_ACTORS_API_KEY',
  'CANVAS_ACTORS_SIGNUP_CAP',
  /* mail to real people (its presence would also require verifying every new account's email) */
  'SMTP_HOST',
  ...optionalLocalSettings,
  /* a limit on who may sign up, which would refuse the local accounts (@doop.test) */
  'SIGNUP_EMAIL_DOMAINS',
  /* a storage bucket: uploads stay on disk, in the app's own folder */
  'BUCKET',
  'ACCESS_KEY_ID',
  'SECRET_ACCESS_KEY',
  'ENDPOINT',
]

interface App {
  name: string
  checkout: string
  mode: 'dev' | 'prod'
  url: string
  webPort: number
  /** the server's own port: the web port in prod mode */
  apiPort: number
  pids: number[]
  users: string[]
  /** where a sign-in link lands: the seeded canvas */
  open: string
  /** false while a new database's accounts and seed are still being made: an `up` that finds it so (the one
   *  before failed or was killed part of the way) starts over. Absent in a record from before this was kept. */
  seeded?: boolean
}

/** What a seed module's default export gets. */
export interface SeedApi {
  url: string
  email: string
  /** a signed-in call to the API; the parsed JSON body, or throws on an error status */
  api<T = unknown>(method: string, apiPath: string, body?: unknown): Promise<T>
}

const appDir = (name: string) => path.join(ROOT, name)
const appFile = (name: string) => path.join(appDir(name), 'app.json')

function readApp(name: string): App | null {
  return existsSync(appFile(name)) ? (JSON.parse(readFileSync(appFile(name), 'utf8')) as App) : null
}

function writeApp(app: App): void {
  writeFileSync(appFile(app.name), JSON.stringify(app, null, 2))
}

const serverScript = (checkout: string) => path.join(checkout, 'server', 'index.ts')
const viteScript = (checkout: string) => path.join(checkout, 'node_modules', 'vite', 'bin', 'vite.js')

let commandLines: Map<number, string> | undefined
/** Every process's command line, read once: a recorded pid is the app's only while it still runs the app's
 *  server or Vite, since the system hands a dead process's pid to another one (after a restart, say). */
function commandLine(pid: number): string {
  commandLines ??= new Map(
    (process.platform === 'win32'
      ? execFileSync(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }',
          ],
          { encoding: 'utf8', maxBuffer: 64 * 2 ** 20 },
        )
      : execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 64 * 2 ** 20 })
    )
      .split('\n')
      .map((line) => line.trim().match(/^(\d+) (.*)$/))
      .filter((match) => match !== null)
      .map((match) => [Number(match[1]), match[2]!] as const),
  )
  return commandLines.get(pid) ?? ''
}

function ours(pid: number, app: App): boolean {
  const command = commandLine(pid)
  return command.includes(serverScript(app.checkout)) || command.includes(viteScript(app.checkout))
}

/** Whether a process this run started is still up (no pid reuse to fear within seconds). */
function started(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const running = (app: App) => app.pids.length > 0 && app.pids.every((pid) => ours(pid, app))

/** The checkout's branch as a host name label: `fix/text-edit` → `fix-text-edit`. */
function defaultName(checkout: string): string {
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: checkout, encoding: 'utf8' })
  return hostLabel(branch.trim() === 'HEAD' ? path.basename(checkout) : branch)
}

function hostLabel(text: string): string {
  const label = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  if (!label) throw new Error(`"${text}" makes no host name: pass a name`)
  return label
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, () => server.close(() => resolve(true)))
  })
}

/** The app's previous ports when they are still free, otherwise the first free pair no other app has. */
async function pickPorts(name: string, previous: App | null, prod: boolean): Promise<{ web: number; api: number }> {
  /* another app's ports are its own even while they still probe free: it may be building before it binds them */
  const taken = new Set(allApps().flatMap((a) => (a.name === name ? [] : [a.webPort])))
  const pair = async (web: number) => !taken.has(web) && (await portFree(web)) && (prod || (await portFree(web + 100)))
  if (previous && (await pair(previous.webPort)))
    return { web: previous.webPort, api: prod ? previous.webPort : previous.webPort + 100 }
  for (let web = FIRST_PORT; web <= LAST_PORT; web++) if (await pair(web)) return { web, api: prod ? web : web + 100 }
  throw new Error(`no free port between ${FIRST_PORT} and ${LAST_PORT}`)
}

function allApps(): App[] {
  if (!existsSync(ROOT)) return []
  return readdirSync(ROOT)
    .map(readApp)
    .filter((app): app is App => app !== null)
}

/** Runs `fn` holding the lock `name`, waiting while another run holds it: an app's name while it starts, and
 *  `.ports` while choosing ports (no app name starts with a dot). The lock is a directory, which only one process
 *  can make, holding its owner's pid: one whose owner has exited was left by a run that died, and is taken over. */
async function locked<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(ROOT, `${name}.lock`)
  const owner = path.join(lock, 'pid')
  mkdirSync(ROOT, { recursive: true })
  for (;;) {
    try {
      mkdirSync(lock)
      writeFileSync(owner, String(process.pid))
      break
    } catch {
      const pid = Number(existsSync(owner) ? readFileSync(owner, 'utf8') : 0)
      const made = statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()
      if (pid ? !started(pid) : Date.now() - made > 10_000) rmSync(lock, { force: true, recursive: true })
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  try {
    return await fn()
  } finally {
    rmSync(lock, { force: true, recursive: true })
  }
}

/** Starts `command` in the background, its output in `log`, so it outlives this script, and returns its pid.
 *
 *  Windows starts it differently. A detached process there has no console, and `node --watch` starts the server
 *  without hiding the one Windows then makes for it: an empty terminal window per app, and another per restart,
 *  and closing one ends the app. So PowerShell's Start-Process gives the command a new, hidden console of its own,
 *  which its children share, apart from the terminal this script runs in. A cmd in that console runs it and writes
 *  its output to `log`; the cmd's pid is the one returned, and `taskkill /T` ends what it runs along with it. */
function start(command: string[], cwd: string, env: NodeJS.ProcessEnv, log: string): number {
  if (process.platform !== 'win32') {
    const out = openSync(log, 'w')
    const child = spawn(command[0]!, command.slice(1), { cwd, env, detached: true, stdio: ['ignore', out, out] })
    child.unref()
    if (child.pid === undefined) throw new Error(`could not start ${command.join(' ')}`)
    return child.pid
  }
  /* cmd would read a quote as the argument's end and expand %…% */
  if ([...command, log].some((arg) => /["%]/.test(arg)))
    throw new Error(`cannot start a path with " or % in it: ${command.join(' ')}`)
  const line = `/d /s /c "${command.map((arg) => `"${arg}"`).join(' ')} > "${log}" 2>&1"`
  /* the arguments reach PowerShell in its environment, so nothing in them is read as PowerShell */
  const pid = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Start-Process cmd.exe -ArgumentList $env:DOOP_LOCAL_ARGS -WorkingDirectory $env:DOOP_LOCAL_CWD -WindowStyle Hidden -PassThru).Id',
    ],
    { encoding: 'utf8', windowsHide: true, env: { ...env, DOOP_LOCAL_ARGS: line, DOOP_LOCAL_CWD: cwd } },
  ).trim()
  if (!/^\d+$/.test(pid)) throw new Error(`could not start ${command.join(' ')}`)
  return Number(pid)
}

/** Asks a process to stop: SIGTERM to it alone (node --watch passes it on to the server it runs, which then stores
 *  its last writes; the server's handler runs once, so it must not get a second one from the group), or SIGKILL to
 *  its whole group. Windows has no signal a background process can catch: the tree ends at once, as a server edit
 *  under `bun run dev`'s --watch ends it. One that has exited is left alone. */
function signal(pid: number, kind: 'SIGTERM' | 'SIGKILL'): void {
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    else process.kill(kind === 'SIGKILL' ? -pid : pid, kind)
  } catch {
    /* it had already exited */
  }
}

async function exited(pids: number[], ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (pids.some(started)) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

/** Stops the processes and returns once they have exited, so nothing else opens their database while the server
 *  still stores its last writes (within its SHUTDOWN_LIMIT_MS) and nothing deletes it under them. */
async function stop(pids: number[]): Promise<void> {
  for (const pid of pids) signal(pid, 'SIGTERM')
  if (await exited(pids, 20_000)) return
  for (const pid of pids) signal(pid, 'SIGKILL')
  if (!(await exited(pids, 10_000))) throw new Error(`processes ${pids.join(', ')} would not stop`)
}

async function waitFor(url: string, app: App, label: string): Promise<void> {
  const deadline = Date.now() + 180_000
  for (;;) {
    const ok = await fetch(url).then(
      (res) => res.ok,
      () => false,
    )
    /* an answer counts only while this run's processes are up: another program on the port would answer too */
    const up = app.pids.every(started)
    if (ok && up) return
    if (!up) throw new Error(`${label} stopped while starting: see ${appDir(app.name)}`)
    if (Date.now() > deadline) throw new Error(`${label} did not answer within 3 minutes: see ${appDir(app.name)}`)
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

/** A REST client for `email`, signed up if new and signed in with the shared password. The server is reached on
 *  127.0.0.1 (Node does not resolve *.localhost names), with the app's own URL as the Origin auth checks. */
async function signedIn(app: App, email: string): Promise<SeedApi> {
  const base = `http://127.0.0.1:${app.apiPort}`
  let cookie = ''
  const call = async (method: string, apiPath: string, body?: unknown) => {
    const res = await fetch(base + apiPath, {
      method,
      headers: { 'content-type': 'application/json', origin: app.url, cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const set = res.headers.getSetCookie()
    if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ')
    return res
  }
  const name = email.split('@')[0]!.replace(/[^a-z0-9]+/gi, ' ')
  const signUp = await call('POST', '/api/auth/sign-up/email', { email, password: PASSWORD, name })
  if (!signUp.ok) {
    const signIn = await call('POST', '/api/auth/sign-in/email', { email, password: PASSWORD })
    if (!signIn.ok) throw new Error(`cannot sign in ${email}: ${signIn.status} ${await signIn.text()}`)
  }
  return {
    url: app.url,
    email,
    async api<T>(method: string, apiPath: string, body?: unknown) {
      const res = await call(method, apiPath, body)
      const text = await res.text()
      if (!res.ok) throw new Error(`${method} ${apiPath}: ${res.status} ${text.slice(0, 300)}`)
      return (text ? JSON.parse(text) : null) as T
    },
  }
}

/** A sign-in link for `email`, good once and for two minutes. */
async function signInLink(app: App, email: string): Promise<string> {
  const user = await signedIn(app, email)
  const { token } = await user.api<{ token: string }>('GET', '/api/auth/one-time-token/generate')
  /* the seeded canvas is the first account's own: any other lands on its home */
  const to = email === app.users[0] ? app.open : '/'
  return `${app.url}/local/sign-in?${new URLSearchParams({ token, to })}`
}

function openInBrowser(url: string): void {
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '""', `"${url}"`], { windowsVerbatimArguments: true })
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
}

async function seed(choice: string, user: SeedApi): Promise<string | undefined> {
  if (choice === 'none') return undefined
  const file = existsSync(path.join(SEEDS, `${choice}.ts`)) ? path.join(SEEDS, `${choice}.ts`) : path.resolve(choice)
  if (!existsSync(file)) throw new Error(`no seed ${choice}: a name in scripts/local/seeds/, "none" or a file`)
  const mod = (await import(pathToFileURL(file).href)) as {
    default: (api: SeedApi) => Promise<{ open?: string } | void>
  }
  return (await mod.default(user))?.open
}

const UP_OPTIONS = {
  seed: { type: 'string', default: 'small' },
  user: { type: 'string', multiple: true },
  prod: { type: 'boolean', default: false },
  fresh: { type: 'boolean', default: false },
  onboarding: { type: 'boolean', default: false },
  'no-sign-in': { type: 'boolean', default: false },
  'no-open': { type: 'boolean', default: false },
} as const
type UpValues = ReturnType<typeof parseArgs<{ options: typeof UP_OPTIONS }>>['values']

async function up(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: UP_OPTIONS })
  const checkout = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const name = positionals[0] ? hostLabel(positionals[0]) : defaultName(checkout)
  /* one run at a time per app: a second `up` of the same name waits, then finds it running */
  await locked(name, () => launch(checkout, name, values))
}

async function launch(checkout: string, name: string, values: UpValues): Promise<void> {
  const previous = readApp(name)
  const survivors = previous ? previous.pids.filter((pid) => ours(pid, previous)) : []
  if (previous && survivors.length) {
    if (path.resolve(previous.checkout) !== path.resolve(checkout))
      throw new Error(`${name} already runs from ${previous.checkout}: pick another name, or \`down ${name}\` first`)
    if (running(previous) && !values.fresh && values.prod === (previous.mode === 'prod')) {
      console.log(`${name} is already running`)
      await addUsers(previous, values.user ?? [], values.onboarding)
      return report(previous, values.user?.[0] ?? previous.users[0]!, values)
    }
    /* restarted fresh, in the other mode, or half running (Vite gone, the server still up): what is left goes first */
    await stop(survivors)
  }

  const dir = appDir(name)
  /* a database whose setup never finished is no better than none: it would pass for a seeded one */
  if (values.fresh || previous?.seeded === false)
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  const fresh = !existsSync(path.join(dir, 'data'))
  mkdirSync(dir, { recursive: true })
  /* the ports are this app's from here: another `up` reads them in app.json */
  const app = await locked('.ports', async () => {
    const ports = await pickPorts(name, previous, values.prod)
    const chosen: App = {
      name,
      checkout,
      mode: values.prod ? 'prod' : 'dev',
      url: `http://${name}.doop.localhost:${ports.web}`,
      webPort: ports.web,
      apiPort: ports.api,
      pids: [],
      /* a new database has none of the old accounts */
      users: fresh ? [] : (previous?.users ?? []),
      open: fresh ? '/' : (previous?.open ?? '/'),
      seeded: !fresh,
    }
    writeApp(chosen)
    return chosen
  })
  const ports = { web: app.webPort, api: app.apiPort }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...Object.fromEntries(SILENCED.map((key) => [key, ''])),
    PORT: String(ports.api),
    VITE_PORT: String(ports.web),
    BETTER_AUTH_URL: app.url,
    /* this machine only: every account has the same known password */
    HOST: '127.0.0.1',
    /* dev mode's default key (DEV_SECRET_KEYS in server/env.ts) in both modes, whatever a .env says: credentials
       an account saved in one mode still open in the other, and production mode has no default */
    SECRETS_ENCRYPTION_KEYS: `dev:${createHash('sha256').update('doop-dev-secrets-key-not-for-production').digest('base64')}`,
    /* the embedded database, under the server's working directory */
    DATABASE_URL: '',
  }
  const dotenv = `--env-file-if-exists=${path.join(checkout, '.env')}`
  const vite = viteScript(checkout)
  const server = serverScript(checkout)
  /* the downloads `bun run dev` and `bun run build` make first (git-ignored, in public/): without them the
     extension and CLI links serve the app's page */
  console.log(`building the downloads…`)
  try {
    /* side by side, as `bun run dev` builds them; their output only when one fails */
    execFileSync('bun', ['run', 'build:downloads'], { cwd: checkout, stdio: 'pipe' })
  } catch (error) {
    /* concurrently prints each build's errors on its stdout, which the thrown message leaves out */
    const output = (error as { stdout?: Buffer }).stdout?.toString().trim()
    throw output ? new Error(`the downloads failed to build:\n${output}`, { cause: error }) : error
  }
  if (values.prod) {
    console.log(`building ${checkout} for production…`)
    execFileSync(process.execPath, [vite, 'build', '--outDir', path.join(dir, 'dist'), '--emptyOutDir'], {
      cwd: checkout,
      /* the build keeps the sign-in link page, which a build without the flag leaves out (src/main.tsx) */
      env: { ...env, NODE_ENV: 'production', VITE_LOCAL_SIGN_IN: 'true' },
      /* its warnings only when it fails: execFileSync throws with them */
      stdio: 'pipe',
    })
  }
  console.log(`starting ${name} (${app.mode}) from ${checkout}…`)
  /* each pid is kept as it comes, so a start that fails stops the processes started before it */
  try {
    if (values.prod) {
      const prodEnv = {
        ...env,
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'doop-local-secret-not-for-production',
        STALL_EXIT_MS: '0',
      }
      app.pids.push(start([process.execPath, dotenv, server], dir, prodEnv, path.join(dir, 'server.log')))
    } else {
      app.pids.push(start([process.execPath, '--watch', dotenv, server], dir, env, path.join(dir, 'server.log')))
      app.pids.push(
        start(
          [process.execPath, vite, '--port', String(ports.web), '--strictPort'],
          checkout,
          env,
          path.join(dir, 'web.log'),
        ),
      )
    }
    writeApp(app)
    await waitFor(`http://127.0.0.1:${ports.api}/healthz`, app, 'the server')
    if (!values.prod) await waitFor(`http://localhost:${ports.web}/`, app, 'Vite')

    const emails = values.user?.length ? values.user : app.users.length ? app.users : [DEFAULT_USER]
    await addUsers(app, emails, values.onboarding)
    if (fresh) app.open = (await seed(values.seed, await signedIn(app, emails[0]!))) ?? '/'
    app.seeded = true
    writeApp(app)
    await report(app, emails[0]!, values)
  } catch (error) {
    await stop(app.pids.filter(started))
    writeApp({ ...app, pids: [] })
    throw error
  }
}

/** Makes the accounts the app does not have yet, each signed up and past the onboarding questionnaire, which
 *  would otherwise cover the canvas (`--onboarding` keeps it). */
async function addUsers(app: App, emails: string[], onboarding: boolean): Promise<void> {
  for (const email of emails) {
    if (app.users.includes(email)) continue
    const user = await signedIn(app, email)
    if (!onboarding) await user.api('PUT', '/api/me/onboarding', { role: null, intent: null })
    app.users.push(email)
  }
  writeApp(app)
}

async function report(app: App, email: string, opts: { 'no-sign-in'?: boolean; 'no-open'?: boolean }): Promise<void> {
  console.log(`\n${app.name}: ${app.url}${app.open}  (${app.mode}, from ${app.checkout})`)
  console.log(`accounts (password ${PASSWORD}): ${app.users.join(', ')}`)
  if (opts['no-sign-in']) return
  const link = await signInLink(app, email)
  if (opts['no-open']) console.log(`sign in as ${email}, once, within 2 minutes: ${link}`)
  else {
    openInBrowser(link)
    console.log(`opened, signed in as ${email}`)
  }
}

async function signIn(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { user: { type: 'string' }, 'no-open': { type: 'boolean', default: false } },
  })
  const app = named(positionals[0])
  if (!running(app)) throw new Error(`${app.name} is not running: \`bun run local up ${app.name}\``)
  const email = values.user ?? app.users[0] ?? DEFAULT_USER
  await addUsers(app, [email], false)
  await report(app, email, values)
}

/** The named app, or the current checkout's. */
function named(name: string | undefined): App {
  const checkout = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const label = name ? hostLabel(name) : defaultName(checkout)
  const app = readApp(label)
  if (!app) throw new Error(`no app ${label}: \`bun run local status\` lists them`)
  return app
}

function status(): void {
  const apps = allApps()
  if (!apps.length) return console.log('no apps: `bun run local up`')
  for (const app of apps)
    console.log(
      `${running(app) ? 'running' : 'stopped'}  ${app.name}  ${app.url}${app.open}  ${app.mode}  ${app.checkout}`,
    )
}

async function down(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { all: { type: 'boolean', default: false }, delete: { type: 'boolean', default: false } },
  })
  for (const { name } of values.all ? allApps() : [named(positionals[0])]) {
    /* under the app's lock, as `up` is, and from its record as it is then: an `up` restarting it meanwhile has
       finished, so what is stopped and deleted is what runs now, not what ran when this was asked */
    await locked(name, async () => {
      const app = readApp(name)
      if (!app) return
      await stop(app.pids.filter((pid) => ours(pid, app)))
      writeApp({ ...app, pids: [] })
      if (values.delete) rmSync(appDir(name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      console.log(`${name} stopped${values.delete ? ', its data deleted' : ''}`)
    })
  }
}

const [command, ...rest] = process.argv.slice(2)
try {
  if (command === 'up') await up(rest)
  else if (command === 'sign-in') await signIn(rest)
  else if (command === 'status') status()
  else if (command === 'down') await down(rest)
  else {
    console.log(
      readFileSync(import.meta.filename, 'utf8')
        .split('\n')
        .slice(0, 7)
        .join('\n'),
    )
    process.exitCode = command ? 1 : 0
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
