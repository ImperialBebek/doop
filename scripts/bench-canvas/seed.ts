/* The bench's database and the asset server its frames load from.

   The seed is built once through the working tree's server, as a person would make the canvases (REST, signed
   in), and kept in the temp directory: a run copies it for each build's server. It is rebuilt when the
   fixtures, the generators or the database schema change. */
import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import path from 'node:path'
import { boot, freePort, type Client, type Server } from '../../tests/harness.ts'
import { ICON_FRAME, buildComponentCanvas, screenName } from '../bench/component-canvas.ts'
import { mcpCall, signedIn } from '../bench/server.ts'
import { canvasPages } from '../../shared/pages.ts'
import type { CanvasPageInfo } from '../../shared/types.ts'
import { ROOT, WORK_DIR, lastMigration } from './builds.ts'
import { photos, syntheticFrames } from './synthetic.ts'

export const ASSET_PORT = Number(process.env.BENCH_ASSET_PORT ?? 4499)
const ASSETS = `http://127.0.0.1:${ASSET_PORT}`
const FIXTURES = path.join(import.meta.dirname, 'fixtures')
const SITE = path.join(FIXTURES, 'doop-site', 'canvas.json')
const PHOTOS_DIR = path.join(WORK_DIR, 'photos')
export const EMAIL = 'bench@doop.test'
export const PASSWORD = 'password12345'

export interface SeededCanvas {
  id: string
  /** the page ids in order */
  pages: string[]
  frames: { id: string; pageId: string; x: number; y: number; width: number; height: number; html: string }[]
  /** the frame a run opens the canvas on */
  openFrame: string
  /** the frame whose heading the edit gesture changes. The component canvas's views are opened
   *  (and one edited), not panned or zoomed */
  editFrame?: string
}

export interface Seed {
  data: string
  canvases: Record<string, SeededCanvas>
}

/** The component canvas, opened two ways: on the 84-icon frame, and on its first screen, where the edit gesture
 *  changes the heading above the linked components.
 *  Not fit to the screen: at the 12% a whole page shows at, a screen's fine text is too small for blank.ts to tell
 *  from a blank frame, so its screen is never complete. */
export const COMPONENT_VIEWS = ['components-icons', 'components-page']

/** The canvases a seed holds: a sample canvas once its fixture is captured (capture.ts), two synthetic
 *  ones, and the component canvas's views. */
export function canvasNames(): string[] {
  return [...(existsSync(SITE) ? ['doop-site'] : []), 'synthetic-60', 'synthetic-400', ...COMPONENT_VIEWS]
}

interface FixtureCanvas {
  pages: { id: string; name: string }[]
  frames: { pageId: string; name: string; x: number; y: number; width: number; height: number; html: string }[]
}

/** The seed for the working tree's schema, built when missing. */
export async function ensureSeed(): Promise<Seed> {
  const inputs = createHash('sha1')
  for (const file of ['seed.ts', 'synthetic.ts', '../bench/component-canvas.ts'])
    inputs.update(readFileSync(path.join(import.meta.dirname, file)))
  if (existsSync(SITE)) inputs.update(readFileSync(SITE))
  inputs.update(`${lastMigration(ROOT)}|${ASSETS}`)
  const dir = path.join(WORK_DIR, 'seeds', inputs.digest('hex').slice(0, 12))
  const manifest = path.join(dir, 'seed.json')
  if (existsSync(manifest))
    return { ...(JSON.parse(readFileSync(manifest, 'utf8')) as Seed), data: path.join(dir, 'data') }

  const building = `${dir}-building`
  rmSync(building, { recursive: true, force: true })
  mkdirSync(building, { recursive: true })
  console.log('[bench] seeding the canvases, kept for later runs')
  const server = await boot({ PORT: String(await freePort()), DURABLE_ACTORS_CONTROL_PLANE_URL: '' }, building)
  try {
    const user = await signedIn(server, 'sign-up', { email: EMAIL, password: PASSWORD, name: 'Bench User' })
    /* Skip the questionnaire on versions that offer it. */
    const skipped = await user.put('/api/me/onboarding', { role: null, intent: null })
    if (!skipped.ok && skipped.status !== 404) throw new Error(`onboarding: ${skipped.status} ${await skipped.text()}`)
    const canvases: Record<string, SeededCanvas> = {}
    for (const name of canvasNames()) {
      if (COMPONENT_VIEWS.includes(name)) continue
      const fixture: FixtureCanvas =
        name === 'doop-site'
          ? (JSON.parse(readFileSync(SITE, 'utf8').replaceAll('{{assets}}', `${ASSETS}/doop-site`)) as FixtureCanvas)
          : {
              pages: [{ id: 'page1', name: 'Page 1' }],
              frames: syntheticFrames(Number(name.split('-')[1]), `${ASSETS}/synthetic`).map((f) => ({
                ...f,
                pageId: 'page1',
              })),
            }
      const id = ((await (await user.post('/api/canvases', { name })).json()) as { id: string }).id
      /* the first page keeps the id the canvas was made with; the others are the fixture's */
      const first = `${id}:page1`
      const pageIds = new Map(fixture.pages.map((p, i) => [p.id, i === 0 ? first : p.id]))
      if (fixture.pages.length > 1) {
        const res = await user.put(`/api/canvases/${id}/pages`, {
          pages: fixture.pages.map((p) => ({ id: pageIds.get(p.id), name: p.name })),
          expectedPages: [{ id: first, name: 'Page 1' }],
        })
        if (!res.ok) throw new Error(`${name}: pages ${res.status} ${await res.text()}`)
      }
      const frames: SeededCanvas['frames'] = []
      for (const f of fixture.frames) {
        const pageId = pageIds.get(f.pageId) ?? first
        /* a canvas with one page has no page list, and takes no pageId */
        const res = await user.post(`/api/canvases/${id}/frames`, {
          ...f,
          pageId: fixture.pages.length > 1 ? pageId : undefined,
        })
        if (!res.ok) throw new Error(`${name}: frame ${res.status} ${await res.text()}`)
        const made = (await res.json()) as { id: string; html: string }
        frames.push({
          id: made.id,
          pageId,
          x: f.x,
          y: f.y,
          width: f.width,
          height: f.height,
          html: made.html ?? f.html,
        })
      }
      /* on the first page's first frame */
      const opening = frames.filter((f) => f.pageId === first).sort((a, b) => a.y - b.y || a.x - b.x)[0]!
      canvases[name] = { id, pages: [...pageIds.values()], frames, openFrame: opening.id }
      console.log(`[bench]   ${name}: ${frames.length} frames on ${fixture.pages.length} page(s)`)
    }
    Object.assign(canvases, await seedComponents(server, user))
    await server.settleWrites()
    writeFileSync(path.join(building, 'seed.json'), JSON.stringify({ canvases }))
  } finally {
    await server.stop({ keepData: true })
  }
  rmSync(dir, { recursive: true, force: true })
  renameSync(building, dir)
  return ensureSeed()
}

