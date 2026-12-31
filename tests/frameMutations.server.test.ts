import { socketText } from '../server/lib/socketText.ts'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type { ClientCanvas, Canvas, Frame, ServerMessage } from '../shared/types'
import { Client, startServer, type Server } from './harness.ts'

/**
 * Frame writes through the REST API against the REAL server (see ./harness.ts), one server for
 * the file. Each block signs up an account of its own and works on canvases of its own, so none
 * leans on another's state or order. What must outlive a restart is checked once, by the last
 * block, which restarts the server on the same database (and port, so the accounts signed in
 * before it still reach it).
 */

let server: Server

beforeAll(async () => {
  server = await startServer()
}, 70_000)

afterAll(() => server?.stop())

describe('frame lock', () => {
  let owner: Client
  beforeAll(async () => {
    owner = await new Client(server).signUp('lock@test.dev', 'Lock Owner')
  })

  it('locks and unlocks a frame through the frame update API', async () => {
    const canvas: Canvas = await (await owner.post('/api/canvases', { name: 'Locks' })).json()
    const frame: Frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero' })).json()
    expect(frame.locked).toBeUndefined()

    const locked = await owner.patch(`/api/frames/${frame.id}`, { locked: true })
    expect(locked.status).toBe(200)
    expect(((await locked.json()) as Frame).locked).toBe(true)

    /* the lock is part of the frame everyone loads, not a client-side flag */
    const loaded: Canvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
    expect(loaded.frames.find((f) => f.id === frame.id)?.locked).toBe(true)

    /* a lock travels alongside other metadata, and other fields still land */
    const moved: Frame = await (await owner.patch(`/api/frames/${frame.id}`, { x: 40, name: 'Hero v2' })).json()
    expect(moved).toMatchObject({ x: 40, name: 'Hero v2', locked: true })

    const unlocked: Frame = await (await owner.patch(`/api/frames/${frame.id}`, { locked: false })).json()
    expect(unlocked.locked).toBe(false)
  })
})

