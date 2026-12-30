import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { startLocalActors } from 'durable-actors/dev'
import { actorTestFiles } from './actor-tests.ts'
const entrypoint = 'actors/actor.ts'

const root = fileURLToPath(new URL('../', import.meta.url))

export function testEnvironment(environment) {
  const env = { ...environment }
  const settings = new Set([
    'DATABASE_URL',
    'NODE_ENV',
    'PORT',
    'VITE_PORT',
    'TRUSTED_ORIGINS',
    'ADMIN_EMAILS',
    'SIGNUP_EMAIL_DOMAINS',
    'CANVAS_ACTORS_SIGNUP_CAP',
    'REQUIRE_EMAIL_VERIFICATION',
    'BUCKET',
    'ACCESS_KEY_ID',
    'SECRET_ACCESS_KEY',
    'ENDPOINT',
    'REGION',
    'EMAIL_FROM',
  ])
  for (const key of Object.keys(env)) {
    if (
      settings.has(key) ||
      (key.startsWith('DURABLE_ACTORS_') && !['DURABLE_ACTORS_BINARY', 'DURABLE_ACTORS_CACHE_DIR'].includes(key)) ||
      /^(BETTER_AUTH|ANTHROPIC|OPENAI|AZURE|SMTP|STRIPE|OIDC|GOOGLE|MICROSOFT|GITHUB_CLIENT|CONTEXT_DEV|DOOP_AGENT)_/.test(
        key,
      )
    )
      delete env[key]
  }
  return env
}

async function startManagedActors(options) {
  // The SDK spawns using process.env, not an options.env. Keep runtime download
  // overrides, but never inherit hosted storage/provider/credential settings.
  const inherited = {}
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('DURABLE_ACTORS_') && !['DURABLE_ACTORS_BINARY', 'DURABLE_ACTORS_CACHE_DIR'].includes(key)) {
      inherited[key] = process.env[key]
      delete process.env[key]
    }
  }
  try {
    return await startLocalActors(options)
  } finally {
    Object.assign(process.env, inherited)
  }
}

export async function prepareActors({ test = false, moveBack = false, environment = process.env } = {}) {
  if (test) environment = testEnvironment(environment)
  // Never supply a fresh local actor for a Postgres move. Let the flags command check the original settings.
  if (!test && (environment.DURABLE_ACTORS_CONTROL_PLANE_URL || (moveBack && environment.DATABASE_URL)))
    return { env: { ...environment }, stop: async () => {} }
  const temporary = test ? await mkdtemp(path.join(tmpdir(), 'doop-actors-')) : undefined
  const port = test ? 0 : Number(environment.DOOP_ACTORS_PORT || 7100)
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('DOOP_ACTORS_PORT must be an integer from 0 to 65535.')
  try {
    const runtime = await startManagedActors({
      project: root,
      entrypoint,
      projectId: 'local',
      apiKey: randomUUID(),
      port,
      dataDir: temporary || environment.DOOP_ACTORS_DATA_DIR || 'data/actors',
      startupTimeoutMs: 120_000,
    })
    console.log(`[actors] ${test ? 'Isolated test' : 'Local'} runtime ready at ${runtime.connection.controlPlaneUrl}`)
    let stopped
    return {
      env: {
        ...environment,
        DURABLE_ACTORS_CONTROL_PLANE_URL: runtime.connection.controlPlaneUrl,
        DURABLE_ACTORS_PROJECT_ID: runtime.connection.projectId,
        DURABLE_ACTORS_API_KEY: runtime.connection.apiKey || '',
      },
      closed: runtime.closed,
      stop: () =>
        (stopped ??= (async () => {
          await runtime.stop()
          if (temporary) await rm(temporary, { recursive: true, force: true })
        })()),
    }
  } catch (error) {
    if (temporary) await rm(temporary, { recursive: true, force: true })
    throw error
  }
}

/** Vitest's arguments for `test`: the ones given, and every file that needs the runtime unless
 *  they name files (`tests/` names them all). */
