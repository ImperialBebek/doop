/* `bun run bench:canvas [--quick] [--base=origin/main] [--canvas=a,b] [--gestures=a,b] [--rounds=N]`: how the
   canvas feels in the browser, the working tree against a git ref, in a real Chrome window. Runs alternate between
   the two builds (base, branch, branch, base, …) so a busy machine slows both alike; each row prints the median of
   the rounds and their range, and a branch row whose range does not meet the base's is marked better or worse. Full mode plays
   every canvas, --quick one canvas, three rounds each. Not part of `bun run test` or CI. See .context/reference/operations.md, Canvas bench. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { analyse, ensureReferences, type Blank } from './blank.ts'
import { launch } from './browser.ts'
import { ROOT, WORK_DIR, lastMigration, refBuild, serve, workingTreeBuild, type Served } from './builds.ts'
import { GESTURES, run, type Gesture, type RunData } from './run.ts'
import {
  COMPONENT_VIEWS,
  EMAIL,
  PASSWORD,
  canvasNames,
  ensureSeed,
  startAssetServer,
  type SeededCanvas,
} from './seed.ts'

const { values: args } = parseArgs({
  options: {
    quick: { type: 'boolean', default: false },
    base: { type: 'string', default: 'origin/main' },
    canvas: { type: 'string' },
    gestures: { type: 'string' },
    rounds: { type: 'string' },
  },
})
const allGestures = Object.keys(GESTURES) as Gesture[]
const gestures = args.gestures ? (args.gestures.split(',') as Gesture[]) : allGestures
for (const g of gestures) if (!allGestures.includes(g)) throw new Error(`no gesture ${g}: ${allGestures.join(', ')}`)
const canvases = args.canvas ? args.canvas.split(',') : args.quick ? canvasNames().slice(0, 1) : canvasNames()
for (const c of canvases) if (!canvasNames().includes(c)) throw new Error(`no canvas ${c}: ${canvasNames().join(', ')}`)
const rounds = Number(args.rounds ?? 3)

/** The gestures a canvas's runs play: the edit where the canvas names a frame to edit, and on the
 *  component canvas's views nothing else (they are there for their opens); the other canvases play the rest. */
function playedOn(name: string, canvas: SeededCanvas): Gesture[] {
  return gestures.filter((g) => (g === 'edit' ? canvas.editFrame !== undefined : !COMPONENT_VIEWS.includes(name)))
}

/** What one run measured, by row name. */
type Measured = Record<string, number | null>

interface Row {
  name: string
  unit: string
  /** whether a smaller number is the better one */
  lower: boolean
  /** the smallest change that counts, whatever the range says: one frame at 60 Hz for a time (two for the camera
   *  stopping, which lands on a frame boundary), 3 fps, a fifth of a frame-second, 10% of a core, 50 MB */
  floor: number
}

/** The table's rows, for the gestures a run played (`played`). */
function rowsFor(played: (g: Gesture) => boolean): Row[] {
  const rows: Row[] = [
    { name: 'open: every frame in', unit: 'ms', lower: true, floor: 100 },
    { name: 'open: screen complete', unit: 'ms', lower: true, floor: 100 },
    { name: 'open: longest task', unit: 'ms', lower: true, floor: 16 },
    { name: 'open: Chrome memory', unit: 'MB', lower: true, floor: 50 },
  ]
  for (const g of gestures) {
    if (!played(g)) continue
    const label = GESTURES[g].label
    rows.push(
      { name: `${label}: fps`, unit: 'fps', lower: false, floor: 3 },
      { name: `${label}: worst frame`, unit: 'ms', lower: true, floor: 16 },
    )
    if (GESTURES[g].camera) rows.push({ name: `${label}: camera still after`, unit: 'ms', lower: true, floor: 33 })
    if (g === 'pages') rows.push({ name: `${label}: next page in`, unit: 'ms', lower: true, floor: 100 })
    if (g === 'edit') rows.push({ name: `${label}: save answered`, unit: 'ms', lower: true, floor: 100 })
    /* a dragged frame leaves its place empty, which is no blank frame */
    if (g !== 'drag') rows.push({ name: `${label}: blank frames`, unit: 'frame-s', lower: true, floor: 0.2 })
  }
  rows.push(
    { name: 'idle: CPU', unit: '% of a core', lower: true, floor: 10 },
    { name: 'memory at the end', unit: 'MB', lower: true, floor: 50 },
  )
  return rows
}

