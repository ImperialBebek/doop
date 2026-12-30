import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types'

const mocks = vi.hoisted(() => ({
  renderFrame: vi.fn<(frame: unknown, size: unknown, options: { finishAnimations: boolean }) => Promise<Buffer>>(),
}))
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/render/screenshot.ts', () => ({ renderFrame: mocks.renderFrame }))
/* the canvas has no tasks to read */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

import { buildMcpServer } from '../server/agents/mcp.ts'
import { previewOf } from '../server/agents/chatgptApp.ts'
import { cachedCapture, getImage } from '../server/render/previews.ts'
import { store } from '../server/canvas/store.ts'

const ownerId = 'test-owner-id'
const canvasId = 'shot-canvas'
let frame: Frame

let seq = 0

beforeEach(() => {
  frame = {
    /* a frame of its own per test: the image cache outlives a test */
    id: `shot-frame-${seq++}`,
    canvasId,
    name: 'Hero',
    x: 0,
    y: 0,
    width: 400,
    height: 300,
    html: '<p>one</p>',
    updatedAt: 1,
    updatedBy: ownerId,
  } as Frame
  const canvas: Canvas = { id: canvasId, ownerId, name: 'Shots', frames: [frame], createdAt: 0, updatedAt: 0 }
  store.init([canvas])
  mocks.renderFrame.mockReset()
})

async function screenshot(finishAnimations?: boolean, delay_ms?: number) {
  const server = buildMcpServer('Test Owner', ownerId, 'ChatGPT')
  const client = new Client({ name: 'screenshot-cache-test', version: '1.0.0' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  try {
    return await client.callTool({
      name: 'get_frame_screenshot',
      arguments: { frame_id: frame.id, agent_name: 'Agent', finish_animations: finishAnimations, delay_ms },
    })
  } finally {
    await client.close()
    await server.close()
  }
}

/** The `/i/` request the preview card makes for this frame, read off its `image_url` as the
 *  route reads it. */
function cardRequest(ip: string) {
  const url = new URL(previewOf({ id: canvasId, name: 'Shots' }, [frame]).frames[0]!.image_url)
  expect(url.pathname).toBe(`/i/${frame.id}.jpg`)
  expect(url.searchParams.get('v')).toBe(String(frame.updatedAt))
  expect(url.searchParams.has('card')).toBe(true)
  return {
    ext: 'jpg' as const,
    scale: Number(url.searchParams.get('scale')),
    quality: Number(url.searchParams.get('quality')),
    preview: false,
    card: true,
    ip,
    isAuthenticated: () => Promise.resolve(false),
  }
}

type ImageBlock = { type: string; mimeType?: string; data?: string }

it('returns a JPEG, and the preview card’s load after it is a cached serve', async () => {
  mocks.renderFrame.mockResolvedValue(Buffer.from('first'))
  const result = await screenshot()
  expect(result.isError).toBeFalsy()
  const [image] = result.content as ImageBlock[]
  expect(image).toEqual({ type: 'image', mimeType: 'image/jpeg', data: Buffer.from('first').toString('base64') })
  expect(mocks.renderFrame).toHaveBeenCalledWith(expect.anything(), 1, expect.objectContaining({ type: 'jpeg' }))
  expect(await getImage(frame, cardRequest('ip-a'))).toEqual({ status: 'ok', buf: Buffer.from('first') })
  expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
})

it('links to the frame instead of requesting a different still when the first shot is natural', async () => {
  mocks.renderFrame.mockResolvedValueOnce(Buffer.from('natural')).mockResolvedValueOnce(Buffer.from('settled'))
  const natural = await screenshot(false)
  expect(natural.structuredContent).toMatchObject({
    frames: [{ image_url: '', url: expect.stringContaining(`?frame=${frame.id}`) }],
  })
  expect(natural.content).toContainEqual(
    expect.objectContaining({ type: 'image', data: Buffer.from('natural').toString('base64') }),
  )
  const settled = await screenshot()
  expect(settled.structuredContent).toMatchObject({ frames: [{ image_url: expect.stringContaining('&card') }] })
  expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
})

it.each([0, 1500, 10_000])('captures after %i ms without replacing the ordinary preview', async (delay) => {
  mocks.renderFrame.mockResolvedValueOnce(Buffer.from('ordinary')).mockResolvedValue(Buffer.from('timed'))
  await screenshot()
  const result = await screenshot(undefined, delay)
  expect(result.isError).toBeFalsy()
  expect(result.content).toContainEqual(
    expect.objectContaining({ type: 'image', data: Buffer.from('timed').toString('base64') }),
  )
  expect(mocks.renderFrame).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: frame.id }),
    1,
    expect.objectContaining({ delayMs: delay, finishAnimations: false }),
  )
  expect(await getImage(frame, cardRequest('ip-c'))).toEqual({ status: 'ok', buf: Buffer.from('ordinary') })
  expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
})