describe('frame rotation', () => {
  let owner: Client
  beforeAll(async () => {
    owner = await new Client(server).signUp('turn@test.dev', 'Turn Owner')
  })

  it('turns a frame through the frame update API and straightens it with zero', async () => {
    const canvas: Canvas = await (await owner.post('/api/canvases', { name: 'Turns' })).json()
    const frame: Frame = await (await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero' })).json()
    expect(frame.rotation).toBeUndefined()

    const turned = await owner.patch(`/api/frames/${frame.id}`, { rotation: 30 })
    expect(turned.status).toBe(200)
    expect(((await turned.json()) as Frame).rotation).toBe(30)

    /* the turn is part of the frame everyone loads */
    const loaded: Canvas = await (await owner.get(`/api/canvases/${canvas.id}`)).json()
    expect(loaded.frames.find((f) => f.id === frame.id)?.rotation).toBe(30)

    /* the box stays the unrotated one, and other fields still land */
    const moved: Frame = await (await owner.patch(`/api/frames/${frame.id}`, { x: 40, width: 300 })).json()
    expect(moved).toMatchObject({ x: 40, width: 300, rotation: 30 })

    /* stored in (-180, 180], so a full turn plus a quarter is a quarter */
    const wrapped: Frame = await (await owner.patch(`/api/frames/${frame.id}`, { rotation: 630 })).json()
    expect(wrapped.rotation).toBe(-90)

    const straight: Frame = await (await owner.patch(`/api/frames/${frame.id}`, { rotation: 0 })).json()
    expect(straight.rotation).toBeUndefined()

    const bad = await owner.patch(`/api/frames/${frame.id}`, { rotation: 'sideways' })
    expect(bad.status).toBe(400)
  })
})

/* the eye in the Layers panel PATCHes `hidden`, and every client reads it back off the canvas, so
   what the route stores is what everyone sees */
describe('frame hidden flag', () => {
  let client: Client
  let canvasId: string
  beforeAll(async () => {
    client = await new Client(server).signUp('hidden@test.dev', 'Hider')
    canvasId = (await (await client.post('/api/canvases', { name: 'Hidden' })).json()).id
  })

  async function newFrame(name: string): Promise<string> {
    return (await (await client.post(`/api/canvases/${canvasId}/frames`, { name })).json()).id as string
  }
  async function frameOf(frameId: string): Promise<{ hidden?: boolean; name: string }> {
    const canvas: ClientCanvas = await (await client.get(`/api/canvases/${canvasId}`)).json()
    return canvas.frames.find((f) => f.id === frameId)!
  }

  it('hides and shows a frame through PATCH', async () => {
    const id = await newFrame('eye')
    expect((await frameOf(id)).hidden).toBeFalsy()
    const hidden = await (await client.patch(`/api/frames/${id}`, { hidden: true })).json()
    expect(hidden.hidden).toBe(true)
    expect((await frameOf(id)).hidden).toBe(true)
    const shown = await (await client.patch(`/api/frames/${id}`, { hidden: false })).json()
    expect(shown.hidden).toBe(false)
    expect((await frameOf(id)).hidden).toBe(false)
  })

  it('takes only a literal true as hidden', async () => {
    const id = await newFrame('strict')
    await client.patch(`/api/frames/${id}`, { hidden: true })
    const frame = await (await client.patch(`/api/frames/${id}`, { hidden: 'yes' })).json()
    expect(frame.hidden).toBe(false)
  })

  it('creates a frame hidden when asked, so undoing a delete brings it back as it was', async () => {
    const res = await client.post(`/api/canvases/${canvasId}/frames`, { name: 'restored', hidden: true })
    const created = await res.json()
    expect(created.hidden).toBe(true)
    expect((await frameOf(created.id)).hidden).toBe(true)
    const plain = await (await client.post(`/api/canvases/${canvasId}/frames`, { name: 'plain' })).json()
    expect(plain.hidden).toBeFalsy()
  })

  it('leaves the flag alone when a patch does not mention it', async () => {
    const id = await newFrame('untouched')
    await client.patch(`/api/frames/${id}`, { hidden: true })
    const frame = await (await client.patch(`/api/frames/${id}`, { name: 'renamed' })).json()
    expect(frame.name).toBe('renamed')
    expect(frame.hidden).toBe(true)
  })
})

/* A REST write carries the browser tab's presence token, so the room can
   tell the tab's own saves from everyone else's: the client only flashes
   a frame for an actor whose clientId is not its own. The name still
   comes from the account, never from the body. */
describe('the actor of a REST write', () => {
  let owner: Client
  beforeAll(async () => {
    owner = await new Client(server).signUp('actor-tab@test.dev', 'Tab Owner')
  })

  it('keeps the tab client id on a REST write and takes the name from the account', async () => {
    const canvas: Canvas = await (await owner.post('/api/canvases', { name: 'Tabs' })).json()
    const frame: Frame = await (
      await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Card', html: '<p>Card</p>' })
    ).json()
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    const messages: ServerMessage[] = []
    ws.on('message', (data) => messages.push(JSON.parse(socketText(data))))
    try {
      await new Promise<void>((resolve) => ws.once('open', resolve))
      ws.send(JSON.stringify({ type: 'join', canvasId: canvas.id, clientId: 'tab-a', name: 'Tab Owner', kind: 'user' }))
      await expect.poll(() => messages.some((m) => m.type === 'init')).toBe(true)
      const response = await owner.patch(`/api/frames/${frame.id}`, {
        x: 300,
        actor: { clientId: 'tab-a', name: 'Forged name', kind: 'agent' },
      })
      expect(response.status).toBe(200)
      await expect
        .poll(() => messages.find((m) => m.type === 'frame:updated' && m.frame.id === frame.id))
        .toMatchObject({ actor: { clientId: 'tab-a', name: 'Tab Owner', kind: 'user' } })
      /* a body without a token (an older client, a script) still works */
      expect((await owner.patch(`/api/frames/${frame.id}`, { x: 310 })).status).toBe(200)
      await expect
        .poll(() => messages.filter((m) => m.type === 'frame:updated' && m.frame.id === frame.id).length)
        .toBe(2)
      const second = messages.filter((m) => m.type === 'frame:updated' && m.frame.id === frame.id)[1]
      expect(second).toMatchObject({ actor: { name: 'Tab Owner', kind: 'user' } })
      expect((second as { actor: { clientId?: string } }).actor.clientId).toBeUndefined()
    } finally {
      ws.close()
    }
  })
})

/* Agents have shipped whole documents as entities, which the frame iframe then renders as
   visible source text: these tests pin the repair down to what is stored. */
describe('escaped HTML never reaches a frame', () => {
  let client: Client
  let canvasId: string
  beforeAll(async () => {
    client = await new Client(server).signUp('frames@test.dev', 'Framer')
    canvasId = (await (await client.post('/api/canvases', { name: 'HTML' })).json()).id
  })

  async function newFrame(name: string): Promise<string> {
    return (await (await client.post(`/api/canvases/${canvasId}/frames`, { name })).json()).id as string
  }
  async function htmlOf(frameId: string): Promise<string> {
    const canvas: ClientCanvas = await (await client.get(`/api/canvases/${canvasId}`)).json()
    return canvas.frames.find((f) => f.id === frameId)!.html
  }

  it('decodes a one-shot write sent as entities', async () => {
    const id = await newFrame('one-shot')
    await client.patch(`/api/frames/${id}`, {
      html: '&lt;!doctype html&gt;&lt;html&gt;&lt;body&gt;&lt;h1&gt;Hi&lt;/h1&gt;&lt;/body&gt;&lt;/html&gt;',
    })
    expect(await htmlOf(id)).toBe('<!doctype html><html><body><h1>Hi</h1></body></html>')
  })

  it('decodes every chunk of a stream whose opening chunk was escaped', async () => {
    const id = await newFrame('escaped stream')
    /* only the first chunk is sniffed; the rest ride the latch — the middle one
       holds no entity at all and must still land in an unescaped document */
    await client.post(`/api/frames/${id}/append`, { html_chunk: '&lt;!doctype html&gt;&lt;html&gt;', start: true })
    await client.post(`/api/frames/${id}/append`, { html_chunk: '&lt;body class=&quot;p&quot;&gt;' })
    await client.post(`/api/frames/${id}/append`, { html_chunk: 'plain text' })
    await client.post(`/api/frames/${id}/append`, { html_chunk: '&lt;/body&gt;&lt;/html&gt;', done: true })
    expect(await htmlOf(id)).toBe('<!doctype html><html><body class="p">plain text</body></html>')
  })

  it('leaves a raw stream untouched, escaped code samples included', async () => {
    const id = await newFrame('raw stream')
    const doc = '<!doctype html><html><body><code>&lt;div class="card"&gt;</code></body></html>'
    await client.post(`/api/frames/${id}/append`, { html_chunk: doc.slice(0, 30), start: true })
    await client.post(`/api/frames/${id}/append`, { html_chunk: doc.slice(30), done: true })
    expect(await htmlOf(id)).toBe(doc)
  })
})

describe('conditional frame saves', () => {
  let owner: Client
  let canvasId: string
  beforeAll(async () => {
    owner = await new Client(server).signUp('paths@test.dev', 'Path editor')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Paths' })).json()) as Canvas).id
  })

  async function newFrame(): Promise<Frame> {
    return (
      await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Path', html: '<p>Original</p>' })
    ).json() as Promise<Frame>
  }

  it.each(['', 'large '.repeat(6000)])(
    'accepts only one of two simultaneous saves at the same version (#%#)',
    async (padding) => {
      const frame = await newFrame()
      const responses = await Promise.all(
        ['<p>First user</p>', '<p>Second user</p>'].map((html) =>
          owner.patch(`/api/frames/${frame.id}`, { html: html + padding, expectedUpdatedAt: frame.updatedAt }),
        ),
      )
      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409])
      const winner = (await responses.find((r) => r.status === 200)!.json()) as Frame
      const conflict = await responses.find((r) => r.status === 409)!.json()
      expect(winner.updatedAt).toBeGreaterThan(frame.updatedAt)
      expect(conflict.frame).toEqual(winner)
      const canvas = (await (await owner.get(`/api/canvases/${canvasId}`)).json()) as Canvas
      expect(canvas.frames.find((f) => f.id === frame.id)).toEqual(winner)
    },
  )

  it('preserves a layer added after the client read its frame', async () => {
    const frame = await newFrame()
    const html = frame.html + '<p>Another user added this layer</p>'
    await owner.patch(`/api/frames/${frame.id}`, { html })
    const stale = await owner.patch(`/api/frames/${frame.id}`, {
      html: '<p>Stale path edit</p>',
      expectedUpdatedAt: frame.updatedAt,
    })
    expect(stale.status).toBe(409)
    expect((await stale.json()).frame.html).toBe(html)
  })

  it.each([null, '1', -1, 1.5])('rejects invalid frame versions: %s', async (expectedUpdatedAt) => {
    const frame = await newFrame()
    const response = await owner.patch(`/api/frames/${frame.id}`, { html: 'Invalid', expectedUpdatedAt })
    expect(response.status).toBe(400)
    const canvas = (await (await owner.get(`/api/canvases/${canvasId}`)).json()) as Canvas
    expect(canvas.frames.find((f) => f.id === frame.id)?.html).toBe(frame.html)
  })

  it('refuses to delete a frame edited after the client read it', async () => {
    const frame = await newFrame()
    const updated = await (await owner.patch(`/api/frames/${frame.id}`, { html: '<p>New work</p>' })).json()
    const stale = await owner.req(`/api/frames/${frame.id}`, {
      method: 'DELETE',
      body: JSON.stringify({ expectedUpdatedAt: frame.updatedAt }),
    })
    expect(stale.status).toBe(409)
    expect((await stale.json()).frame).toEqual(updated)
    const canvas = (await (await owner.get(`/api/canvases/${canvasId}`)).json()) as Canvas
    expect(canvas.frames.find((f) => f.id === frame.id)).toEqual(updated)
    const removed = await owner.req(`/api/frames/${frame.id}`, {
      method: 'DELETE',
      body: JSON.stringify({ expectedUpdatedAt: updated.updatedAt }),
    })
    expect(removed.status).toBe(200)
  })

  it.each([null, '1', -1, 1.5])('rejects invalid deletion versions: %s', async (expectedUpdatedAt) => {
    const frame = await newFrame()
    const response = await owner.req(`/api/frames/${frame.id}`, {
      method: 'DELETE',
      body: JSON.stringify({ expectedUpdatedAt }),
    })
    expect(response.status).toBe(400)
    const canvas = (await (await owner.get(`/api/canvases/${canvasId}`)).json()) as Canvas
    expect(canvas.frames.some((f) => f.id === frame.id)).toBe(true)
  })

  it('still allows deletion without a version for existing clients', async () => {
    const frame = await newFrame()
    expect((await owner.req(`/api/frames/${frame.id}`, { method: 'DELETE' })).status).toBe(200)
  })
})