function measure(data: RunData, blank: Blank): Measured {
  const { raf, camera, longtasks } = data.probe
  const out: Measured = {}
  const open = data.windows.open!
  out['open: every frame in'] = data.docsMs === null ? null : Math.round(data.docsMs)
  out['open: screen complete'] = blank.completeMs
  out['open: longest task'] = Math.max(
    0,
    ...longtasks.filter((l) => l.t >= open.start && l.t <= open.end).map((l) => l.ms),
  )
  out['open: Chrome memory'] = data.openMemoryMB
  for (const g of gestures) {
    const w = data.windows[g]
    if (!w) continue
    const label = GESTURES[g].label
    /* a key press has no input to time: its whole window counts */
    const until = w.inputEnd - w.start > 100 ? w.inputEnd : w.end
    const frames = raf.filter((t) => t >= w.start && t <= w.end)
    out[`${label}: fps`] = Math.round((raf.filter((t) => t >= w.start && t <= until).length / (until - w.start)) * 1000)
    out[`${label}: worst frame`] = Math.round(Math.max(0, ...frames.slice(1).map((t, i) => t - frames[i]!)))
    if (GESTURES[g].camera) {
      const moved = camera.filter((c) => c.t >= w.start && c.t <= w.end).at(-1)
      out[`${label}: camera still after`] = moved ? Math.max(0, Math.round(moved.t - w.inputEnd)) : 0
    }
    if (g === 'pages') out[`${label}: next page in`] = data.pageDocsMs
    if (g === 'edit') out[`${label}: save answered`] = data.saveMs
    out[`${label}: blank frames`] = blank.seconds[g] ?? null
  }
  out['idle: CPU'] = data.idleCpuPct
  out['memory at the end'] = data.memoryMB
  return out
}

/** The share of the machine's CPU in use over `ms`, from the operating system's counters. */
async function machineLoad(ms: number): Promise<number> {
  const read = () =>
    cpus().reduce(
      (t, c) => ({
        busy: t.busy + c.times.user + c.times.sys + c.times.irq,
        all: t.all + Object.values(c.times).reduce((a, b) => a + b, 0),
      }),
      { busy: 0, all: 0 },
    )
  const a = read()
  await new Promise((resolve) => setTimeout(resolve, ms))
  const b = read()
  return (b.busy - a.busy) / Math.max(1, b.all - a.all)
}

async function signIn(base: string): Promise<Map<string, string>> {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  })
  if (!res.ok) throw new Error(`sign-in on ${base}: ${res.status} ${await res.text()}`)
  return new Map(
    res.headers.getSetCookie().map((c) => {
      const [pair = ''] = c.split(';')
      const at = pair.indexOf('=')
      return [pair.slice(0, at).trim(), pair.slice(at + 1).trim()] as [string, string]
    }),
  )
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length / 2
  return Number.isInteger(mid) ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[Math.floor(mid)]!
}

/** `failed`: runs that measured nothing for the row (a load timed out, the screen never completed). */
function cell(values: number[], failed: number): string {
  const note = failed ? ` (${failed} failed)` : ''
  if (!values.length) return failed ? `failed${note}` : '–'
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const f = (v: number) => (Math.abs(v) >= 10 ? Math.round(v).toLocaleString('en-US') : String(Number(v.toFixed(2))))
  return (lo === hi ? f(lo) : `${f(median(values))} (${f(lo)}–${f(hi)})`) + note
}

/** Better or worse when every branch run is outside the range the base showed against itself (the two ranges do
 *  not meet), and the medians differ by at least the row's floor and 10% of the base's. Fewer than three runs a
 *  side give no verdict (two against two miss each other by chance one time in three), nor does a failed run, which
 *  leaves the range unknown. */
function verdict(row: Row, base: number[], branch: number[], failed: number): string {
  if (failed || base.length < 3 || branch.length < 3) return ''
  if (Math.abs(median(branch) - median(base)) < Math.max(row.floor, Math.abs(median(base)) * 0.1)) return ''
  const above = Math.min(...branch) > Math.max(...base)
  const below = Math.max(...branch) < Math.min(...base)
  if (!above && !below) return ''
  return above !== row.lower ? 'better' : '**worse**'
}

