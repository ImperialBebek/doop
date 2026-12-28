/* The bench's database: a synthetic data set, built once per scale and kept in the
   temp directory (`doop-bench-seed-*`), so a run only copies it.

   Two steps. First a real server on an empty database: the bench account signs up, takes an agent
   key, and an agent builds the "model" canvas over MCP (tokens, 20 components, 60 frames that use
   them), so its rows are exactly what the server writes, and the component-heavy canvas
   (component-canvas.ts) the same way. Then, with the server stopped, plain SQL on the same PGlite
   directory fans the model out: probe canvases (exact copies, opened by the scenarios), a few very
   large ones, and thousands of background canvases whose counts of frames, components, revisions,
   tokens, guidelines, activity, tasks, comments and decisions follow the distributions below.
   Each round that opens or changes a component-heavy canvas gets a separate copy. Scale changes the count but
   the per-canvas shape is the same at every scale. */
import { PGlite } from '@electric-sql/pglite'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { boot, type Server } from '../../tests/harness.ts'
import { buildComponentCanvas } from './component-canvas.ts'
import { benchEnv, mcpCall, signedIn } from './server.ts'

/** Bump when the seed's shape changes, so cached seeds are rebuilt. */
const SEED_VERSION = 6
const BASE_CANVASES = 18_652
const BASE_LARGEST = 18_011
/** a few very large canvases, each opened cold once */
const LARGE_CANVASES = 5
const AGENT = 'Bench Agent'
export const BENCH_PASSWORD = 'password12345' // the harness's sign-up password

export interface Seed {
  dir: string
  email: string
  agentKey: string
  /** opened cold one each by the scenarios: exact copies of the model canvas */
  probes: string[]
  /** a few very large canvases, opened cold once each */
  large: string[]
  largeFrames: number
  /** exact copies of the component-heavy canvas (component-canvas.ts), one used up per round */
  componentCanvases: string[]
  /** the account that owns them, and its agent key */
  componentAccount: { email: string; agentKey: string }
  counts: Record<string, number>
}