/* One restart for everything that must be stored rather than held in memory: a lock, a turn, a
   whole canvas duplicate (its frame, uploaded image and guideline), and the embedded
   database itself, which a graceful shutdown closes. */
describe('across a server restart', () => {
  it('keeps locks, turns and a complete canvas duplicate, and closes the database on the way down', async () => {
    const owner = await new Client(server).signUp('durable@test.dev', 'Durable Owner')

    /* a lock */
    const locks: Canvas = await (await owner.post('/api/canvases', { name: 'Durable locks' })).json()
    const lockedFrame: Frame = await (await owner.post(`/api/canvases/${locks.id}/frames`, { name: 'Kept' })).json()
    expect((await owner.patch(`/api/frames/${lockedFrame.id}`, { locked: true })).status).toBe(200)

    /* a frame created already turned */
    const turns: Canvas = await (await owner.post('/api/canvases', { name: 'Durable turns' })).json()
    const tilted: Frame = await (
      await owner.post(`/api/canvases/${turns.id}/frames`, { name: 'Tilted', rotation: -12.5 })
    ).json()
    expect(tilted.rotation).toBe(-12.5)

    /* a duplicate of a canvas with an uploaded image and a guideline */
    const source = await (await owner.post('/api/canvases', { name: 'Persistent design' })).json()
    const sourceFrame = await (await owner.post(`/api/canvases/${source.id}/frames`, { name: 'Image frame' })).json()
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    const upload = await owner.req(`/api/canvases/${source.id}/assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: png,
    })
    const asset = await upload.json()
    expect(upload.status, JSON.stringify(asset)).toBe(200)
    expect(
      (
        await owner.patch(`/api/frames/${sourceFrame.id}`, {
          html: `<img src="${asset.url}" alt="persistent duplicate">`,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await owner.req(`/api/canvases/${source.id}/guidelines/brand`, {
          method: 'PUT',
          body: JSON.stringify({ markdown: 'Use the brand blue.', title: 'Brand' }),
        })
      ).status,
    ).toBe(200)
    const duplicateResponse = await owner.post(`/api/canvases/${source.id}/duplicate`)
    const duplicate = await duplicateResponse.json()
    expect(duplicateResponse.status, JSON.stringify(duplicate)).toBe(200)

    /* the embedded database is open while the server runs, and closed by a graceful shutdown */
    const pidFile = path.join(server.dataDir, 'data', 'pg', 'postmaster.pid')
    expect(existsSync(pidFile)).toBe(true)
    const dataDir = server.dataDir
    await server.stop({ keepData: true })
    expect(existsSync(pidFile)).toBe(false)
    server = await startServer({}, dataDir)

    const again = new Client(server)
    expect(
      (await again.post('/api/auth/sign-in/email', { email: 'durable@test.dev', password: 'password12345' })).status,
    ).toBe(200)

    const lockedAgain: Canvas = await (await again.get(`/api/canvases/${locks.id}`)).json()
    expect(lockedAgain.frames.find((f) => f.id === lockedFrame.id)?.locked).toBe(true)

    const turnedAgain: Canvas = await (await again.get(`/api/canvases/${turns.id}`)).json()
    expect(turnedAgain.frames.find((f) => f.id === tilted.id)?.rotation).toBe(-12.5)

    const response = await again.get(`/api/canvases/${duplicate.id}`)
    const restored: ClientCanvas = await response.json()
    expect(response.status, JSON.stringify(restored)).toBe(200)
    expect(restored.linkAccess).toBeUndefined()
    expect(restored.memberIds).toBeUndefined()
    expect(restored.frames).toHaveLength(1)
    expect(restored.frames[0]!.id).not.toBe(sourceFrame.id)
    expect(restored.guidelines).toMatchObject([{ name: 'brand', markdown: 'Use the brand blue.', title: 'Brand' }])

    const assetPath = new URL(restored.frames[0]!.html.match(/src="([^"]+)"/)![1]!).pathname
    const copiedAsset = await fetch(`${server.base}${assetPath}`)
    expect(copiedAsset.status).toBe(200)
    expect(copiedAsset.headers.get('content-type')).toBe('image/png')
  }, 70_000)
})
