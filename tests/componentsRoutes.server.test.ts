import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness'

/* The real server and database: the migration, the REST routes and access
   rules, and components surviving a restart with their instances still live. */

const doc = (body: string) =>
  `<!doctype html><html><head><style>.tag{color:red}</style></head><body>${body}</body></html>`

describe('component routes', () => {
  let server: Server
  let owner: Client
  let stranger: Client
  let canvasId: string
  let frameId: string
  let componentId: string

  beforeAll(async () => {
    server = await startServer()
    owner = await new Client(server).signUp('owner@components.test', 'Owner')
    stranger = await new Client(server).signUp('stranger@components.test', 'Stranger')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Routes' })).json()) as { id: string }).id
    const frame = (await (
      await owner.post(`/api/canvases/${canvasId}/frames`, {
        name: 'Tags',
        html: doc('<span class="tag" data-doop-id="tagone">One</span><span class="tag">Two</span>'),
      })
    ).json()) as { id: string }
    frameId = frame.id
  }, 60_000)

  afterAll(() => server?.stop())

  it('creates from an element, links nothing else, and takes a copy replaced with <doop-use>', async () => {
    const res = await owner.post(`/api/canvases/${canvasId}/components`, { name: 'Tag', frameId, element: 'tagone' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      component: { id: string; rev: number; props: { name: string }[] }
      frames: { id: string; html: string }[]
    }
    componentId = body.component.id
    expect(body.component.rev).toBe(1)
    /* kept empty for an editor loaded before replace_matching went, which reads it */
    expect(body).toMatchObject({ converted: [] })
    expect(body.frames.map((f) => f.id)).toEqual([frameId])
    const html = body.frames[0]!.html
    expect(html).toContain(`data-doop-component="${componentId}"`)
    expect(html).not.toContain('data-doop-instance')
    /* the copy is the writer's to replace */
    const prop = body.component.props[0]!.name
    const replaced = await owner.patch(`/api/frames/${frameId}`, {
      html: html.replace('<span class="tag">Two</span>', `<doop-use component="Tag" ${prop}="Two"></doop-use>`),
    })
    expect(replaced.status).toBe(200)
    const frame = (await (await owner.get(`/api/canvases/${canvasId}`)).json()) as {
      components: { id: string }[]
      frames: { id: string; html: string }[]
    }
    expect(frame.components.map((def) => def.id)).toEqual([componentId])
    expect(frame.frames.find((f) => f.id === frameId)!.html).toContain(`data-doop-instance="${componentId}"`)
  })

  it('reports errors as messages, not crashes', async () => {
    const taken = await owner.post(`/api/canvases/${canvasId}/components`, { name: 'tag', frameId, element: 'nosuch' })
    expect(taken.status).toBe(400)
    expect(((await taken.json()) as { error: string }).error).toContain('already has a component')
    const missing = await owner.patch(`/api/canvases/${canvasId}/components/nope`, { name: 'X' })
    expect(missing.status).toBe(400)
  })

  it('refuses a malformed body instead of crashing, and drops fields the route does not take', async () => {
    const wrongType = await owner.patch(`/api/canvases/${canvasId}/components/${componentId}`, { description: 5 })
    expect(wrongType.status).toBe(400)
    expect(((await wrongType.json()) as { error: string }).error).toContain('description')
    const before = (await (await owner.get(`/api/canvases/${canvasId}/components`)).json()) as { rev: number }[]
    /* head is a library pull's field: sent here it is ignored, not applied */
    const head = await owner.patch(`/api/canvases/${canvasId}/components/${componentId}`, { head: '<script>' })
    expect(head.status).toBe(200)
    const after = (await (await owner.get(`/api/canvases/${canvasId}/components`)).json()) as { rev: number }[]
    expect(after[0]!.rev).toBe(before[0]!.rev)
  })

  it('refuses an instance a prop that is no text, and a change that names no instance', async () => {
    const instances = `/api/frames/${frameId}/instances`
    const placed = await owner.post(instances, { component: 'Tag', props: { label: 5 } })
    expect([placed.status, await placed.json()]).toEqual([
      400,
      { error: 'props.label: Expected string, received number' },
    ])
    for (const change of [null, {}]) {
      const changed = await owner.patch(instances, { changes: [change] })
      expect([changed.status, await changed.json()]).toEqual([400, { error: 'every change needs an instanceId' }])
    }
  })

  it('renders a preview sheet', async () => {
    const res = await owner.get(`/api/canvases/${canvasId}/components/${componentId}/preview`)
    const sheet = (await res.json()) as { html: string; variants: number }
    expect(sheet.variants).toBe(1)
    expect(sheet.html).toContain('One')
  })

  it('keeps people without access out', async () => {
    expect((await stranger.get(`/api/canvases/${canvasId}/components`)).status).toBe(403)
    expect(
      (await stranger.post(`/api/canvases/${canvasId}/components`, { name: 'Mine', frameId, element: 'tagone' }))
        .status,
    ).toBe(403)
    expect((await stranger.patch(`/api/frames/${frameId}/instances`, { changes: [] })).status).toBe(403)
    const source = await stranger.post('/api/canvases', { name: 'Theirs' })
    const theirs = ((await source.json()) as { id: string }).id
    const imported = await stranger.post(`/api/canvases/${theirs}/components/import`, {
      sourceCanvasId: canvasId,
      component: 'Tag',
    })
    expect(imported.status).toBe(403)
  })

  it('survives a restart, instances still following their main', async () => {
    await server.stop({ keepData: true })
    const dir = server.dataDir
    server = await startServer({}, dir)
    const again = new Client(server)
    again.cookies = owner.cookies
    const list = (await (await again.get(`/api/canvases/${canvasId}/components`)).json()) as {
      id: string
      rev: number
      instances: number
    }[]
    expect(list[0]).toMatchObject({ id: componentId, rev: 1, instances: 1 })
    const res = await again.patch(`/api/canvases/${canvasId}/components/${componentId}`, {
      find: 'class="tag"',
      replace: 'class="tag after-restart"',
    })
    expect(res.status).toBe(200)
    const canvas = (await (await again.get(`/api/canvases/${canvasId}`)).json()) as {
      frames: { id: string; html: string }[]
    }
    const html = canvas.frames.find((f) => f.id === frameId)!.html
    expect(html.match(/after-restart/g)!.length).toBeGreaterThanOrEqual(2)
    expect(html).toContain('Two')
  }, 60_000)
})
