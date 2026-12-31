import { socketText } from '../server/lib/socketText.ts'
import WebSocket from 'ws'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas, Frame, ServerMessage } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/* A join from before page loading (the native apps) gets every frame composed in its init. The
   frames are composed one per event-loop turn before the join enters the room, so an edit or a
   token change can land while they are composed: the init carries each frame as it is when the
   init is sent, not as it was composed. */

const FRAMES = 300

let server: Server
let owner: Client
let canvas: Canvas
const frames: Frame[] = []

beforeAll(async () => {
  server = await startServer()
  owner = await new Client(server).signUp('legacy-init@test.dev', 'Init Owner')
  canvas = await (await owner.post('/api/canvases', { name: 'Composed ahead' })).json()
  const made = await owner.post(`/api/canvases/${canvas.id}/tokens`, {
    tokens: [{ name: '--brand', type: 'color', value: '#ff0000' }],
  })
  expect(made.status).toBe(200)
  /* enough frames that composing them takes many turns of the event loop */
  for (let n = 0; n < FRAMES; n++) {
    const res = await owner.post(`/api/canvases/${canvas.id}/frames`, {
      name: `Card ${n}`,
      html: `<div style="color: var(--brand)">card ${n} ${'filler '.repeat(400)}</div>`,
    })
    frames.push(await res.json())
  }
}, 300_000)

afterAll(() => server?.stop())

/** Join as a native app (no pagesOnDemand), run `meanwhile` as the join composes, and answer
 *  the init it is sent. */
async function joinWhile(meanwhile: () => Promise<void>): Promise<Extract<ServerMessage, { type: 'init' }>> {
  const messages: ServerMessage[] = []
  const socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
  socket.on('message', (data) => messages.push(JSON.parse(socketText(data)) as ServerMessage))
  await new Promise((resolve) => socket.once('open', resolve))
  try {
    socket.send(
      JSON.stringify({
        type: 'join',
        canvasId: canvas.id,
        clientId: `phone-${Math.random()}`,
        name: 'Owner',
        kind: 'user',
      }),
    )
    await meanwhile()
    const deadline = Date.now() + 20_000
    for (;;) {
      const init = messages.find((m): m is Extract<ServerMessage, { type: 'init' }> => m.type === 'init')
      if (init) return init
      if (Date.now() > deadline) throw new Error('no init')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  } finally {
    socket.close()
  }
}

const htmlIn = (init: Extract<ServerMessage, { type: 'init' }>, id: string) =>
  init.canvas.frames.find((frame) => frame.id === id)?.html ?? ''

it('carries in init a frame edited after it was composed, as edited', async () => {
  /* the first frame is composed first: an edit sent with the join lands after it */
  const first = frames[0]!
  const init = await joinWhile(async () => {
    const res = await owner.patch(`/api/frames/${first.id}`, { html: '<div style="color: var(--brand)">edited</div>' })
    expect(res.status).toBe(200)
  })
  expect(init.canvas.frames.filter((frame) => typeof frame.html === 'string')).toHaveLength(FRAMES)
  expect(htmlIn(init, first.id)).toContain('edited')
})

it('carries in init every frame with a token value changed while they were composed', async () => {
  const init = await joinWhile(async () => {
    const res = await owner.put(`/api/canvases/${canvas.id}/tokens/${encodeURIComponent('--brand')}`, {
      value: '#00aa00',
    })
    expect(res.status).toBe(200)
  })
  for (const frame of frames) {
    expect(htmlIn(init, frame.id)).toContain('--brand:#00aa00')
    expect(htmlIn(init, frame.id)).not.toContain('--brand:#ff0000')
  }
})
