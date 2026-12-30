import express from 'express'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { extensions } from '../server/extensions.ts'
import { mountFrameImageRoutes } from '../server/assets/routes/assets.ts'
import { renderableFrame } from '../server/canvas/frames/unloadedFrames.ts'
import { store } from '../server/canvas/store.ts'
import type { Frame } from '../shared/types.ts'

vi.mock('../server/canvas/frames/unloadedFrames.ts', { spy: true })

afterEach(() => {
  vi.restoreAllMocks()
})

it('downloads a registered frame format and limits expensive renders per IP', async () => {
  const frame: Frame = {
    id: 'card',
    canvasId: 'canvas',
    pageId: 'page',
    name: '  Card/ "Front"! ',
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    html: '<p>Front</p>',
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  }
  vi.spyOn(store, 'getFrame').mockReturnValue(frame)
  const load = vi.mocked(renderableFrame).mockResolvedValue(frame)
  const render = vi.fn(async (source: Frame) => Buffer.from(source.html))
  const app = express()
  app.set('trust proxy', 'loopback')
  extensions.push({
    id: 'test-file',
    publicFrameExport: {
      format: 'example',
      contentType: 'application/x-example',
      perMinute: 1,
      description: 'Test export',
      note: '',
      render,
    },
  })
  try {
    mountFrameImageRoutes(app)
  } finally {
    extensions.pop()
  }

  const server = app.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/i/${frame.id}.example`
    const download = (ip: string) => fetch(url, { headers: { 'X-Forwarded-For': ip } })
    const first = await download('192.0.2.1')
    expect(first.status).toBe(200)
    expect(first.headers.get('Content-Type')).toBe('application/x-example')
    expect(first.headers.get('Content-Disposition')).toBe('attachment; filename="Card Front.example"')
    expect(await first.text()).toBe(frame.html)
    expect(render).toHaveBeenCalledWith(frame)

    const limited = await download('192.0.2.1')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).toBe('60')
    expect(await limited.json()).toMatchObject({ error: expect.stringContaining('rate limit') })
    expect(load).toHaveBeenCalledExactlyOnceWith(frame.id)
    expect(render).toHaveBeenCalledTimes(1)

    const other = await download('192.0.2.2')
    expect(other.status).toBe(200)
    expect(await other.text()).toBe(frame.html)
    expect(render).toHaveBeenCalledTimes(2)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