/** The cached seed for `scale`, built when missing (or when `fresh`). */
export async function ensureSeed(
  scale: number,
  probes: number,
  componentCopies: number,
  compileCache: string,
  fresh: boolean,
): Promise<Seed> {
  const dir = path.join(
    tmpdir(),
    `doop-bench-seed-v${SEED_VERSION}-${lastMigration()}-s${scale}-p${probes}-c${componentCopies}`,
  )
  const manifest = path.join(dir, 'bench.json')
  if (fresh) rmSync(dir, { recursive: true, force: true })
  const cached = () => ({ ...(JSON.parse(readFileSync(manifest, 'utf8')) as Seed), dir })
  if (existsSync(manifest)) return cached()
  rmSync(dir, { recursive: true, force: true })
  /* built in a directory of its own and moved into place when whole, so two runs building the same
     seed at once never share one database; the second to finish keeps the first's */
  const building = mkdtempSync(`${dir}-building-`)
  const started = Date.now()
  console.log(`[bench] building the seed at scale ${scale} in ${building} (kept for later runs)`)
  try {
    const model = await buildModel(building, compileCache)
    const seed = await fanOut(building, model, scale, probes, componentCopies)
    /* the first boot on a database the server did not write last costs it about three times the CPU
       of the next ones. Boot the seed once before measuring */
    await (await boot(await benchEnv(), building, undefined, compileCache)).stop({ keepData: true })
    writeFileSync(path.join(building, 'bench.json'), JSON.stringify(seed, null, 2))
    if (!existsSync(manifest)) renameSync(building, dir)
  } finally {
    rmSync(building, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  console.log(`[bench] seed built in ${((Date.now() - started) / 1000).toFixed(0)} s`)
  return cached()
}

/** A fresh copy of the seed to run against, so every run starts from the same rows. Each file is
 *  read once here: the first read of a new file is several times slower (on Windows the virus
 *  scanner looks at it), which would otherwise land on the first timed boot. */
export function copySeed(seed: Seed, runDir: string): void {
  const data = path.join(runDir, 'data')
  cpSync(path.join(seed.dir, 'data'), data, { recursive: true })
  for (const file of readdirSync(data, { recursive: true, withFileTypes: true }))
    if (file.isFile()) readFileSync(path.join(file.parentPath, file.name))
}

function lastMigration(): string {
  const journal = path.join(import.meta.dirname, '..', '..', 'server', 'db', 'migrations', 'meta', '_journal.json')
  const entries = (JSON.parse(readFileSync(journal, 'utf8')) as { entries: { idx: number }[] }).entries
  return `m${entries.at(-1)?.idx ?? 0}`
}

interface Model {
  canvasId: string
  userId: string
  email: string
  agentKey: string
  components: Account & { canvasId: string }
}

/** A signed-up account and its agent key. */
interface Account {
  userId: string
  email: string
  agentKey: string
}

/* ------------------------------------------------------------ the model canvas, over the API */

async function buildModel(dir: string, compileCache: string): Promise<Model> {
  const server = await boot(await benchEnv(), dir, undefined, compileCache)
  try {
    const account = async (email: string, name: string, canvas: string) => {
      const user = await signedIn(server, 'sign-up', { email, password: BENCH_PASSWORD, name })
      const userId = ((await (await user.get('/api/me')).json()) as { id: string }).id
      const agentKey = ((await (await user.post('/api/agent-keys', { name: 'bench' })).json()) as { secret: string })
        .secret
      const canvasId = ((await (await user.post('/api/canvases', { name: canvas })).json()) as { id: string }).id
      return { userId, email, agentKey, canvasId }
    }
    const model = await account('bench@doop.test', 'Bench User', 'Bench model')
    await designModel(server, model.agentKey, model.canvasId)
    /* an account of its own, so the bench account's lists (Home, its activity) stay as they were */
    const components = await account('bench-components@doop.test', 'Bench Components', 'Bench components')
    await buildComponentCanvas(server, components.agentKey, components.canvasId)
    await server.settleWrites()
    return { ...model, components }
  } finally {
    await server.stop({ keepData: true })
  }
}

async function designModel(server: Server, key: string, canvasId: string): Promise<void> {
  await mcpCall(server, key, 'create_tokens', { canvas_id: canvasId, tokens: modelTokens(), agent_name: AGENT })
  const components = modelComponents()
  for (let i = 0; i < components.length; i += 10)
    await mcpCall(server, key, 'create_components', {
      canvas_id: canvasId,
      components: components.slice(i, i + 10),
      agent_name: AGENT,
    })
  const names = components.map((c) => c.name)
  const sizes = frameSizes(60)
  for (const [i, size] of sizes.entries())
    await mcpCall(server, key, 'create_frame', {
      canvas_id: canvasId,
      name: `Screen ${i + 1}`,
      html: frameHtml(size, names, i),
      x: (i % 10) * 1500,
      y: Math.floor(i / 10) * 1100,
      width: 1440,
      height: 1024,
      agent_name: AGENT,
    })
}

const WORDS =
  'design canvas frame layout pricing team plan launch feature customer story metric growth simple fast clear brand voice signal product review update workflow insight market partner'.split(
    ' ',
  )

/** `count` words, the same ones for the same seed. */
function words(count: number, seed: number): string {
  const out: string[] = []
  for (let i = 0; i < count; i++) out.push(WORDS[(seed * 7 + i * 13 + ((i * i) % 5)) % WORDS.length] ?? 'design')
  return out.join(' ')
}

function modelTokens() {
  const tokens: { name: string; type: string; value: string }[] = []
  for (let i = 0; i < 16; i++)
    tokens.push({ name: `--color-tone-${i}`, type: 'color', value: `#${(0x1a2b3c + i * 0x0a0b0c).toString(16)}` })
  for (let i = 0; i < 8; i++) tokens.push({ name: `--spacing-${i}`, type: 'spacing', value: `${4 + i * 4}px` })
  for (let i = 0; i < 6; i++) tokens.push({ name: `--radius-${i}`, type: 'radius', value: `${2 + i * 2}px` })
  for (let i = 0; i < 6; i++) tokens.push({ name: `--text-step-${i}`, type: 'fontSize', value: `${12 + i * 4}px` })
  tokens.push({ name: '--font-body', type: 'fontFamily', value: 'Inter, sans-serif' })
  tokens.push({ name: '--font-display', type: 'fontFamily', value: 'Inter, sans-serif' })
  for (let i = 0; i < 2; i++) tokens.push({ name: `--weight-${i}`, type: 'fontWeight', value: String(400 + i * 200) })
  return tokens
}

/** Twenty components of about 6 KB each (template plus CSS). */
function modelComponents() {
  const names =
    'Button Badge Input Avatar Tag NavItem Navbar Footer PricingCard FeatureCard Testimonial StatTile Hero CallToAction FaqItem DataTable Tabs Dialog Toast Sidebar'
  return names.split(' ').map((name, i) => {
    const cls = name.toLowerCase()
    const parts = Array.from(
      { length: 6 + (i % 5) },
      (_, j) =>
        `<div class="${cls}-part-${j}"><h4 class="${cls}-title">${words(4, i + j)}</h4><p class="${cls}-copy">${words(18, i * 3 + j)}</p></div>`,
    ).join('')
    const css = Array.from(
      { length: 18 + (i % 7) },
      (_, j) =>
        `.${cls}-part-${j % 10} { display: flex; gap: var(--spacing-${j % 8}); padding: ${4 + j}px ${8 + j}px; border-radius: var(--radius-${j % 6}); color: var(--color-tone-${j % 16}); font-size: var(--text-step-${j % 6}); }`,
    ).join('\n')
    return {
      name,
      description: `${name}: ${words(12, i)}`,
      html: `<section class="${cls}">${parts}</section>`,
      css,
      width: 640,
      height: 320,
    }
  })
}

/** HTML sizes for `count` frames, drawn from a fixed distribution (p50 5.8 KB, p95 134 KB). */
function frameSizes(count: number): number[] {
  const size = quantiles([
    [0, 1_500],
    [0.5, 5_800],
    [0.9, 60_000],
    [0.95, 134_000],
    [1, 400_000],
  ])
  return Array.from({ length: count }, (_, i) => Math.round(size(((i * 37) % count) / count + 0.5 / count)))
}

function frameHtml(bytes: number, components: string[], seed: number): string {
  const head = `<!doctype html><html><head><meta charset="utf-8"><style>body { margin: 0; font-family: var(--font-body); } .s { padding: 48px; } .s h2 { font-size: 32px; }</style></head><body>`
  const sections: string[] = []
  let length = head.length
  for (let i = 0; length < bytes; i++) {
    const use =
      i % 3 === 0 ? `<doop-use component="${components[(seed + i) % components.length] ?? 'Button'}"></doop-use>` : ''
    const section = `<section class="s s-${i}"><h2>${words(6, seed + i)}</h2><p>${words(60, seed * 11 + i)}</p><ul>${[
      0, 1, 2,
    ]
      .map((j) => `<li>${words(8, seed + i + j)}</li>`)
      .join('')}</ul>${use}</section>`
    sections.push(section)
    length += section.length
  }
  return `${head}${sections.join('')}</body></html>`
}

/* ------------------------------------------------------------ the fan-out, in SQL */

type Point = readonly [number, number]

/** A sampler from a few quantile points, interpolated on a log scale between them. */
function quantiles(points: readonly Point[]): (u: number) => number {
  return (u) => {
    for (let i = 1; i < points.length; i++) {
      const [u1, v1] = points[i]!
      const [u0, v0] = points[i - 1]!
      if (u <= u1) return Math.exp(Math.log(v0) + ((u - u0) / (u1 - u0)) * (Math.log(v1) - Math.log(v0)))
    }
    return points.at(-1)![1]
  }
}

/** A seeded PRNG (mulberry32), so a scale always gives the same database. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/* Synthetic per-canvas distributions: the share of canvases that
   have any, then the count among those */
const FRAMES = quantiles([
  [0, 1],
  [0.5, 5],
  [0.9, 66],
  [0.95, 131],
  [0.99, 421],
  [1, 1_500],
])
const ACTIVITY = quantiles([
  [0, 1],
  [0.5, 22],
  [0.95, 706],
  [0.999, 3_000],
  [1, 30_515],
])
const TASKS = quantiles([
  [0, 1],
  [0.5, 6],
  [0.95, 144],
  [0.999, 800],
  [1, 15_133],
])
const COMMENTS = quantiles([
  [0, 1],
  [0.5, 10],
  [1, 100],
])
const COMPONENTS = quantiles([
  [0, 1],
  [0.5, 9],
  [0.95, 67],
  [0.99, 150],
  [1, 720],
])

interface PlanRow {
  id: string
  name: string
  owner: string
  kind: 'probe' | 'large' | 'background'
  frames: number
  components: number
  activity: number
  tasks: number
  tokens: number
  guidelines: number
  comments: number
  decisions: number
  createdAt: number
  updatedAt: number
}

const DAY = 86_400_000

function plan(scale: number, probes: number, userId: string): { rows: PlanRow[]; largeFrames: number } {
  const rand = random(20261201)
  const now = Date.UTC(2026, 11, 1)
  const pick = (share: number, sample: (u: number) => number) => (rand() < share ? Math.round(sample(rand())) : 0)
  const rows: PlanRow[] = []
  const base = (id: string, name: string, owner: string, kind: PlanRow['kind']) => {
    const createdAt = now - Math.round(rand() * 90 * DAY)
    return { id, name, owner, kind, createdAt, updatedAt: createdAt + Math.round(rand() * (now - createdAt)) }
  }
  /* the scenarios' own canvases: the model's shape, with a full log */
  const full = { activity: 140, tasks: 30, tokens: 40, guidelines: 2, comments: 25, decisions: 20 }
  for (let i = 0; i < probes; i++)
    rows.push({ ...base(`bench-open-${i}`, `Probe ${i}`, userId, 'probe'), frames: 0, components: 0, ...full })
  const largeFrames = Math.max(1_000, Math.round(BASE_LARGEST * scale))
  for (let i = 0; i < LARGE_CANVASES; i++)
    rows.push({
      ...base(`bench-large-${i}`, `Large ${i}`, userId, 'large'),
      frames: largeFrames,
      components: 0,
      ...full,
    })
  const background = Math.round(BASE_CANVASES * scale)
  for (let i = 0; i < background; i++) {
    /* the bench account owns 200 of them, a heavy user's home list */
    const owner = i < 200 ? userId : `bench-owner-${i % 1_500}`
    rows.push({
      ...base(`bench-bg-${i}`, `Canvas ${i}`, owner, 'background'),
      frames: pick(0.81, FRAMES),
      components: pick(0.22, COMPONENTS),
      activity: pick(0.85, ACTIVITY),
      tasks: pick(0.81, TASKS),
      tokens: rand() < 0.285 ? 20 + Math.round(rand() * 50) : 0,
      guidelines: rand() < 0.186 ? 1 + Math.round(rand() * 2) : 0,
      comments: pick(0.05, COMMENTS),
      decisions: rand() < 0.1 ? 20 : 0,
    })
  }
  return { rows, largeFrames }
}

async function fanOut(
  dir: string,
  model: Model,
  scale: number,
  probeCount: number,
  componentCopies: number,
): Promise<Seed> {
  const pg = new PGlite(path.join(dir, 'data', 'pg'))
  try {
    const { rows, largeFrames } = plan(scale, probeCount, model.userId)
    await pg.exec(`CREATE TABLE bench_plan (
      canvas_id text primary key, name text, owner_id text, kind text, frames int, components int, activity int,
      tasks int, tokens int, guidelines int, comments int, decisions int, created_at bigint, updated_at bigint)`)
    for (let i = 0; i < rows.length; i += 1_000) {
      const chunk = rows.slice(i, i + 1_000)
      const values = chunk.map((_, j) => `(${Array.from({ length: 14 }, (_, k) => `$${j * 14 + k + 1}`).join(',')})`)
      await pg.query(
        `INSERT INTO bench_plan VALUES ${values.join(',')}`,
        chunk.flatMap((r) => [
          r.id,
          r.name,
          r.owner,
          r.kind,
          r.frames,
          r.components,
          r.activity,
          r.tasks,
          r.tokens,
          r.guidelines,
          r.comments,
          r.decisions,
          r.createdAt,
          r.updatedAt,
        ]),
      )
    }
    await pg.exec('CREATE TABLE bench_pages (pages jsonb)')
    await pg.query('INSERT INTO bench_pages VALUES ($1)', [await largePages(pg, model.canvasId, largeFrames)])
    await pg.exec(FAN_OUT_SQL.replaceAll('$model', `'${model.canvasId}'`))
    const componentCanvases = Array.from({ length: componentCopies }, (_, i) => `bench-components-${i}`)
    await pg.query('CREATE TABLE component_copies AS SELECT unnest($1::text[]) AS id', [componentCanvases])
    await pg.exec(COMPONENT_COPIES_SQL.replaceAll('$components', `'${model.components.canvasId}'`))
    await pg.exec('DROP TABLE component_copies')
    await pg.exec('DROP TABLE bench_plan; DROP TABLE bench_pages')
    /* Vacuum and take a checkpoint, so that a copy opens without
       replaying the whole seed from the write-ahead log */
    await pg.exec('VACUUM (FREEZE, ANALYZE)')
    await pg.exec('CHECKPOINT')
    const counts: Record<string, number> = {}
    for (const table of [
      'canvases',
      'frames',
      'components',
      'component_revisions',
      'design_tokens',
      'activity',
      'tasks',
    ])
      counts[table] = Number((await pg.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n ?? 0)
    return {
      dir,
      email: model.email,
      agentKey: model.agentKey,
      probes: rows.filter((r) => r.kind === 'probe').map((r) => r.id),
      large: rows.filter((r) => r.kind === 'large').map((r) => r.id),
      largeFrames,
      componentCanvases,
      componentAccount: { email: model.components.email, agentKey: model.components.agentKey },
      counts,
    }
  } finally {
    await pg.close()
  }
}

/** A large canvas's pages: its design frames 100 to a page, then the model's other pages. */
async function largePages(pg: PGlite, modelId: string, frames: number): Promise<string> {
  const model = (
    await pg.query<{ pages: { id: string; name: string }[] | null }>('SELECT pages FROM canvases WHERE id = $1', [
      modelId,
    ])
  ).rows[0]
  const design = Array.from({ length: Math.ceil(frames / 100) }, (_, i) => ({
    id: `bench-page-${i}`,
    name: `Page ${i + 1}`,
  }))
  const designPage = await designPageOf(pg, modelId)
  return JSON.stringify([...design, ...(model?.pages ?? []).filter((p) => p.id !== designPage)])
}

async function designPageOf(pg: PGlite, modelId: string): Promise<string | null> {
  const row = (
    await pg.query<{ page_id: string | null }>(
      `SELECT page_id FROM frames WHERE canvas_id = $1
         AND id NOT IN (SELECT main_frame_id FROM components WHERE canvas_id = $1 AND main_frame_id IS NOT NULL) LIMIT 1`,
      [modelId],
    )
  ).rows[0]
  return row?.page_id ?? null
}

/* $model is the model canvas's id; bench_pages holds the large canvases' pages. Probe canvases are exact
   copies (their frame ids prefixed with the canvas id). Large canvases copy the model's
   components and their mains, and cycle its design frames, 100 to a page. Background canvases
   cycle the model's design frames under 12 KB on one page, and its components without mains. A
   component's revisions: 20 for one in twenty, 1 for five in twenty, none for the rest (its
   `rev` counts them; `render_rev` keeps the instances current). */
const FAN_OUT_SQL = `
CREATE TEMP TABLE model_mains AS SELECT main_frame_id AS id FROM components WHERE canvas_id = $model AND main_frame_id IS NOT NULL;
CREATE TEMP TABLE model_design AS
  SELECT row_number() OVER (ORDER BY created_at, id) - 1 AS k, * FROM frames
  WHERE canvas_id = $model AND id NOT IN (SELECT id FROM model_mains);
CREATE TEMP TABLE model_small AS
  SELECT row_number() OVER (ORDER BY k) - 1 AS k2, * FROM model_design WHERE length(html) <= 12000;
CREATE TEMP TABLE model_components AS
  SELECT row_number() OVER (ORDER BY created_at, id) AS k, * FROM components WHERE canvas_id = $model;
CREATE TEMP TABLE model_tokens AS
  SELECT row_number() OVER (ORDER BY "order", name) AS k, * FROM design_tokens WHERE canvas_id = $model;

INSERT INTO canvases (id, name, owner_id, pages, created_at, updated_at)
  SELECT p.canvas_id, p.name, p.owner_id,
    CASE p.kind WHEN 'probe' THEN m.pages WHEN 'large' THEN (SELECT pages FROM bench_pages) ELSE NULL END,
    p.created_at, p.updated_at
  FROM bench_plan p, canvases m WHERE m.id = $model;

INSERT INTO frames (page_id, id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
  SELECT f.page_id, p.canvas_id || '_' || f.id, p.canvas_id, f.name, f.x, f.y, f.width, f.height, f.html,
    f.created_at, f.updated_at, f.updated_by
  FROM bench_plan p, frames f
  WHERE p.kind IN ('probe', 'large') AND f.canvas_id = $model
    AND (p.kind = 'probe' OR f.id IN (SELECT id FROM model_mains));

INSERT INTO frames (page_id, id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
  SELECT 'bench-page-' || ((g - 1) / 100), p.canvas_id || '_f' || g, p.canvas_id, d.name || ' ' || g,
    ((g - 1) % 10) * 1500, (((g - 1) % 100) / 10) * 1100, d.width, d.height, d.html,
    p.created_at + g, p.updated_at, d.updated_by
  FROM bench_plan p, generate_series(1, p.frames) g, model_design d
  WHERE p.kind = 'large' AND d.k = (g - 1) % (SELECT count(*) FROM model_design);

INSERT INTO frames (page_id, id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
  SELECT NULL, p.canvas_id || '_f' || g, p.canvas_id, d.name || ' ' || g,
    ((g - 1) % 10) * 1500, ((g - 1) / 10) * 1100, d.width, d.height, d.html,
    p.created_at + g, p.updated_at, d.updated_by
  FROM bench_plan p, generate_series(1, p.frames) g, model_small d
  WHERE p.kind = 'background' AND d.k2 = (g - 1) % (SELECT count(*) FROM model_small);

CREATE TEMP TABLE planned_components AS
  SELECT p.canvas_id, p.kind, c.k AS g, c.id AS model_id, c.id, c.name, c.main_frame_id
  FROM bench_plan p, model_components c WHERE p.kind IN ('probe', 'large')
  UNION ALL
  SELECT p.canvas_id, p.kind, g, c.id, c.id || '-' || g, c.name || ' ' || g, NULL
  FROM bench_plan p, generate_series(1, p.components) g, model_components c
  WHERE p.kind = 'background' AND c.k = (g - 1) % (SELECT count(*) FROM model_components) + 1;
ALTER TABLE planned_components ADD COLUMN revisions int;
UPDATE planned_components SET revisions = CASE WHEN g % 20 = 0 THEN 20 WHEN g % 20 <= 5 THEN 1 ELSE 0 END;

INSERT INTO components (canvas_id, id, name, description, template, css, raw_css, head, props, slots, rev, render_rev,
    main_frame_id, code, source, created_at, updated_at, updated_by)
  SELECT pc.canvas_id, pc.id, pc.name, c.description, c.template, c.css, c.raw_css, c.head, c.props, c.slots,
    c.rev + pc.revisions, CASE WHEN pc.revisions > 0 THEN coalesce(c.render_rev, c.rev) END,
    CASE WHEN pc.main_frame_id IS NOT NULL THEN pc.canvas_id || '_' || pc.main_frame_id END,
    c.code, c.source, c.created_at, c.updated_at, c.updated_by
  FROM planned_components pc JOIN components c ON c.canvas_id = $model AND c.id = pc.model_id;

INSERT INTO component_revisions (canvas_id, component_id, rev, template, raw_css, head, props, saved_at, saved_by)
  SELECT pc.canvas_id, pc.id, c.rev + r - 1, c.template, c.raw_css, c.head, c.props, c.updated_at - (pc.revisions - r) * 60000,
    c.updated_by
  FROM planned_components pc JOIN components c ON c.canvas_id = $model AND c.id = pc.model_id,
    generate_series(1, pc.revisions) r;

INSERT INTO design_tokens (canvas_id, name, type, value, themes, description, "order", updated_at, updated_by)
  SELECT p.canvas_id, t.name || CASE WHEN g > n.n THEN '-' || g ELSE '' END, t.type, t.value, t.themes, t.description,
    g, t.updated_at, t.updated_by
  FROM bench_plan p, (SELECT count(*) AS n FROM model_tokens) n, generate_series(1, p.tokens) g, model_tokens t
  WHERE t.k = (g - 1) % n.n + 1;

INSERT INTO guidelines (canvas_id, name, markdown, title, updated_at, updated_by)
  SELECT p.canvas_id, 'guide-' || g, repeat('## Rule ' || g || E'\\n\\nKeep the layout calm: one accent, generous spacing, type on the scale, and copy that says what the product does in plain words.\\n\\n', 32),
    'Guide ' || g, p.updated_at, 'Bench Agent'
  FROM bench_plan p, generate_series(1, p.guidelines) g;

INSERT INTO activity (id, canvas_id, actor_name, actor_kind, actor_color, message, frame_id, at)
  SELECT p.canvas_id || '_a' || g, p.canvas_id,
    CASE WHEN g % 3 = 0 THEN 'Bench User' ELSE 'Bench Agent' END, CASE WHEN g % 3 = 0 THEN 'user' ELSE 'agent' END,
    '#2743EE', 'edited the frame "Screen ' || g || '" and reworked the pricing section so the plans read more clearly',
    NULL, p.updated_at - g::bigint * 60000
  FROM bench_plan p, generate_series(1, p.activity) g;

INSERT INTO tasks (id, canvas_id, agent_name, owner, color, status, started_at, ended_at, auto)
  SELECT p.canvas_id || '_t' || g, p.canvas_id, 'Bench Agent', p.owner_id, '#0E9F6E',
    'Designed the landing page hero and the pricing section ' || g, p.updated_at - g::bigint * 600000,
    p.updated_at - g::bigint * 600000 + 300000, false
  FROM bench_plan p, generate_series(1, p.tasks) g;

INSERT INTO comments (id, canvas_id, snippet, x, y, from_name, from_user_id, text, at)
  SELECT p.canvas_id || '_c' || g, p.canvas_id, '', g * 40, g * 30, 'Bench User', p.owner_id,
    'Could the hero use the brand color, and the pricing cards line up with the grid? ' || g, p.updated_at - g::bigint * 3600000
  FROM bench_plan p, generate_series(1, p.comments) g;

INSERT INTO decisions (id, canvas_id, text, source, from_name, at)
  SELECT p.canvas_id || '_d' || g, p.canvas_id,
    'Headings use the display face at the largest step; body copy stays on the body face at the base step ' || g,
    'comment', 'Bench User', p.updated_at - g::bigint * 3600000
  FROM bench_plan p, generate_series(1, p.decisions) g;
`

/* $components is the component-heavy canvas's id; component_copies holds its copies' ids. Exact
   copies, as the probe canvases are of the model: its pages, its frames (their ids prefixed with
   the copy's), its components with their mains, and their revisions. */
const COMPONENT_COPIES_SQL = `
INSERT INTO canvases (id, name, owner_id, pages, created_at, updated_at)
  SELECT c.id, m.name || ' ' || c.id, m.owner_id, m.pages, m.created_at, m.updated_at
  FROM component_copies c, canvases m WHERE m.id = $components;

INSERT INTO frames (page_id, id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
  SELECT f.page_id, c.id || '_' || f.id, c.id, f.name, f.x, f.y, f.width, f.height, f.html,
    f.created_at, f.updated_at, f.updated_by
  FROM component_copies c, frames f WHERE f.canvas_id = $components;

INSERT INTO components (canvas_id, id, name, description, template, css, raw_css, head, props, slots, rev, render_rev,
    main_frame_id, code, source, created_at, updated_at, updated_by)
  SELECT c.id, d.id, d.name, d.description, d.template, d.css, d.raw_css, d.head, d.props, d.slots, d.rev,
    d.render_rev, c.id || '_' || d.main_frame_id, d.code, d.source, d.created_at, d.updated_at, d.updated_by
  FROM component_copies c, components d WHERE d.canvas_id = $components;

INSERT INTO component_revisions (canvas_id, component_id, rev, template, raw_css, head, props, saved_at, saved_by)
  SELECT c.id, r.component_id, r.rev, r.template, r.raw_css, r.head, r.props, r.saved_at, r.saved_by
  FROM component_copies c, component_revisions r WHERE r.canvas_id = $components;
`
