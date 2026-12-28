/* The two builds the bench compares, each served the way production serves it: the working tree, and a git ref
   (origin/main by default) checked out once into the temp directory. Each build is the web app's production
   bundle (`vite build`) and the server from the same checkout, started with NODE_ENV=production on a copy of the
   seeded database. */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { freePort, serverCommand } from '../../tests/harness.ts'
import { viteBuild } from './vite-build.ts'

export const ROOT = path.join(import.meta.dirname, '..', '..')
export const WORK_DIR = privateDir(path.join(tmpdir(), 'doop-bench-canvas'))

/** `dir`, made for this account alone. The bench runs the server of a checkout it keeps there, so on a machine
 *  with a shared temp directory a folder someone else made, or may write to, is refused, not trusted. */
function privateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const made = lstatSync(dir)
  /* Windows has no owner or mode to read, and its temp directory is the account's own */
  const uid = process.getuid?.()
  if (uid === undefined) return dir
  if (!made.isDirectory() || made.uid !== uid || (made.mode & 0o022) !== 0)
    throw new Error(`${dir} is not a folder only this account can write to: remove it, or set TMPDIR to one that is`)
  return dir
}

export interface Build {
  /** what the table calls it: the ref's name, or "branch" for the working tree */
  label: string
  /** the checkout whose server/ runs */
  checkout: string
  /** its built web app */
  dist: string
}

function git(args: string[], cwd = ROOT): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/** The working tree, built again on every run (it is what changes between runs). */
export function workingTreeBuild(): Build {
  const dist = path.join(WORK_DIR, 'builds', 'working-tree', 'dist')
  rmSync(dist, { recursive: true, force: true })
  console.log('[bench] building the working tree')
  viteBuild(ROOT, dist)
  return { label: 'branch', checkout: ROOT, dist }
}

/** `ref` checked out and built once per commit, kept for later runs. It borrows the working tree's
 *  node_modules: when its lockfile differs, the bench says so, since the comparison then mixes dependencies. */
export function refBuild(ref: string): Build {
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`])
  /* named for how it is built too: builds made before analytics were left out are not reused */
  const checkout = path.join(WORK_DIR, 'builds', `${sha.slice(0, 12)}-no-analytics`)
  const dist = path.join(checkout, 'dist')
  if (!existsSync(path.join(dist, 'index.html'))) {
    console.log(`[bench] building ${ref} (${sha.slice(0, 7)}), kept for later runs`)
    if (existsSync(checkout)) {
      /* the link first (not recursive: only the link goes), or removing the checkout empties the working tree's
         own node_modules through it */
      rmSync(path.join(checkout, 'node_modules'), { force: true })
      git(['worktree', 'remove', '--force', checkout])
    }
    git(['worktree', 'prune'])
    git(['worktree', 'add', '--detach', checkout, sha])
    symlinkSync(path.join(ROOT, 'node_modules'), path.join(checkout, 'node_modules'), 'junction')
    viteBuild(checkout, dist)
  }
  if (readFileSync(path.join(checkout, 'bun.lock'), 'utf8') !== readFileSync(path.join(ROOT, 'bun.lock'), 'utf8'))
    console.warn(`[bench] warning: ${ref} has other dependencies than the working tree, and runs on the working tree's`)
  return { label: ref, checkout, dist }
}

/** The last migration a checkout knows: a seeded database is only reused by servers that agree on it. */
export function lastMigration(checkout: string): number {
  const journal = path.join(checkout, 'server', 'db', 'migrations', 'meta', '_journal.json')
  return (JSON.parse(readFileSync(journal, 'utf8')) as { entries: { idx: number }[] }).entries.at(-1)?.idx ?? 0
}

export interface Served {
  build: Build
  base: string
  stop(): Promise<void>
}

/** Start `build`'s server in production mode on a fresh copy of `seedData` (a PGlite data directory). */
export async function serve(build: Build, seedData: string, name: string): Promise<Served> {
  const runDir = path.join(WORK_DIR, 'runs', name)
  rmSync(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  mkdirSync(runDir, { recursive: true })
  cpSync(seedData, path.join(runDir, 'data'), { recursive: true })
  /* the server serves <cwd>/dist */
  symlinkSync(build.dist, path.join(runDir, 'dist'), 'junction')
  const port = await freePort()
  const base = `http://localhost:${port}`
  const start = serverCommand(path.join(WORK_DIR, 'compile-cache'), build.checkout)
  const proc: ChildProcess = spawn(start.command, start.args, {
    cwd: runDir,
    env: {
      ...process.env,
      ...start.env,
      NODE_ENV: 'production',
      PORT: String(port),
      BETTER_AUTH_URL: base,
      BETTER_AUTH_SECRET: 'doop-bench-canvas-secret-not-for-production',
      DATABASE_URL: '',
      DURABLE_ACTORS_CONTROL_PLANE_URL: '',
      POSTHOG_KEY: '',
      VITE_POSTHOG_KEY: '',
      GLASSRAY_API_KEY: '',
      SMTP_HOST: '',
      STALL_EXIT_MS: '0',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let log = ''
  proc.stderr?.on('data', (chunk: Buffer) => (log = (log + chunk.toString()).slice(-4000)))
  const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
  async function stop(): Promise<void> {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill()
    await exited
  }
  const deadline = Date.now() + 120_000
  try {
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`${build.label}'s server exited at start:\n${log}`)
      if (Date.now() > deadline) throw new Error(`${build.label}'s server did not answer within 2 minutes:\n${log}`)
      const ok = await fetch(`${base}/healthz`).then(
        (res) => res.ok,
        () => false,
      )
      if (ok) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  } catch (err) {
    /* the caller never got a server to stop: one still running would outlive the bench and hold its port */
    await stop()
    throw err
  }
  return { build, base, stop }
}