it.each([-1, 0.5, 10_001])('rejects delay_ms of %s before starting a render', async (delay) => {
  expect((await screenshot(undefined, delay)).isError).toBe(true)
  expect(mocks.renderFrame).not.toHaveBeenCalled()
})

it('gives each embedded card its own timed JPEG without triggering another render', async () => {
  const capture = async (label: string) => {
    mocks.renderFrame.mockResolvedValueOnce(Buffer.from(label))
    const result = await screenshot(undefined, 1500)
    const { frames } = result.structuredContent as { frames: { image_url: string }[] }
    const url = new URL(frames[0]!.image_url)
    expect(url.pathname).toBe(`/i/${frame.id}.jpg`)
    return url.searchParams.get('capture')!
  }
  const first = await capture('first')
  const second = await capture('second')
  expect(await cachedCapture(frame, first)).toEqual(Buffer.from('first'))
  expect(await cachedCapture(frame, second)).toEqual(Buffer.from('second'))
  expect(await cachedCapture({ ...frame, updatedAt: 2 }, first)).toBeUndefined()
  expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
})

it('can explicitly finish animations after a timed wait', async () => {
  mocks.renderFrame.mockResolvedValue(Buffer.from('timed'))
  await screenshot(true, 1500)
  expect(mocks.renderFrame).toHaveBeenCalledWith(
    expect.anything(),
    1,
    expect.objectContaining({ delayMs: 1500, finishAnimations: true }),
  )
})

it('takes a fresh natural screenshot without reading or replacing the settled one', async () => {
  mocks.renderFrame.mockResolvedValueOnce(Buffer.from('settled')).mockResolvedValue(Buffer.from('natural'))
  await screenshot()
  await screenshot(false)
  await screenshot(false)
  await screenshot(true)
  expect(mocks.renderFrame.mock.calls.map((call) => call[2].finishAnimations)).toEqual([true, false, false])
  expect(await getImage(frame, cardRequest('ip-motion'))).toEqual({ status: 'ok', buf: Buffer.from('settled') })
})

it('does not render an unchanged frame again, and renders an edited one', async () => {
  mocks.renderFrame.mockResolvedValue(Buffer.from('shot'))
  await screenshot()
  await screenshot()
  expect(mocks.renderFrame).toHaveBeenCalledTimes(1)
  frame.html = '<p>two</p>'
  frame.updatedAt = 2
  await screenshot()
  expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
})

it('never files a screenshot under an edit that landed while it rendered', async () => {
  mocks.renderFrame.mockImplementationOnce(async () => {
    /* a collaborator edits the frame while Chromium is still rendering the old HTML */
    frame.html = '<p>two</p>'
    frame.updatedAt = 2
    return Buffer.from('stale')
  })
  mocks.renderFrame.mockResolvedValue(Buffer.from('fresh'))
  await screenshot()
  expect(await getImage(frame, cardRequest('ip-b'))).toEqual({ status: 'ok', buf: Buffer.from('fresh') })
  expect(mocks.renderFrame).toHaveBeenCalledTimes(2)
})
