import type { RouteAnswer } from '../shared/api'
import type { ClientCanvas } from '../shared/types'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness.ts'

let server: Server
let author: Client
let visitor: Client

beforeAll(async () => {
  server = await startServer()
  author = new Client(server)
  await author.signUp('author@test.dev', 'Ada Author')
  visitor = new Client(server)
  await visitor.signUp('visitor@test.dev', 'Vic Visitor')
}, 60_000)

afterAll(() => server?.stop())

async function canvasWithFrame(client: Client, name: string) {
  const canvas = await (await client.post('/api/canvases', { name })).json()
  const frame = await (await client.post(`/api/canvases/${canvas.id}/frames`, { name: 'Hero' })).json()
  await client.patch(`/api/frames/${frame.id}`, { html: '<h1>hello</h1>' })
  return { canvas, frame }
}

it('lists a published canvas for others to copy without opening the source', async () => {
  const { canvas, frame } = await canvasWithFrame(author, 'Launch page')

  /* the gallery is opt-in: nothing shows before the owner publishes */
  expect(await (await visitor.get('/api/community')).json()).toEqual([])

  const published = await author.req(`/api/canvases/${canvas.id}/publish`, {
    method: 'PUT',
    body: JSON.stringify({ description: 'A bold hero.', category: 'website' }),
  })
  expect(published.status).toBe(200)
  expect(await published.json()).toMatchObject({ description: 'A bold hero.', category: 'website' })

  const listing = await (await visitor.get('/api/community')).json()
  expect(listing).toMatchObject([
    {
      id: canvas.id,
      name: 'Launch page',
      description: 'A bold hero.',
      category: 'website',
      authorName: 'Ada Author',
      copyCount: 0,
      frames: [{ id: frame.id, name: 'Hero' }],
    },
  ])
  /* previews only — the HTML stays on the owner's canvas */
  expect(JSON.stringify(listing)).not.toContain('hello')

  /* publishing does not open the canvas itself */
  expect((await visitor.get(`/api/canvases/${canvas.id}`)).status).toBe(403)
  expect((await visitor.post(`/api/canvases/${canvas.id}/duplicate`)).status).toBe(403)

  const copied = await visitor.post(`/api/community/${canvas.id}/copy`)
  const copy = await copied.json()
  expect(copied.status, JSON.stringify(copy)).toBe(200)
  expect(copy.id).not.toBe(canvas.id)
  expect(copy.name).toBe('Launch page')
  expect(copy.frames).toHaveLength(1)
  expect(copy.frames[0].html).toBe('<h1>hello</h1>')
  expect(copy.publishedAt).toBeUndefined()

  /* the copy is the visitor's own private canvas now */
  expect((await visitor.get(`/api/canvases/${copy.id}`)).status).toBe(200)
  expect((await author.get(`/api/canvases/${copy.id}`)).status).toBe(403)

  /* and the source counted it */
  const [after] = await (await visitor.get('/api/community')).json()
  expect(after.copyCount).toBe(1)

  /* only the owner may list or delist */
  const stranger = await visitor.req(`/api/canvases/${canvas.id}/publish`, {
    method: 'PUT',
    body: JSON.stringify({ category: 'app' }),
  })
  expect(stranger.status).toBe(403)

  expect((await author.delete(`/api/canvases/${canvas.id}/publish`)).status).toBe(200)
  expect(await (await visitor.get('/api/community')).json()).toEqual([])
  expect((await visitor.post(`/api/community/${canvas.id}/copy`)).status).toBe(404)
}, 60_000)

