import { afterAll, expect, it, vi } from 'vitest'
import { api } from '../src/lib/api'
import { findBrowserPath } from '../server/render/screenshot'
import { Client, startServer, type Server } from './harness'
import { until } from './support/until'

let server: Server
afterAll(() => server?.stop())

it.skipIf(!findBrowserPath())(
  'keeps a private preview across restart and refreshes changed revisions, nested styles and tokens',
  async () => {
    const actor = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
    server = await startServer({ CANVAS_ACTORS_SIGNUP_CAP: actor ? '1' : '0' })
    const email = 'component-previews@test.dev'
    let owner = await new Client(server).signUp(email, 'Owner')
    const { id: workspaceId } = await (await owner.post('/api/workspaces', { name: 'Library test' })).json()
    const { id, frameStore } = await (await owner.post('/api/canvases', { name: 'Cards', workspaceId })).json()
    expect(frameStore ?? 'server').toBe(actor ? 'actor' : 'server')
    const base = `/api/canvases/${id}`
    const create = async (name: string, html: string, css = '') => {
      const res = await owner.post(base + '/components', { name, html, css })
      expect(res.status).toBe(200)
      return (await res.json()).component.id as string
    }
    const child = await create(
      'Tag',
      '<div class="tag">Tag</div>',
      '.tag{background:var(--ink,red);width:300px;height:50px}',
    )
    const parent = await create('Outer', '<section><doop-use component="Tag"></doop-use></section>')
    const url = base + '/components/' + parent + '/preview'
    const card = async () => {
      const response = await owner.get(url + '?thumbnail=1')
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toContain('private')
      return (await response.json()) as { image?: string; html?: string }
    }
    const saved = () => until(async () => (await card()).image, { interval: 100, what: 'saved component preview' })
    expect((await card()).html).toContain('Tag')
    const first = await saved()
    expect(first).toMatch(/^data:image\/webp;base64,UklGR/)
    const stranger = await new Client(server).signUp('no-access@test.dev', 'Stranger')
    expect((await stranger.get(url + '?thumbnail=1')).status).toBe(403)
    expect((await (await owner.get(url)).json()).html).toContain('Tag')
    await server.settleWrites()
    const { dataDir } = server
    await server.stop({ keepData: true })
    server = await startServer({}, dataDir)
    owner = new Client(server)
    expect((await owner.post('/api/auth/sign-in/email', { email, password: 'password12345' })).status).toBe(200)
    expect((await card()).image).toBe(first)
    expect(
      (await owner.post(base + '/tokens', { tokens: [{ name: '--ink', type: 'color', value: '#00ff00' }] })).status,
    ).toBe(200)
    expect((await card()).html).toContain('#00ff00')
    const green = await saved()
    expect(green).not.toBe(first)
    expect(
      (await owner.patch(base + '/components/' + child, { css: '.tag{background:blue;width:300px;height:50px}' }))
        .status,
    ).toBe(200)
    expect((await card()).html).toContain('background:blue')
    const blue = await saved()
    expect(blue).not.toBe(green)
    expect(
      (await owner.patch(base + '/components/' + parent, { css: 'section{padding:20px;background:orange}' })).status,
    ).toBe(200)
    expect((await card()).html).toContain('orange')
    expect(await saved()).not.toBe(blue)

    // Drive the browser's library URL against the server with this owner's session.
    expect((await owner.post(base + '/library/publish', {})).status).toBe(200)
    const { id: consumer } = await (await owner.post('/api/canvases', { name: 'Consumer', workspaceId })).json()
    const original = globalThis.fetch
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      headers.set('Cookie', owner.header())
      return original(server.base + path, { ...init, headers })
    })
    try {
      const published = () => api.libraryPreview(consumer, id, child)
      const image = await until(
        async () => {
          const preview = await published()
          return 'image' in preview && preview.image
        },
        { interval: 150, what: 'a published library thumbnail' },
      )
      expect(image).toMatch(/^data:image\/webp;base64,UklGR/)
      expect(await published()).toEqual({ image })
    } finally {
      vi.unstubAllGlobals()
    }
  },
  60000,
)