/** The component canvas, built by an agent key as the server bench builds it (`buildComponentCanvas`), and its
 *  views. Each frame keeps the document its iframe shows, copies written out and component stylesheets in, which
 *  blank.ts renders as its reference. */
async function seedComponents(server: Server, user: Client): Promise<Record<string, SeededCanvas>> {
  const key = ((await (await user.post('/api/agent-keys', { name: 'bench' })).json()) as { secret: string }).secret
  const id = ((await (await user.post('/api/canvases', { name: 'components' })).json()) as { id: string }).id
  await buildComponentCanvas(server, key, id)
  const listed = (await (await user.get(`/api/canvases/${id}`)).json()) as {
    /* the components' mains are on a page of their own, after the first; a canvas of one page lists none */
    pages?: CanvasPageInfo[]
    frames: { id: string; pageId?: string; name: string; x: number; y: number; width: number; height: number }[]
  }
  const pages = canvasPages({ id, pages: listed.pages }).map((p) => p.id)
  const frames: SeededCanvas['frames'] = []
  for (const f of listed.frames) {
    const read = await mcpCall(server, key, 'get_frame', { frame_id: f.id, expand_components: true })
    /* the frame is the first block, printed with its closing brace alone on a line; a notice may follow it */
    const { html } = JSON.parse(read.slice(0, read.indexOf('\n}') + 2)) as { html: string }
    frames.push({ id: f.id, pageId: f.pageId ?? pages[0]!, x: f.x, y: f.y, width: f.width, height: f.height, html })
  }
  const named = (name: string) => listed.frames.find((f) => f.name === name)!.id
  const canvas = { id, pages, frames }
  const screen = named(screenName(0))
  console.log(`[bench]   components: ${frames.length} frames on ${pages.length} pages`)
  return {
    'components-icons': { ...canvas, openFrame: named(ICON_FRAME) },
    'components-page': { ...canvas, openFrame: screen, editFrame: screen },
  }
}

const TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
}

/** Serves /synthetic/* (the generated photos) and /doop-site/* (the captured canvas's assets) on ASSET_PORT,
 *  the one address every seeded frame names. */
export async function startAssetServer(): Promise<HttpServer> {
  if (!existsSync(path.join(PHOTOS_DIR, '.complete'))) {
    mkdirSync(PHOTOS_DIR, { recursive: true })
    await photos(PHOTOS_DIR)
  }
  const roots: Record<string, string> = {
    synthetic: PHOTOS_DIR,
    'doop-site': path.join(FIXTURES, 'doop-site', 'assets'),
  }
  const server = createServer((req, res) => {
    const [, root, ...rest] = new URL(req.url ?? '/', ASSETS).pathname.split('/')
    const dir = roots[root ?? '']
    const file = dir && path.join(dir, path.basename(rest.join('/')))
    if (!file || !existsSync(file) || !statSync(file).isFile()) return void res.writeHead(404).end()
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'public, max-age=3600',
      /* fonts are loaded across origins */
      'Access-Control-Allow-Origin': '*',
    })
    createReadStream(file).pipe(res)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error) =>
      reject(new Error(`the asset server cannot listen on ${ASSET_PORT} (BENCH_ASSET_PORT): ${error.message}`)),
    )
    server.listen(ASSET_PORT, '127.0.0.1', resolve)
  })
  return server
}