it('shares gallery markup without import identities, including live previews and earlier versions', async () => {
  const { canvas, frame } = await canvasWithFrame(author, 'Imported design')
  const root = `/api/canvases/${canvas.id}`
  const created = await author.post(`${root}/components`, {
    name: 'Badge',
    html: '<div class="badge" data-figma-component="import-key"><link rel="stylesheet" href="/badge.css" data-figma-component="head-key"><span data-figma-component="nested-key">Save</span></div>',
    autoProps: false,
  })
  expect(created.status).toBe(200)
  const { component }: RouteAnswer<'POST /api/canvases/:id/components'> = await created.json()
  expect(component.template).toContain('import-key')
  expect(component.head.join('')).toContain('head-key')
  const edit = await author.patch(`${root}/components/${component.id}`, {
    find: 'class="badge"',
    replace: 'class="badge fresh"',
  })
  expect(edit.status).toBe(200)
  const page = await author.patch(`/api/frames/${frame.id}`, { html: '<doop-use component="Badge"></doop-use>' })
  expect(page.status).toBe(200)
  const published = await author.req(`${root}/publish`, { method: 'PUT', body: JSON.stringify({ category: 'app' }) })
  expect(published.status).toBe(200)
  try {
    const gallery = `/api/community/${canvas.id}`
    const preview = await visitor.get(`${gallery}/components/${component.id}/preview`)
    expect(preview.status).toBe(200)
    const sheet = await preview.json()
    expect(sheet.html).toContain('Save')
    expect(sheet.html).not.toContain('data-figma-component')

    const copy: ClientCanvas = await (await visitor.post(`${gallery}/copy`)).json()
    expect(copy.components![0]!.template).toContain('badge fresh')
    expect(copy.frames.some((item) => item.html.includes('Save'))).toBe(true)
    expect(JSON.stringify(copy)).not.toContain('data-figma-component')
    const copied = `/api/canvases/${copy.id}`
    expect(JSON.stringify(await (await visitor.get(copied)).json())).not.toContain('import-key')
    const versions: RouteAnswer<'GET /api/canvases/:id/components/:componentId/revisions'> = await (
      await visitor.get(`${copied}/components/${component.id}/revisions`)
    ).json()
    expect(versions.revisions).toHaveLength(1)
    expect(versions.revisions[0]!.template).toContain('Save')
    expect(versions.revisions[0]!.template).not.toContain('data-figma-component')
    expect(versions.revisions[0]!.head.join('')).toContain('/badge.css')
    expect(versions.revisions[0]!.head.join('')).not.toContain('head-key')

    const owned: ClientCanvas = await (await author.post(`${root}/duplicate`)).json()
    expect(owned.components![0]!.template).toContain('import-key')
    expect(owned.components![0]!.template).toContain('nested-key')
    expect(owned.components![0]!.head.join('')).toContain('head-key')
    expect(owned.frames.some((item) => item.html.includes('import-key'))).toBe(true)
  } finally {
    await author.delete(`${root}/publish`)
  }
}, 60_000)

it('lists every real frame of a large design, oldest first', async () => {
  const canvas = await (await author.post('/api/canvases', { name: 'Big system' })).json()
  const names = Array.from({ length: 15 }, (_, i) => `Screen ${i + 1}`)
  for (const name of names) await author.post(`/api/canvases/${canvas.id}/frames`, { name })
  await author.req(`/api/canvases/${canvas.id}/publish`, {
    method: 'PUT',
    body: JSON.stringify({ category: 'app' }),
  })

  const listing: { id: string; frames: { name: string }[] }[] = await (await visitor.get('/api/community')).json()
  const item = listing.find((i) => i.id === canvas.id)!
  expect(item.frames.map((f) => f.name)).toEqual(names)

  await author.delete(`/api/canvases/${canvas.id}/publish`)
}, 60_000)

it('refuses listings without real content or a valid shelf', async () => {
  const blank = await (await author.post('/api/canvases', { name: 'Blank' })).json()
  const noFrames = await author.req(`/api/canvases/${blank.id}/publish`, {
    method: 'PUT',
    body: JSON.stringify({ category: 'website' }),
  })
  expect(noFrames.status).toBe(400)

  const { canvas } = await canvasWithFrame(author, 'Odd shelf')
  const badShelf = await author.req(`/api/canvases/${canvas.id}/publish`, {
    method: 'PUT',
    body: JSON.stringify({ category: 'memes' }),
  })
  expect(badShelf.status).toBe(400)
}, 60_000)