const started = Date.now()
const base = refBuild(args.base)
const branch = workingTreeBuild()
if (lastMigration(base.checkout) !== lastMigration(ROOT))
  console.warn(
    `[bench] warning: ${args.base} and the working tree have other migrations; both run on the working tree's database`,
  )
const assets = await startAssetServer()
const seed = await ensureSeed()
/* before the bench's own browser: the references have one of their own, on the same profile folder */
for (const name of canvases) await ensureReferences(seed.canvases[name]!)
const served: Served[] = []
const browser = await launch()
const results: Record<string, Record<string, Measured[]>> = {}
/** each run's windows and camera log, for a closer look at a surprising row */
const raw: unknown[] = []
let busyRuns = 0
let runCount = 0
try {
  /* one at a time, so a server that started is stopped even when the next one fails to */
  served.push(await serve(base, seed.data, 'base'))
  served.push(await serve(branch, seed.data, 'branch'))
  const cookies = new Map(await Promise.all(served.map(async (s) => [s, await signIn(s.base)] as const)))
  /* one unmeasured open per build: the browser's first load of an app pays for what later ones reuse */
  for (const s of served) await run(browser, s.base, cookies.get(s)!, seed.canvases[canvases[0]!]!, [])
  for (let round = 0; round < rounds; round++)
    for (const name of canvases) {
      const canvas = seed.canvases[name]!
      const order = round % 2 ? [...served].reverse() : served
      for (const s of order) {
        const load = await machineLoad(1000)
        if (load > 0.3) busyRuns++
        runCount++
        const data = await run(browser, s.base, cookies.get(s)!, canvas, playedOn(name, canvas))
        const measured = measure(data, await analyse(data, canvas, data.viewportWidth))
        ;((results[name] ??= {})[s.build.label] ??= []).push(measured)
        raw.push({
          canvas: name,
          build: s.build.label,
          round,
          windows: data.windows,
          camera: data.probe.camera,
          measured,
        })
        console.log(`[bench] round ${round + 1}/${rounds} ${name} ${s.build.label}: done`)
      }
    }
} finally {
  await browser.close()
  await Promise.all(served.map((s) => s.stop()))
  assets.close()
}

mkdirSync(path.join(WORK_DIR, 'results'), { recursive: true })
const resultsFile = path.join(WORK_DIR, 'results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
writeFileSync(resultsFile, JSON.stringify({ base: args.base, rounds, gestures, results, runs: raw }))

console.log(
  `\ncanvas bench: ${args.base} against the working tree, ${rounds} rounds, ${cpus()[0]?.model ?? 'unknown CPU'}, ${process.platform}.`,
)
if (busyRuns)
  console.log(
    `warning: the machine was busy (over 30% CPU) before ${busyRuns} of ${runCount} runs; treat close rows with care.`,
  )
for (const name of canvases) {
  const byBuild = results[name]!
  const sample = byBuild[branch.label]?.[0]
  if (!sample) continue
  console.log(`\n### ${name}\n\n| | ${args.base} | branch | |\n| --- | --: | --: | --- |`)
  const rows = rowsFor((g) => sample[`${GESTURES[g].label}: fps`] !== undefined)
  for (const row of rows) {
    /* null: the run measured nothing for the row */
    const runs = (label: string) => (byBuild[label] ?? []).map((m) => m[row.name]).filter((v) => v !== undefined)
    const numbers = (values: (number | null)[]) => values.filter((v): v is number => v !== null)
    const a = runs(base.label)
    const b = runs(branch.label)
    const failedA = a.length - numbers(a).length
    const failedB = b.length - numbers(b).length
    console.log(
      `| ${row.name} (${row.unit}) | ${cell(numbers(a), failedA)} | ${cell(numbers(b), failedB)} | ${verdict(row, numbers(a), numbers(b), failedA + failedB)} |`,
    )
  }
}
console.log(`\n(${((Date.now() - started) / 60_000).toFixed(1)} min in all; raw results in ${resultsFile})`)
