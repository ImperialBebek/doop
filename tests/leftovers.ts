import { execFile } from 'node:child_process'
import { readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

// A killed run skips teardown. Its Chromium children can survive under a system subreaper instead of PID 1.

const FOLDER_MIN_AGE_MS = 3 * 60 * 60_000
const SNAPSHOT_MIN_AGE_MS = 24 * 60 * 60_000
const PROFILE_MIN_AGE_MS = 10 * 60_000
const TEST_FOLDER = /^doop-test-/
const PGLITE_SNAPSHOT = /^doop-pglite-unit-[0-9a-f]+\.tar(\.[0-9a-f-]+\.tmp)?$/
const PROFILE = /puppeteer_dev_chrome_profile-[A-Za-z0-9]+/
/* the runtimes that launch Chromium for the suite and the app (`nodejs` is Debian's name for node) */
const LAUNCHERS = new Set(['node', 'nodejs', 'bun'])

export interface RunningProcess {
  pid: number
  ppid: number
  /** empty when the process is not one this module cares about */
  commandLine: string
  /** a node or bun process, which a live Chromium's parent is */
  launcher: boolean
}

export interface TempFolder {
  name: string
  modifiedMs: number
}

interface Plan {
  /** orphaned headless Chromium browser processes, by pid */
  end: number[]
  /** folder names in the temp directory */
  remove: string[]
}

/** Which processes to end and which temp folders to delete, from a snapshot of both. */
export function planCleanup(processes: RunningProcess[], folders: TempFolder[], now: number): Plan {
  const byPid = new Map(processes.map((process) => [process.pid, process]))
  const orphaned = (ppid: number) => !byPid.get(ppid)?.launcher
  const end = processes
    .filter(({ ppid, commandLine }) => isHeadlessBrowser(commandLine) && orphaned(ppid))
    .map(({ pid }) => pid)
  const ending = new Set(end)
  /* a profile stays in use while any process that names it lives, aside from the browsers being
     ended and their renderers and helpers, which go with them */
  const inUse = new Set(
    processes.flatMap(({ pid, ppid, commandLine }) => {
      const profile = ending.has(pid) || ending.has(ppid) ? null : PROFILE.exec(commandLine)?.[0]
      return profile ? [profile] : []
    }),
  )
  const remove = folders
    .filter(({ name, modifiedMs }) => expired(name, now - modifiedMs, inUse))
    .map(({ name }) => name)
  return { end, remove }
}

/* whether a temp entry of `age` ms is one to delete; a puppeteer profile only when no live process names it */
function expired(name: string, age: number, profilesInUse: Set<string>): boolean {
  if (TEST_FOLDER.test(name)) return age > FOLDER_MIN_AGE_MS
  if (PGLITE_SNAPSHOT.test(name)) return age > SNAPSHOT_MIN_AGE_MS
  const profile = PROFILE.exec(name)?.[0]
  return profile === name && !profilesInUse.has(profile) && age > PROFILE_MIN_AGE_MS
}

/* the browser process itself: its renderers and helpers carry a --type and go when it does */
function isHeadlessBrowser(commandLine: string): boolean {
  return PROFILE.test(commandLine) && /--headless\b/.test(commandLine) && !/--type=/.test(commandLine)
}

const run = promisify(execFile)

/* the command line only for processes that name a puppeteer profile, the program name for the rest,
   so the output stays small */
const WINDOWS_PROCESSES = [
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId,",
  "$(if ($_.CommandLine -like '*puppeteer_dev_chrome_profile-*') { $_.CommandLine } else { $_.Name }) }",
].join('\n')

/** Every running process: which ones are node, and the command line of those naming a puppeteer profile. */
export async function listProcesses(): Promise<RunningProcess[]> {
  const { stdout } =
    process.platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESSES], {
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
        })
      : await run('ps', ['-A', '-o', 'pid=,ppid=,args='], { maxBuffer: 64 * 1024 * 1024 })
  return parseProcessList(stdout)
}

/** Lines of `pid ppid command line` (`pid ppid name` on Windows), as both process listings print them. */
export function parseProcessList(output: string): RunningProcess[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line)
    if (!match) return []
    const commandLine = match[3] ?? ''
    return [
      {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        commandLine: PROFILE.test(commandLine) ? commandLine : '',
        launcher: LAUNCHERS.has(programOf(commandLine)),
      },
    ]
  })
}