it('copies a selection once, reuses edited children and never opens an upstream canvas', async () => {
  const { canvas: privateKit } = await canvasWithFrame(author, 'Private kit')
  const { canvas: source } = await canvasWithFrame(author, 'Public examples')
  const { canvas: target } = await canvasWithFrame(visitor, 'My design')
  const create = async (client: Client, id: string, name: string, html: string) => {
    const response = await client.post(`/api/canvases/${id}/components`, { name, html, autoProps: false })
    expect(response.status).toBe(200)
    return (await response.json()).component.id as string
  }
  const button = await create(
    author,
    privateKit.id,
    'Button',
    '<button data-figma-component="figma-key"><link rel="stylesheet" href="/button.css" data-figma-component="head-key">Save</button>',
  )
  const hidden = await create(author, privateKit.id, 'Secret', '<div>Private</div>')
  const imported = await author.post(`/api/canvases/${source.id}/components/import`, {
    sourceCanvasId: privateKit.id,
    component: button,
  })
  expect(imported.status).toBe(200)
  const parent = (name: string) =>
    create(author, source.id, name, `<div>${name}<doop-use component="${button}"></doop-use></div>`)
  const card = await parent('Card')
  const form = await parent('Form')
  const footer = await parent('Footer')
  const original = await create(visitor, target.id, 'Button', '<button>Unrelated</button>')
  const path = `/api/canvases/${target.id}/community-components/${source.id}`
  const preview = `/api/community/${source.id}/components/${button}/preview`
  expect((await visitor.get(path)).status).toBe(404)
  await author.req(`/api/canvases/${source.id}/publish`, { method: 'PUT', body: JSON.stringify({ category: 'app' }) })
  try {
    expect((await author.get(path)).status).toBe(403)
    expect((await visitor.get(`/api/canvases/${source.id}/components/${button}/preview`)).status).toBe(403)
    expect((await visitor.get(preview)).status).toBe(200)
    const picker = await (await visitor.get(path)).json()
    expect(picker.components).toHaveLength(4)
    expect(JSON.stringify(picker)).not.toContain(privateKit.id)
    expect(JSON.stringify(picker)).not.toContain('figma-key')
    expect(picker.components).toContainEqual(expect.objectContaining({ id: card, dependencies: [button] }))
    const copy = (selected: string[], version = picker.version) => visitor.post(path, { selected, version })
    expect((await copy([card, hidden])).status).toBe(400)
    expect(await (await copy([card, form, button])).json()).toEqual({ count: 3 })
    expect((await copy([footer])).status).toBe(400)
    const read = async () =>
      (await (await visitor.get(`/api/canvases/${target.id}`)).json()).components as {
        id: string
        name: string
        template: string
      }[]
    const local = await read()
    expect(local).toHaveLength(4)
    const here = local.find((def) => def.name === 'Button (Community)')!
    expect(here.id).not.toBe(button)
    expect(here).not.toHaveProperty('source')
    expect(here).not.toHaveProperty('communityOrigin')
    expect(here.template).not.toContain('figma-key')
    expect(JSON.stringify(here)).not.toContain('head-key')
    for (const name of ['Card', 'Form']) expect(local.find((def) => def.name === name)?.template).toContain(here.id)
    const edit = await visitor.patch(`/api/canvases/${target.id}/components/${here.id}`, {
      name: 'Buy now',
      html: '<button>Edited</button>',
    })
    expect(edit.status).toBe(200)
    const next = await (await visitor.get(path)).json()
    expect(next.components).toContainEqual(expect.objectContaining({ id: button, localName: 'Buy now' }))
    expect(await (await copy([footer], next.version)).json()).toEqual({ count: 1 })
    const after = await read()
    expect(after).toHaveLength(5)
    expect(after.find((def) => def.name === 'Footer')?.template).toContain(here.id)
    expect(after.find((def) => def.id === here.id)?.template).toContain('Edited')
    expect(after.find((def) => def.id === original)?.template).toContain('Unrelated')

    const old = `/api/canvases/${target.id}/components/${here.id}`
    expect((await visitor.delete(old)).status).toBe(200)
    const deleted = await (await visitor.get(path)).json()
    expect(await (await copy([button], deleted.version)).json()).toEqual({ count: 1 })
    expect((await visitor.post(`${old}/undelete`)).status).toBe(200)
    const restored = await (await visitor.get(path)).json()
    expect(restored.components).toContainEqual(expect.objectContaining({ id: button, localName: 'Button (Community)' }))
  } finally {
    await author.delete(`/api/canvases/${source.id}/publish`)
  }
  expect((await visitor.get(preview)).status).toBe(404)
  expect((await visitor.post(path, { selected: [card] })).status).toBe(404)
}, 60000)

it('keeps a listing across a restart', async () => {
  const { canvas } = await canvasWithFrame(author, 'Durable')
  await author.req(`/api/canvases/${canvas.id}/publish`, {
    method: 'PUT',
    body: JSON.stringify({ description: 'Survives reboots.', category: 'dashboard' }),
  })
  await visitor.post(`/api/community/${canvas.id}/copy`)
  const { canvas: target } = await canvasWithFrame(visitor, 'Durable copy')
  const made = await author.post(`/api/canvases/${canvas.id}/components`, { name: 'Icon', html: '<i>★</i>' })
  const icon = (await made.json()).component.id
  const path = `/api/canvases/${target.id}/community-components/${canvas.id}`
  const { version } = await (await visitor.get(path)).json()
  expect((await visitor.post(path, { version, selected: [icon] })).status).toBe(200)

  const dataDir = server.dataDir
  await server.stop({ keepData: true })
  server = await startServer({}, dataDir)

  const back = new Client(server)
  await back.post('/api/auth/sign-in/email', { email: 'visitor@test.dev', password: 'password12345' })
  expect((await (await back.get(path)).json()).components).toMatchObject([{ id: icon, localName: 'Icon' }])
  const listing = await (await back.get('/api/community')).json()
  expect(listing).toMatchObject([
    { id: canvas.id, description: 'Survives reboots.', category: 'dashboard', copyCount: 1 },
  ])
}, 60_000)
