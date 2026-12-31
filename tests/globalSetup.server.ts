import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { TestProject, Vitest } from 'vitest/node'
import type { BrowserRig } from './browser.ts'
import { boot, buildTemplate, type Server, type ServerAddress } from './harness.ts'
import { sweepLeftovers } from './leftovers.ts'
import { requireNodeVersion } from './nodeVersion.ts'

/* The global setup of the projects whose files start servers (vite.config.ts): the migrated
   PGlite template every integration server is copied from, and one compile cache for the run
   (the first server parses the source, the rest load its code). The browser projects' setup
   (tests/globalSetup.browser.ts) provides the same template. A run of unit files builds none. */

const ROOT = path.resolve(import.meta.dirname, '..')

interface RunSetup {
  template?: Promise<{ dir: string; compileCache: string }>
  /** the servers lent to test files (sharedServer() in tests/harness.ts) */
  pool?: Promise<ServerPool>
  rig?: Promise<BrowserRig | null>
  /** the Chromiums and profiles killed runs left (tests/leftovers.ts), swept once per run */
  chromiumSweep?: Promise<void>
  /** this run's own folders, removed at its end */
  made: string[]
}

/** What the projects' setups share, built once per run however many projects ask. Vitest loads
 *  a global setup file afresh for every project that names it, so this lives on the process
 *  rather than in a module variable. */
export function runSetup(): RunSetup {
  const run = globalThis as typeof globalThis & { doopTestRun?: RunSetup }
  run.doopTestRun ??= { made: [] }
  return run.doopTestRun
}

/** A run whose files start servers or Chromium sweeps what killed runs left of either; a unit run
 *  skips the process listing it takes (tests/globalSetup.ts sweeps the temp folders). */
export function sweepChromiums(): void {
  runSetup().chromiumSweep ??= sweepLeftovers('chromium')
}

export async function provideTemplate(project: TestProject): Promise<void> {
  requireNodeVersion()
  sweepChromiums()
  const run = runSetup()
  run.template ??= (async () => {
    const hash = freshBuilds() ? undefined : templateKey()
    const compileCache = keptCompileCache(hash)
    const dir = await keptBuild(
      'template',
      () => hash,
      (into) => buildTemplate(into, compileCache),
    )
    return { dir, compileCache }
  })()
  const { dir, compileCache } = await run.template
  run.pool ??= servePool(dir, compileCache, project.vitest)
  const pool = await run.pool
  /* a rerun in watch mode starts on new servers: the old ones run the code as it was, and hold
     the accounts the files made last time */
  project.onTestsRerun(() => pool.retire())
  project.provide('templateDir', dir)
  project.provide('compileCache', compileCache)
  project.provide('serverPool', pool.url)
}

/* every project that provided the template tears down; the first one stops the shared servers,
   removes the run's folders and waits out its sweep */
export async function removeTemplate(): Promise<void> {
  const run = runSetup()
  const pool = run.pool
  run.pool = undefined
  await (await pool)?.close()
  for (const dir of run.made.splice(0)) rmSync(dir, { recursive: true, force: true })
  run.template = undefined
  await run.chromiumSweep
}

interface ServerPool {
  url: string
  /** stops every server, after naming the files that failed on one another file had used; the
   *  next lend boots a new one */
  retire(): Promise<void>
  /** retires the servers and stops lending */
  close(): Promise<void>
}

interface PooledServer {
  id: number
  booted: Promise<Server>
  /** the test files it was lent to, in order; the last one holds it while `lent` */
  files: string[]
  lent: boolean
}

// The pool outlives individual test workers, so its servers must be children of the main Vitest process.
async function servePool(templateDir: string, compileCache: string, vitest: Vitest): Promise<ServerPool> {
  let servers: PooledServer[] = []
  let boots = 0
  const answers = async ({ booted }: PooledServer) => {
    try {
      return (await fetch(`${(await booted).base}/healthz`, { signal: AbortSignal.timeout(5_000) })).ok
    } catch {
      return false
    }
  }
  const lend = async (file: string): Promise<ServerAddress & { id: number }> => {
    let pooled = servers.find((server) => !server.lent)
    if (pooled) {
      pooled.lent = true
      /* still held, so it is never lent again */
      if (!(await answers(pooled))) return lend(file)
    } else {
      pooled = { id: ++boots, booted: boot({}, undefined, templateDir, compileCache), files: [], lent: true }
      servers.push(pooled)
    }
    pooled.files.push(file)
    const { base, port, startupUrl, dataDir } = await pooled.booted
    return { id: pooled.id, base, port, startupUrl, dataDir }
  }
  const service = createServer((req, res) => {
    void (async () => {
      let body = ''
      for await (const chunk of req) body += String(chunk)
      const asked = JSON.parse(body || '{}') as { file?: string; id?: number }
      if (req.url === '/lend') return lend(asked.file ?? 'an unnamed file')
      /* a server retired meanwhile is gone already */
      if (req.url === '/return')
        return void servers.forEach((server) => server.id === asked.id && (server.lent = false))
      throw new Error(`not a pool request: ${req.method} ${req.url} ${body}`)
    })().then(
      (answer) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer ?? {})),
      (error: unknown) => res.writeHead(500).end(String(error instanceof Error ? (error.stack ?? error) : error)),
    )
  })
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve))
  const address = service.address()
  if (!address || typeof address === 'string') throw new Error('the server pool did not bind')
  /* taken from the pool at once, so the projects' handlers of one rerun stop each server once */
  const retire = async () => {
    const retired = servers
    servers = []
    reportSharedFailures(retired, vitest)
    await Promise.all(retired.map(async ({ booted }) => (await booted.catch(() => undefined))?.stop()))
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    retire,
    async close() {
      service.close()
      await retire()
    },
  }
}

