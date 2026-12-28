import { expect, it } from 'vitest'
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import sharp from 'sharp'
import { findBrowserPath } from '../server/render/screenshot.ts'
import { Client, startServer } from './harness.ts'

it.skipIf(!findBrowserPath())(
  'captures a finished fade and serves that same JPEG to the chat card',
  async () => {
    const server = await startServer()
    const agent = new McpClient({ name: 'ChatGPT', version: '1.0.0' })
    try {
      const owner = await new Client(server).signUp('banner@test.dev', 'Banner Owner')
      const canvas = await (await owner.post('/api/canvases', { name: 'Motion' })).json()
      const html = `<!doctype html><style>
      body { background: red; animation: fade 500ms linear forwards }
      @keyframes fade { to { background: blue } }
    </style><body></body>`
      const frame = await (
        await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Banner', width: 320, height: 100, html })
      ).json()
      const { secret } = await (await owner.post('/api/agent-keys', { name: 'Banner agent' })).json()
      await agent.connect(
        new StreamableHTTPClientTransport(new URL('/mcp', server.base), {
          requestInit: { headers: { Authorization: `Bearer ${secret}` } },
        }),
      )
      const result = await agent.callTool({
        name: 'get_frame_screenshot',
        arguments: { frame_id: frame.id, delay_ms: 1000, finish_animations: false, agent_name: 'Tester' },
      })
      expect(result.isError).toBeFalsy()
      const { frames } = result.structuredContent as { frames: { image_url: string }[] }
      const url = new URL(frames[0]!.image_url)
      expect(url.searchParams.has('capture')).toBe(true)
      const preview = await fetch(url)
      expect(preview.status).toBe(200)
      const jpeg = Buffer.from(await preview.arrayBuffer())
      expect(result.content).toContainEqual(
        expect.objectContaining({ type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') }),
      )
      const pixels = await sharp(jpeg).removeAlpha().raw().toBuffer()
      expect(pixels[0]).toBeLessThan(10)
      expect(pixels[2]).toBeGreaterThan(245)
      url.searchParams.set('capture', 'missing')
      expect((await fetch(url)).status).toBe(404)
    } finally {
      await agent.close()
      await server.stop()
    }
  },
  90_000,
)
