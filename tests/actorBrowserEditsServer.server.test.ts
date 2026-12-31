import { socketText } from '../server/lib/socketText.ts'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness'
import { actors } from '../server/canvas/actor/actorClient.ts'
import type { EditAnswer, EditError } from '../actors/actor'
import type { Canvas, Frame, FrameVersionInfo, ServerMessage } from '../shared/types'
import { until } from './support/until'

/* A canvas whose writer is its actor (.context/reference/actor-writes.md), end to end
   on a real server and a local actor runtime (`bun run test:actors`; skipped without one): the
   server hands the actor its settings, a browser's edit commits in the actor with the server
   out of its path, and the server files it after the commit (memory, rows, design history,
   activity, sign-off and the room), taking nothing in. The server seeds the canvas's actor when it
   makes it (server/canvas/actor/actorCanvases.ts) and hands the actor its settings. */

const ROOT = process.cwd()
const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
/* a redesign, not a tweak: design history files the state it replaced (a tweak joins the open burst) */
const TWO = '<section><h2>Two</h2><p>A different design altogether, long enough to share little.</p></section>'

describe.skipIf(!ACTORS)('browser edits on a canvas its actor writes', { timeout: 60_000 }, () => {
  let server: Server
  let ada: Client
  let canvas: Canvas
  let frame: Frame

  beforeAll(async () => {
    server = await startServer()
    ada = await new Client(server).signUp('ada@example.com', 'Ada')
    const { dataDir } = server
    const cookies = new Map(ada.cookies)
    await server.stop({ keepData: true })
    runScript(path.join(ROOT, 'scripts', 'feature-flags.ts'), ['enable', 'canvas-actors', 'ada@example.com'])
    server = await startServer({}, dataDir)
    ada = new Client(server)
    ada.cookies = cookies

    canvas = await json<Canvas>(ada.post('/api/canvases', { name: 'Claimed' }))
    expect(canvas.frameStore).toBe('actor')
    frame = await json<Frame>(
      ada.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero', html: '<main><h1>One</h1></main>' }),
    )
    const approved = await ada.put(`/api/frames/${frame.id}/approval`, {
      status: 'ready_for_dev',
      expectedUpdatedAt: frame.updatedAt,
    })
    expect(approved.status).toBe(200)
    const actor = actors.CanvasActor.get(canvas.id)
    await until(async () => (await actor.frames([frame.id]))[0]?.approval?.status === 'ready_for_dev')
    /* the server follows the canvas while a room has it open */
    const room = await joinRoom()
    room.close()
    await until(async () => !!(await actor.editSettingsHeld()))
  }, 120_000)

  afterAll(() => server?.stop())

  it('hands the actor this server’s settings, and sends them again when the page list changes', async () => {
    const actor = actors.CanvasActor.get(canvas.id)
    const held = (await actor.editSettingsHeld())!
    const read = await json<Canvas>(ada.get(`/api/canvases/${canvas.id}`))
    expect(held.settings).toMatchObject({ pages: read.pages!.map((page) => page.id), fonts: [] })
    expect(held.settings.streams).toBeUndefined()
    const pages = [...read.pages!.map(({ id, name }) => ({ id, name })), { id: 'second', name: 'Second' }]
    expect((await ada.put(`/api/canvases/${canvas.id}/pages`, { pages, expectedPages: read.pages })).status).toBe(200)
    await until(async () => !!(await actor.editSettingsHeld())?.settings.pages.includes('second'))
    expect((await actor.editSettingsHeld())!.version).toBeGreaterThan(held.version)
  })

  it('commits a browser’s edit in the actor, and the server files it: memory, history, activity, sign-off, room', async () => {
    const room = await joinRoom()
    const socket = await actorSocket(frame.id)
    const answer = await socket.edit(frame.id, { html: TWO, name: 'Hero, edited' })
    expect(answer).toMatchObject({
      type: 'edited',
      frame: { id: frame.id, html: TWO, name: 'Hero, edited', updatedBy: 'Ada' },
    })
    const committedAt = (answer as EditAnswer).frame!.updatedAt

    /* the room carries it to everyone, at the actor's version */
    await until(() =>
      room.messages.some(
        (m) =>
          m.type === 'frame:updated' &&
          m.frame.id === frame.id &&
          m.frame.html === TWO &&
          m.frame.updatedAt === committedAt,
      ),
    )
    const read = async () =>
      (await json<Canvas>(ada.get(`/api/canvases/${canvas.id}`))).frames.find((f) => f.id === frame.id)!
    expect(await read()).toMatchObject({
      name: 'Hero, edited',
      html: TWO,
      updatedAt: committedAt,
    })
    /* sign-off withdrawn on the server's copy, which everyone reads */
    expect((await read()).approval?.status).toBe('needs_review')
    /* design history kept the state the edit replaced; activity says what changed */
    const versions = await json<FrameVersionInfo[]>(ada.get(`/api/frames/${frame.id}/versions`))
    expect(versions.length).toBeGreaterThan(0)
    expect(room.messages.some((m) => m.type === 'activity' && /updated the design of/.test(m.item.message))).toBe(true)
    /* the actor holds what it committed; nothing was taken in and written back over it */
    const [held] = await actors.CanvasActor.get(canvas.id).frames([frame.id])
    expect(held).toMatchObject({ html: TWO, updatedAt: committedAt })
    socket.close()
    room.close()
  })

  it('answers a version-checked edit the frame moved past with the frame as it stands', async () => {
    const socket = await actorSocket(frame.id)
    const stale = await socket.edit(frame.id, { x: 40 }, 1)
    expect(stale).toMatchObject({ type: 'error', code: 'conflict', frame: { id: frame.id, name: 'Hero, edited' } })
    const current = (stale as EditError).frame!.updatedAt
    expect(await socket.edit(frame.id, { x: 40 }, current)).toMatchObject({ type: 'edited', frame: { x: 40 } })
    await until(async () => {
      const read = await json<Canvas>(ada.get(`/api/canvases/${canvas.id}`))
      return read.frames.find((f) => f.id === frame.id)?.x === 40
    })
    socket.close()
  })

  it('sends a name the canvas lacks back to the app API', async () => {
    const socket = await actorSocket(frame.id)
    expect(await socket.edit(frame.id, { html: '<doop-use component="Nowhere"></doop-use>' })).toMatchObject({
      type: 'error',
      code: 'needs',
      names: ['Nowhere'],
    })
    socket.close()
  })

  it('answers an edit whose answer was lost, retried through the app API under its id, as committed', async () => {
    const room = await joinRoom()
    const socket = await actorSocket(frame.id)
    const read = async () =>
      (await json<Canvas>(ada.get(`/api/canvases/${canvas.id}`))).frames.find((f) => f.id === frame.id)!
    const before = await read()
    const requestId = crypto.randomUUID()
    const patch = { html: '<article><h3>Three</h3><p>Another design, written once, retried once.</p></article>' }
    const edited = await socket.edit(frame.id, patch, before.updatedAt, requestId)
    expect(edited).toMatchObject({ type: 'edited' })
    await until(async () => (await read()).updatedAt === (edited as EditAnswer).frame!.updatedAt)
    const versions = (await json<FrameVersionInfo[]>(ada.get(`/api/frames/${frame.id}/versions`))).length
    const lines = room.messages.filter((m) => m.type === 'activity').length
    /* the answer never reached the browser: the same edit through the app API, under its id and
       the version it was made against, is answered with the frame, no 409 for its own edit */
    const retried = await ada.patch(`/api/frames/${frame.id}`, {
      ...patch,
      expectedUpdatedAt: before.updatedAt,
      requestId,
    })
    expect(retried.status).toBe(200)
    expect(await retried.json()).toMatchObject({ html: patch.html, updatedAt: (edited as EditAnswer).frame!.updatedAt })
    /* nothing written twice: no new version, no new activity line, the actor where it was */
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect((await json<FrameVersionInfo[]>(ada.get(`/api/frames/${frame.id}/versions`))).length).toBe(versions)
    expect(room.messages.filter((m) => m.type === 'activity').length).toBe(lines)
    expect((await actors.CanvasActor.get(canvas.id).frames([frame.id]))[0]!.updatedAt).toBe(
      (edited as EditAnswer).frame!.updatedAt,
    )
    /* one never sent to the actor is run there through the app API under its id */
    const fresh = await ada.patch(`/api/frames/${frame.id}`, {
      name: 'Hero, via the app',
      requestId: crypto.randomUUID(),
    })
    expect(fresh.status).toBe(200)
    expect(await fresh.json()).toMatchObject({ name: 'Hero, via the app' })
    socket.close()
    room.close()
  })

  it('saves a text typed in a frame as that one element, beside what other tabs change', async () => {
    const html = '<main><h1>Headline</h1><p>From $10</p></main>'
    const typed = await json<Frame>(ada.post(`/api/canvases/${canvas.id}/frames`, { name: 'Typed', html }))
    const held = async () => (await actors.CanvasActor.get(canvas.id).frames([typed.id]))[0]!.html
    const save = (tab: string, id: string, body: object) =>
      ada.patch(`/api/frames/${typed.id}/elements/${id}`, { ...body, actor: { clientId: 'adas-browser', tab } })
    const at = (selector: string) => ({ selector, version: typed.updatedAt })

    /* an edit this tab sent straight to the actor is its own, and another tab's is not */
    const socket = await actorSocket(typed.id, 'first')
    const edited = await socket.edit(typed.id, { html: html.replace('$10', '$20') })
    socket.close()
    expect(edited).toMatchObject({ type: 'edited' })
    const { updatedAt } = (edited as EditAnswer).frame!
    await until(async () => {
      const { frames } = await json<Canvas>(ada.get(`/api/canvases/${canvas.id}`))
      return frames.find(({ id }) => id === typed.id)!.updatedAt === updatedAt
    })
    expect((await save('second', 'other0', { at: at('main > h1') })).status).toBe(409)
    expect((await save('first', 'title0', { at: at('main > h1') })).status).toBe(200)
    expect(await held()).toBe('<main><h1 data-doop-id="title0">Headline</h1><p>From $20</p></main>')

    /* typed and named in one request, as when the page is left, and then undone */
    const was = '<p data-doop-id="price0">From $30</p>'
    expect((await save('first', 'price0', { at: at('main > p'), html: was })).status).toBe(200)
    const title = '<h1 data-doop-id="title0">Summer</h1>'
    expect((await save('second', 'title0', { html: title })).status).toBe(200)
    expect((await save('first', 'price0', { html: '<p>From $20</p>', was })).status).toBe(200)
    expect((await save('first', 'title0', { html: '<h1>Headline</h1>', was: '<h1>Winter</h1>' })).status).toBe(409)
    expect(await held()).toBe(`<main>${title}<p data-doop-id="price0">From $20</p></main>`)
  })

  it('gives a text its id at a version that only the actor has yet, and at none that nobody has', async () => {
    const texts = ['first0', 'second', 'third0', 'fourth', 'fifth0']
    const html = texts.map((id) => `<p>${id}</p>`).join('')
    const typed = await json<Frame>(ada.post(`/api/canvases/${canvas.id}/frames`, { name: 'Ahead', html }))
    const name = (id: string, version: number) =>
      ada.patch(`/api/frames/${typed.id}/elements/${id}`, {
        at: { selector: `p:nth-of-type(${texts.indexOf(id) + 1})`, version },
        actor: { clientId: 'adas-browser', tab: 'first' },
      })
    const socket = await actorSocket(typed.id, 'first')
    for (const id of texts) {
      const { frame } = (await socket.edit(typed.id, { html: `${html}<i>${id}</i>` })) as EditAnswer
      expect((await name(id, frame!.updatedAt)).status).toBe(200)
      expect((await name(id, frame!.updatedAt + 60_000)).status).toBe(409)
    }
    socket.close()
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

  /** A browser's socket on the canvas's actor, from a ticket, with `edit` answered as a browser's is. */
  async function actorSocket(frameId: string, tab = 'first') {
    const { websocketUrl } = await json<{ websocketUrl: string }>(
      ada.get(
        `/api/canvases/${canvas.id}/actor?clientId=adas-browser&tab=${tab}&frameId=${encodeURIComponent(frameId)}`,
      ),
    )
    const ws = new WebSocket(websocketUrl)
    const messages: Record<string, unknown>[] = []
    ws.on('message', (data) => messages.push(JSON.parse(socketText(data)) as Record<string, unknown>))
    ws.on('error', () => {})
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    return {
      async edit(
        id: string,
        patch: Record<string, unknown>,
        ifUpdatedAt?: number,
        requestId: string = crypto.randomUUID(),
      ) {
        ws.send(
          JSON.stringify({ type: 'edit', frameId: id, patch, requestId, ...(ifUpdatedAt ? { ifUpdatedAt } : {}) }),
        )
        let answer: EditAnswer | EditError | undefined
        await until(() => {
          answer = messages.find(
            (m) => (m.type === 'edited' || m.type === 'error') && m.requestId === requestId,
          ) as unknown as EditAnswer | EditError | undefined
          return !!answer
        })
        return answer!
      },
      close: () => ws.close(),
    }
  }

  async function joinRoom() {
    const socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: ada.header() } })
    const messages: ServerMessage[] = []
    socket.on('message', (data) => messages.push(JSON.parse(socketText(data)) as ServerMessage))
    socket.on('error', () => {})
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    socket.send(JSON.stringify({ type: 'join', canvasId: canvas.id, clientId: 'room', name: 'Room', kind: 'user' }))
    await until(() => messages.some((m) => m.type === 'init'))
    return { messages, close: () => socket.close() }
  }
})

async function json<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return (await res.json()) as T
}