/** Names each test file that failed on a shared server after other files had used it, and those
 *  files: what they left behind (an account, a spent rate limit) is the first suspect. */
function reportSharedFailures(servers: PooledServer[], vitest: Vitest): void {
  const failed = new Set(
    vitest.state
      .getFiles()
      .filter((file) => file.result?.state === 'fail')
      .map((file) => file.filepath),
  )
  const name = (file: string) => path.relative(ROOT, file)
  for (const { id, files } of servers)
    files.forEach((file, index) => {
      if (!failed.has(file) || index === 0) return
      console.error(
        `${name(file)} failed on shared server ${id}, after ${files.slice(0, index).map(name).join(', ')}. ` +
          `Run it on a server of its own with DOOP_TEST_OWN_SERVER=1 to see whether one of those broke it.`,
      )
    })
}

// Concurrent runs may build the same key. Publish by renaming a complete directory so readers never copy a partial build.
export async function keptBuild(
  name: string,
  key: () => string | undefined,
  build: (dir: string) => Promise<void>,
): Promise<string> {
  const hash = freshBuilds() ? undefined : key()
  const own = () => {
    const dir = mkdtempSync(path.join(tmpdir(), `doop-test-${name}-`))
    runSetup().made.push(dir)
    return dir
  }
  if (!hash) {
    const dir = own()
    await build(dir)
    return dir
  }
  const kept = path.join(tmpdir(), `doop-test-cache-${name}-${hash}`)
  if (existsSync(kept)) {
    const dir = own()
    try {
      const now = new Date()
      utimesSync(kept, now, now)
      cpSync(kept, dir, { recursive: true })
      return dir
    } catch {
      /* swept since it was found: build this run's own */
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir)
      await build(dir)
      return dir
    }
  }
  const building = mkdtempSync(`${kept}-build-`)
  try {
    await build(building)
  } catch (error) {
    rmSync(building, { recursive: true, force: true })
    throw error
  }
  /* a build made now is used straight from its place: a sweep takes only one unused for hours */
  try {
    renameSync(building, kept)
    return kept
  } catch {
    /* another run's build landed first (theirs is the same), or Windows still holds a handle in
       ours: either way this run uses what there is and removes its own at its end */
    runSetup().made.push(building)
    return existsSync(kept) ? kept : building
  }
}

function freshBuilds(): boolean {
  return !!process.env.CI || process.env.DOOP_TEST_FRESH_BUILDS === '1'
}

function keptCompileCache(hash: string | undefined): string {
  if (!hash) {
    const dir = mkdtempSync(path.join(tmpdir(), 'doop-test-compile-cache-'))
    runSetup().made.push(dir)
    return dir
  }
  const dir = path.join(tmpdir(), `doop-test-cache-compile-${hash}`)
  mkdirSync(dir, { recursive: true })
  const now = new Date()
  utimesSync(dir, now, now)
  return dir
}

/** A hash of the files under `paths` (repository-relative) as they are on disk, tracked or not,
 *  and of `extra`; undefined when git cannot list them. Tracked files come from git's index, and
 *  the ones that differ from it (and the untracked ones git does not ignore) are read. */
export function sourceKey(paths: string[], extra: string[]): string | undefined {
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    const hash = createHash('sha256')
    hash.update(git('ls-files', '-s', '-z', '--', ...paths))
    const changed = git('ls-files', '-m', '-o', '--exclude-standard', '-z', '--', ...paths)
    for (const file of [...new Set(changed.split('\0').filter(Boolean))].sort()) {
      hash.update(`\0${file}\0`)
      try {
        hash.update(readFileSync(path.join(ROOT, file)))
      } catch {
        hash.update('\0not a file') // deleted, or a nested checkout
      }
    }
    for (const line of extra) hash.update(`\0${line}`)
    return hash.digest('hex').slice(0, 16)
  } catch {
    return undefined
  }
}

/** The ignored files under `paths` (build output such as public/cli), by size and modified time. */
export function ignoredFiles(paths: string[]): string[] {
  const listed = execFileSync('git', ['ls-files', '-o', '-i', '--exclude-standard', '-z', '--', ...paths], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  })
  return listed
    .split('\0')
    .filter(Boolean)
    .sort()
    .map((file) => {
      const { size, mtimeMs } = statSync(path.join(ROOT, file))
      return `${file} ${size} ${mtimeMs}`
    })
}

/* The template is what a server's first boot leaves: the migrations, and the rows the boot seeds
   (backgrounds.json). So its key is the server's code and what it imports (shared/, generated/,
   actors/ and the packages, through the lockfile), how the template is built, and the variables
   the server reads, all through server/env.ts. */
function templateKey(): string | undefined {
  const envNames = new Set(readFileSync(path.join(ROOT, 'server', 'env.ts'), 'utf8').match(/\b[A-Z][A-Z0-9_]{2,}\b/g))
  const env = [...envNames]
    .sort()
    .filter((name) => process.env[name] !== undefined)
    .map((name) => `${name}=${process.env[name]}`)
  return sourceKey(
    [
      'server',
      'shared',
      'generated',
      'actors',
      'package.json',
      'bun.lock',
      'tests/harness.ts',
      'tests/globalSetup.server.ts',
    ],
    [process.version, process.platform, ...env],
  )
}

export { provideTemplate as setup, removeTemplate as teardown }
