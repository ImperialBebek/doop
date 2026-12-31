import { socketText } from '../server/lib/socketText.ts'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness'
import type { CommittedWrite, EditError, FramesRead, ViewsRead } from '../actors/actor'
import type { FrameViewPage } from '../shared/frameViews'
import type { Canvas, Frame, ServerMessage } from '../shared/types'
import { viewDigest } from '../shared/viewDigest'
import { actors } from '../server/canvas/actor/actorClient.ts'
import { until } from './support/until'

/* Browsers that read frames from the canvas's actor (.context/reference/actor-writes.md),
   end to end on a real server and a local actor runtime (`bun run test:actors`; skipped
   without one): on a canvas kept in an actor, a join that says `actorReads` gets frames
   without their HTML, a read ticket reads them from the actor, a write by someone else reaches
   the actor's socket as a small event and the room as metadata, a component change renders the
   frames using it differently there, a view-only visitor reads and cannot write, and a join
   without `actorReads` still gets the HTML from the room. */

const ROOT = process.cwd()
const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL

describe.skipIf(!ACTORS)('browsers that read frames from the actor', { timeout: 60_000 }, () => {
  let server: Server
  let ada: Client
  let bob: Client
  let canvas: Canvas
  let frame: Frame

  beforeAll(async () => {
    server = await startServer()
    ada = await new Client(server).signUp('ada-reads@example.com', 'Ada')
    await new Client(server).signUp('bob-reads@example.com', 'Bob')
    const { dataDir } = server
    const cookies = new Map(ada.cookies)
    await server.stop({ keepData: true })
    runScript(path.join(ROOT, 'scripts', 'feature-flags.ts'), ['enable', 'canvas-actors', 'ada-reads@example.com'])
    server = await startServer({}, dataDir)
    ada = new Client(server)
    ada.cookies = cookies
    bob = new Client(server)
    expect(
      (await bob.post('/api/auth/sign-in/email', { email: 'bob-reads@example.com', password: 'password12345' })).status,
    ).toBe(200)

    canvas = await json<Canvas>(ada.post('/api/canvases', { name: 'Read from the actor' }))
    expect(canvas.frameStore).toBe('actor')
    await json(ada.post(`/api/canvases/${canvas.id}/components`, { name: 'Badge', html: '<span>badge one</span>' }))
    frame = await json<Frame>(
      ada.post(`/api/canvases/${canvas.id}/frames`, {
        name: 'Hero',
        html: '<main><h1>One</h1><doop-use component="Badge"></doop-use></main>',
      }),
    )
    /* the claim lands once the canvas is open */
    const room = await joinRoom(ada, { actorReads: true })
    room.close()
    await until(async () => {
      const probe = await joinRoom(ada, { actorReads: true })
      probe.close()
      return probe.init().actorReads === true
    })
  }, 120_000)

  afterAll(() => server?.stop())

  it('sends a browser that reads from the actor frames without HTML, which it reads from the actor', async () => {
    const room = await joinRoom(ada, { actorReads: true })
    const init = room.init()
    expect(init.actorReads).toBe(true)
    expect(init.loadedPageIds).toEqual([])
    expect(init.canvas.frames.find((f) => f.id === frame.id)).toMatchObject({ name: 'Hero' })
    expect(init.canvas.frames.find((f) => f.id === frame.id)?.html).toBeUndefined()
    /* components and tokens still come with the canvas: the browser composes with them */
    expect(init.canvas.components?.some((def) => def.name === 'Badge')).toBe(true)

    const reader = await readSocket(ada)
    expect(reader.role).toBe('edit')
    const read = await reader.read([frame.id])
    expect(read.frames[0]).toMatchObject({ id: frame.id, name: 'Hero' })
    /* the instance written out, as the room sends a frame to a browser that composes */
    expect(read.frames[0]!.html).toContain('badge one')
    expect(read.frames[0]!.html).not.toContain('<doop-use')
    /* rendered from the canvas's definitions in full: nothing for the browser to keep out */
    expect(read.components).toBeGreaterThan(0)
    expect(read.lost).toEqual([])
    expect(read.failed).toEqual([])
    reader.close()
    room.close()
  })

  it('tells the reader of a write by someone else, and the room carries its fields alone', async () => {
    const room = await joinRoom(ada, { actorReads: true })
    const reader = await readSocket(ada)
    const current = (await reader.read([frame.id])).frames[0]!
    const saved = await json<Frame>(
      ada.patch(`/api/frames/${frame.id}`, {
        html: current.html.replace('One', 'Two'),
        expectedUpdatedAt: current.updatedAt,
      }),
    )
    await until(() => reader.events.some((event) => event.frames.some((f) => f.id === frame.id && f.htmlChanged)))
    const update = await room.next(
      'frame:updated',
      (m) => m.frame.id === frame.id && m.frame.updatedAt === saved.updatedAt,
    )
    expect(update.frame.html).toBeUndefined()
    expect((await reader.read([frame.id])).frames[0]!.html).toContain('Two')
    reader.close()
    room.close()
  })

  it('renders the frames using a component differently once the component changes', async () => {
    const room = await joinRoom(ada, { actorReads: true })
    const reader = await readSocket(ada)
    const [badge] = await json<{ id: string }[]>(ada.get(`/api/canvases/${canvas.id}/components`))
    await json(ada.patch(`/api/canvases/${canvas.id}/components/${badge!.id}`, { html: '<span>badge two</span>' }))
    /* the room tells of the component, which is what makes a reader read its frames again */
    await room.next('component', (m) => m.id === badge!.id)
    await until(async () => (await reader.read([frame.id])).frames[0]!.html.includes('badge two'))
    reader.close()
    room.close()
  })

  it('lets a view-only visitor read and not write', async () => {
    expect((await ada.patch(`/api/canvases/${canvas.id}`, { linkAccess: 'view' })).status).toBe(200)
    const reader = await readSocket(bob)
    expect(reader.role).toBe('view')
    expect((await reader.read([frame.id])).frames[0]).toMatchObject({ id: frame.id })
    const refused = await reader.edit(frame.id, { name: 'Bob was here' })
    expect(refused).toMatchObject({ type: 'error', code: 'refused' })
    const room = await joinRoom(bob, { actorReads: true })
    expect(room.init()).toMatchObject({ actorReads: true, canvas: { role: 'view' } })
    room.close()
    reader.close()
  })

  it('answers frame views as the server does', async () => {
    const reader = await readSocket(ada)
    const [view] = (await reader.views([frame.id])).views
    const { views } = await json<FrameViewPage>(
      ada.get(`/api/canvases/${canvas.id}/frame-views?frameId=${frame.id}&mode=source&version=1&renderer=server`),
    )
    /* its source, whose rendering is the HTML the server writes it out as */
    expect(view).toMatchObject({ frameId: frame.id, kind: 'source' })
    expect(view).toHaveProperty('source', expect.stringContaining('<doop-use'))
    const [served] = views
    if (served?.kind !== 'expanded') throw new Error('not written out')
    expect(view).toHaveProperty('digest', viewDigest(served.html))
    expect(view).toHaveProperty('updatedAt', served.updatedAt)

    expect((await reader.views(['nobody', frame.id])).views.map((v) => v.kind)).toEqual(['missing', 'source'])

    /* a frame being written is the server's to show */
    const written = await json<Frame>(
      ada.post(`/api/canvases/${canvas.id}/frames`, { name: 'Streamed', html: '<p>Start</p>' }),
    )
    await actors.CanvasActor.get(canvas.id).run(
      { type: 'append-frame-html', frameId: written.id, actor: { name: 'Ada' }, start: true, chunk: '<main>' },
      { leanFrames: true, compactFrames: true, fonts: [], pages: canvas.pages?.map((page) => page.id) ?? [] },
      { requestId: 'stream-for-views' },
    )
    expect((await reader.views([written.id, frame.id])).views.map((v) => v.kind)).toEqual(['unavailable', 'source'])
    reader.close()
  })

  it('answers them for a view-only visitor', async () => {
    const reader = await readSocket(bob)
    expect((await reader.views([frame.id])).views[0]).toMatchObject({ frameId: frame.id, kind: 'source' })
    reader.close()
  })

  it('sends the HTML through the room to a join without actor reads', async () => {
    const room = await joinRoom(ada, {})
    expect(room.init().actorReads).toBeUndefined()
    expect(room.init().canvas.frames.find((f) => f.id === frame.id)?.html).toContain('<h1>')
    room.close()
  })

  function runScript(script: string, args: string[] = []): string {
    const run = spawnSync(process.execPath, [script, ...args], {
      cwd: server.dataDir,
      env: { ...process.env, DATABASE_URL: '' },
      encoding: 'utf8',
    })
    if (run.status !== 0) throw new Error(`${path.basename(script)} ${args.join(' ')} failed: ${run.stderr}`)
    return run.stdout
  }

  /** A browser's read socket on the canvas's actor, from a read ticket. */
  async function readSocket(client: Client) {
    const { websocketUrl, role } = await json<{ websocketUrl: string; role?: string }>(
      client.get(`/api/canvases/${canvas.id}/actor?read=1&clientId=reader`),
    )
    const ws = new WebSocket(websocketUrl)
    const messages: Record<string, unknown>[] = []
    ws.on('message', (data) => messages.push(JSON.parse(socketText(data)) as Record<string, unknown>))
    ws.on('error', () => {})
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    const events = () =>
      messages.flatMap((m) => {
        const committed = (m as { changes?: { committed?: CommittedWrite } }).changes?.committed
        return m.type === 'state_update' && committed?.type === 'committed-write' ? [committed] : []
      })
    async function ask<T extends FramesRead | ViewsRead>(type: string, answers: T['type'], ids: string[]): Promise<T> {
      const readId = crypto.randomUUID()
      ws.send(JSON.stringify({ type, readId, ids }))
      let answer: T | undefined
      await until(() => {
        answer = messages.find((m) => m.type === answers && m.readId === readId) as T | undefined
        return !!answer
      })
      expect(answer!.error).toBeUndefined()
      return answer!
    }
    return {
      role,
      get events() {
        return events()
      },
      read: (ids: string[]) => ask<FramesRead>('read', 'frames-read', ids),
      views: (ids: string[]) => ask<ViewsRead>('views', 'views-read', ids),
      async edit(id: string, patch: Record<string, unknown>): Promise<EditError | Record<string, unknown>> {
        const requestId = crypto.randomUUID()
        ws.send(JSON.stringify({ type: 'edit', frameId: id, patch, requestId }))
        let answer: Record<string, unknown> | undefined
        await until(() => {
          answer = messages.find((m) => (m.type === 'edited' || m.type === 'error') && m.requestId === requestId)
          return !!answer
        })
        return answer!
      },
      close: () => ws.close(),
    }
  }

  async function joinRoom(client: Client, join: { actorReads?: boolean }) {
    const socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    const messages: ServerMessage[] = []
    socket.on('message', (data) => messages.push(JSON.parse(socketText(data)) as ServerMessage))
    socket.on('error', () => {})
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    socket.send(
      JSON.stringify({
        type: 'join',
        canvasId: canvas.id,
        clientId: `room-${Math.random()}`,
        name: 'Room',
        kind: 'user',
        pagesOnDemand: true,
        composesFrames: true,
        ...join,
      }),
    )
    await until(() => messages.some((m) => m.type === 'init'))
    return {
      messages,
      init: () => messages.find((m) => m.type === 'init') as Extract<ServerMessage, { type: 'init' }>,
      async next<T extends ServerMessage['type']>(
        type: T,
        matches: (m: Extract<ServerMessage, { type: T }>) => boolean,
      ): Promise<Extract<ServerMessage, { type: T }>> {
        let found: Extract<ServerMessage, { type: T }> | undefined
        await until(() => {
          found = messages.find(
            (m): m is Extract<ServerMessage, { type: T }> =>
              m.type === type && matches(m as Extract<ServerMessage, { type: T }>),
          )
          return !!found
        })
        return found!
      },
      close: () => socket.close(),
    }
  }
})

async function json<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return (await res.json()) as T
}