async function vitestArguments(args) {
  const { parseCLI } = await import('vitest/node')
  if (parseCLI(['vitest', 'run', ...args]).filter.length > 0) return args
  const files = actorTestFiles(root)
  // No file would mean the whole suite to vitest.
  if (files.length === 0) throw new Error('No test file needs the actor runtime.')
  console.log(`[actors] Test files that need the runtime:\n${files.map((file) => `  ${file}`).join('\n')}`)
  return [...files, ...args]
}

async function main() {
  const [mode, ...args] = process.argv.slice(2)
  if (!['dev', 'test', 'inspect', 'move-back'].includes(mode)) throw new Error('Unknown actor command.')
  const test = mode === 'test'
  // Do not import a developer's .env into CI/tests. Shell values still win in dev.
  if (!test) {
    try {
      process.loadEnvFile(path.join(root, '.env'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  const children = new Set()
  let actors
  let stopping = false

  function signalChild(child, signal) {
    if (!child.pid) return
    try {
      child.kill(signal)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }

  function childExited(child) {
    return new Promise((resolve) => {
      child.once('exit', resolve)
      if (child.exitCode !== null || child.signalCode !== null) resolve()
    })
  }

  async function stopChild(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const exited = childExited(child)
    signalChild(child, 'SIGTERM')
    const timer = setTimeout(() => signalChild(child, 'SIGKILL'), 3_000)
    try {
      await exited
    } finally {
      clearTimeout(timer)
    }
  }

  function forceExit(code) {
    for (const child of children) signalChild(child, 'SIGKILL')
    process.exit(code)
  }

  async function stop(code) {
    if (stopping) return
    stopping = true
    const forced = setTimeout(() => forceExit(code), 8_000)
    forced.unref()
    process.exitCode = code
    await Promise.all([...children].map(stopChild))
    // The runtime is in this process group, so Ctrl+C may already have stopped it.
    await actors?.stop().catch(() => {})
    clearTimeout(forced)
    process.exit(code)
  }
  let signals = 0
  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ])
    process.on(signal, () => {
      signals += 1
      if (signals > 1) forceExit(code)
      void stop(code).catch((/** @type {unknown} */ error) => {
        console.error(error)
        forceExit(1)
      })
    })

  function launch(command) {
    // Stay in the terminal's process group. A detached child calls setsid(), so
    // Ctrl+C never reaches it, and killing the launcher leaves the dev servers running.
    const child = spawn(process.execPath, command, { cwd: root, env: actors.env, stdio: 'inherit' })
    children.add(child)
    child.once('error', (error) => {
      children.delete(child)
      console.error(error)
      void stop(1)
    })
    child.once('exit', (code, signal) => {
      children.delete(child)
      if (!stopping) void stop(signal ? 1 : (code ?? 1))
    })
  }

  try {
    const testArguments = test ? await vitestArguments(args) : []
    actors = await prepareActors({ test, moveBack: mode === 'move-back' })
    if (stopping) {
      await actors.stop()
    } else {
      actors.closed?.then(
        () => {
          if (!stopping) {
            console.error('[actors] Runtime stopped unexpectedly.')
            void stop(1)
          }
        },
        (/** @type {unknown} */ error) => {
          if (stopping) return
          console.error(error)
          void stop(1)
        },
      )
      if (mode === 'dev') {
        launch(['--watch', 'server/index.ts'])
        launch(['node_modules/vite/bin/vite.js', '--strictPort', ...args])
      } else if (mode === 'inspect') launch(['scripts/actor-inspect.ts', ...args])
      else if (mode === 'move-back') launch(['scripts/feature-flags.ts', 'move-back', ...args])
      else launch(['node_modules/vitest/vitest.mjs', 'run', ...testArguments])
    }
  } catch (error) {
    console.error(error)
    await stop(1)
  }
  // Let child exit handlers finish before Node decides there is no more work.
  while (children.size) await delay(100)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