/* `/usr/bin/node server.js`, `node.exe` -> `node` */
function programOf(commandLine: string): string {
  const first = commandLine.split(/\s/, 1)[0] ?? ''
  const file = first.replaceAll('"', '').split(/[\\/]/).pop() ?? ''
  return file.replace(/\.exe$/i, '').toLowerCase()
}

/** What a sweep looks at: `temp` the test folders and PGlite dumps, `chromium` the orphaned
 *  Chromiums and the puppeteer profiles, `all` both. */
export type SweepScope = 'temp' | 'chromium' | 'all'

/* the temp directory's entries this sweep may delete */
async function listFolders(dir: string, scope: SweepScope): Promise<TempFolder[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const candidates = entries.filter((entry) => {
    const temp =
      (entry.isDirectory() && TEST_FOLDER.test(entry.name)) || (entry.isFile() && PGLITE_SNAPSHOT.test(entry.name))
    const profile = entry.isDirectory() && PROFILE.test(entry.name)
    return scope === 'all' ? temp || profile : scope === 'temp' ? temp : profile
  })
  const folders = await Promise.all(
    candidates.map(async ({ name }) => {
      try {
        const { mtimeMs } = await stat(path.join(dir, name))
        return [{ name, modifiedMs: mtimeMs }]
      } catch {
        return [] /* gone since the listing */
      }
    }),
  )
  return folders.flat()
}

/** Ends `pids` and answers how many are gone afterwards, warning about any that are not. */
async function endProcesses(pids: number[]): Promise<number> {
  if (process.platform === 'win32') {
    /* /T takes the browser's renderers and helpers with it; a pid already gone only fails its own line */
    for (let start = 0; start < pids.length; start += 50) {
      const batch = pids.slice(start, start + 50).flatMap((pid) => ['/PID', String(pid)])
      await run('taskkill', ['/F', '/T', ...batch], { windowsHide: true }).catch(() => undefined)
    }
  } else {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already gone, or not ours to end: counted below */
      }
    }
  }
  const survivors = pids.filter(isRunning)
  if (survivors.length)
    console.warn(`[tests] could not end ${survivors.length} orphaned Chromium(s): pid ${survivors.join(', ')}`)
  return pids.length - survivors.length
}

/* signal 0 only asks whether the process exists */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const NO_PROFILES = new Set<string>()
const KEPT_BUILD = /^doop-test-cache-/

/* renamed to a name no run looks for, which the next sweep still deletes if this one cannot */
async function moveAside(dir: string, name: string): Promise<string> {
  const aside = `doop-test-removing-${Math.random().toString(36).slice(2)}`
  await rename(path.join(dir, name), path.join(dir, aside))
  return aside
}

/* a few at a time: the backlog can be thousands of folders, and the disk is shared with the run */
async function removeFolders(dir: string, names: string[]): Promise<number> {
  let removed = 0
  const queue = [...names]
  const worker = async () => {
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      try {
        /* a backlog takes a while, and a run may have touched a kept build since the listing */
        if (!expired(name, Date.now() - (await stat(path.join(dir, name))).mtimeMs, NO_PROFILES)) continue
        /* a kept build is moved aside first, so a run never starts on one half deleted */
        const target = KEPT_BUILD.test(name) ? await moveAside(dir, name) : name
        await rm(path.join(dir, target), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
        removed += 1
      } catch {
        /* a file still held open: the next sweep gets it */
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker))
  return removed
}

interface Cleaned {
  ended: number
  removed: number
}

/** Ends orphaned test Chromiums and deletes old test folders in `dir`, or only one of the two
 *  (`scope`); never throws. A test passes its own `list`, so it never ends this machine's processes. */
export async function cleanUpLeftovers(
  dir = tmpdir(),
  list = listProcesses,
  scope: SweepScope = 'all',
): Promise<Cleaned> {
  try {
    const [processes, folders] = await Promise.all([scope === 'temp' ? [] : list(), listFolders(dir, scope)])
    const { end, remove } = planCleanup(processes, folders, Date.now())
    const ended = await endProcesses(end)
    return { ended, removed: await removeFolders(dir, remove) }
  } catch (error) {
    console.warn(`[tests] could not clean up after killed runs: ${(error as Error).message}`)
    return { ended: 0, removed: 0 }
  }
}

/** Cleans up what `scope` names, and says so in one line when there was something. */
export async function sweepLeftovers(scope: SweepScope = 'all'): Promise<void> {
  const { ended, removed } = await cleanUpLeftovers(tmpdir(), listProcesses, scope)
  if (ended || removed)
    console.log(`[tests] cleaned up after killed runs: ended ${ended} Chromium(s), deleted ${removed} temp folder(s)`)
}
