import { socketText } from '../server/lib/socketText.ts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { Client, startServer, type Server } from './harness'
import { until } from './support/until'

/*
 * Activity lines are not kept in memory: each goes to the table and to the room as it happens,
 * and the Activity tab and Home's feed read them back from the table.
 */

interface Line {
  message: string
  at: number
}

describe('activity, read from the table when shown', () => {
  let server: Server
  let owner: Client
  let stranger: Client
  let canvasId: string

  beforeAll(async () => {
    const first = await startServer()
    owner = await new Client(first).signUp('owner@activity.test', 'Owner')
    stranger = await new Client(first).signUp('stranger@activity.test', 'Stranger')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Feed' })).json()) as { id: string }).id
    for (const name of ['First', 'Second'])
      await owner.post(`/api/canvases/${canvasId}/frames`, { name, html: '<!doctype html><html><body></body></html>' })
    /* a restart: the lines are in the table alone, and no canvas is in memory */
    await first.stop({ keepData: true })
    server = await startServer({}, first.dataDir)
    owner = new Client(server)
    stranger = new Client(server)
    for (const [client, email] of [
      [owner, 'owner@activity.test'],
      [stranger, 'stranger@activity.test'],
    ] as const)
      expect((await client.post('/api/auth/sign-in/email', { email, password: 'password12345' })).status).toBe(200)
  }, 120_000)

  afterAll(() => server?.stop())

  it('lists a canvas’s lines newest first, to those who can see it', async () => {
    const lines = (await (await owner.get(`/api/canvases/${canvasId}/activity`)).json()) as Line[]
    expect(lines.map((line) => line.message).slice(0, 2)).toEqual([
      expect.stringContaining('Second'),
      expect.stringContaining('First'),
    ])
    expect(lines[0]!.at).toBeGreaterThanOrEqual(lines[1]!.at)
    expect((await stranger.get(`/api/canvases/${canvasId}/activity`)).status).toBe(403)
    /* read without loading the canvas's frames */
    const store = (await (await fetch(`${server.base}/healthz/store`)).json()) as { loaded: number }
    expect(store.loaded).toBe(0)
  })

  it('feeds Home from the canvases the person can see', async () => {
    const home = (await (await owner.get('/api/home/activity')).json()) as (Line & { canvasName: string })[]
    expect(home[0]).toMatchObject({ canvasId, canvasName: 'Feed', message: expect.stringContaining('Second') })
    expect(await (await stranger.get('/api/home/activity')).json()).toEqual([])
  })

  it('sends the room no lines on join, and each new one as it happens', async () => {
    const messages: { type: string; activity?: unknown[]; item?: Line }[] = []
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'feed', name: 'o', kind: 'user' })))
    ws.on('message', (data) => messages.push(JSON.parse(socketText(data)) as (typeof messages)[number]))
    ws.on('error', () => {})
    const init = await until(() => messages.find((message) => message.type === 'init'))
    expect(init.activity).toEqual([])
    await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Third', html: '<!doctype html><html></html>' })
    const heard = await until(() => messages.find((message) => message.type === 'activity'))
    expect(heard.item!.message).toContain('Third')
    ws.close()
  })
})
