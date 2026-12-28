import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness'
import { actors } from '../server/canvas/actor/actorClient.ts'
import type { Canvas, Frame } from '../shared/types'
import { until } from './support/until'

/* canvas-actors: a new canvas is born written by its actor (its actor seeded empty,
   server/canvas/actor/actorCanvases.ts), and after a restart the server notes that again before it reads or
   writes the canvas. End to end on a real server and a local actor runtime
   (`bun run test:actors`; skipped without one). */

const ROOT = process.cwd()
const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL

describe.skipIf(!ACTORS)('a new actor canvas', { timeout: 120_000 }, () => {
  let server: Server
  let ada: Client
  let cookies: Map<string, string>

  beforeAll(async () => {
    server = await startServer()
    ada = await new Client(server).signUp('ada@example.com', 'Ada')
    cookies = new Map(ada.cookies)
    await restart(() =>
      runScript(path.join(ROOT, 'scripts', 'feature-flags.ts'), ['enable', 'canvas-actors', 'ada@example.com']),
    )
  }, 120_000)

  afterAll(() => server?.stop())

  it('is born written by its actor, its content there from the start', async () => {
    const canvas = await json<Canvas>(ada.post('/api/canvases', { name: 'New' }))
    expect(canvas.frameStore).toBe('actor')
    const actor = actors.CanvasActor.get(canvas.id)
    /* seeded once, empty */
    await until(async () => (await actor.index()).revision > 0)
    /* writes go to the actor as commands, and land there */
    const frame = await json<Frame>(ada.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero', html: '<p>one</p>' }))
    expect((await actor.frames([frame.id]))[0]?.html).toContain('one')
    await json(ada.post(`/api/canvases/${canvas.id}/tokens`, { name: '--brand', type: 'color', value: '#ff0000' }))
    expect((await actor.content()).tokens.map((token) => token.name)).toEqual(['--brand'])
  })

  it('is read and written after a restart', async () => {
    const canvas = await json<Canvas>(ada.post('/api/canvases', { name: 'Restarted' }))
    const frame = await json<Frame>(
      ada.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero', html: '<main><h1>Before</h1></main>' }),
    )
    const actor = actors.CanvasActor.get(canvas.id)
    await restart()

    const opened = await json<Canvas>(ada.get(`/api/canvases/${canvas.id}`))
    expect(opened.frames.find((f) => f.id === frame.id)?.html).toContain('Before')
    expect((await ticket(canvas.id, frame.id)).websocketUrl).toBeTruthy()
    await json(ada.patch(`/api/frames/${frame.id}`, { html: '<main><h1>After</h1></main>' }))
    expect((await actor.frames([frame.id]))[0]?.html).toContain('After')
  })

  async function restart(meanwhile: () => void = () => {}) {
    const { dataDir } = server
    await server.stop({ keepData: true })
    meanwhile()
    server = await startServer({}, dataDir)
    ada = new Client(server)
    ada.cookies = new Map(cookies)
  }

  async function ticket(canvasId: string, frameId?: string) {
    const query = frameId ? `?frameId=${encodeURIComponent(frameId)}` : ''
    return json<{ websocketUrl: string }>(ada.get(`/api/canvases/${canvasId}/actor${query}`))
  }

  function runScript(script: string, args: string[] = []): string {
    const run = spawnSync(process.execPath, [script, ...args], {
      cwd: server.dataDir,
      env: { ...process.env, DATABASE_URL: '' },
      encoding: 'utf8',
    })
    if (run.status !== 0) throw new Error(`${path.basename(script)} ${args.join(' ')} failed: ${run.stderr}`)
    return run.stdout
  }
})

async function json<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return (await res.json()) as T
}
