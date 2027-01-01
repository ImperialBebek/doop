import { afterAll, beforeAll, expect, it } from 'vitest'
import WebSocket from 'ws'
import { socketText } from '../server/lib/socketText.ts'
import type { RouteAnswer } from '../shared/api'
import type { SectionFrameMove } from '../shared/sectionMoves.ts'
import type { CanvasPageInfo, ServerMessage } from '../shared/types.ts'
import { Client, sharedServer, type Server } from './harness.ts'
import { until } from './support/until.ts'

let server: Server
let owner: Client
let viewer: Client
beforeAll(async () => {
  server = await sharedServer()
  owner = await new Client(server).signUp('sections-owner@test.dev', 'Owner')
  viewer = await new Client(server).signUp('sections-viewer@test.dev', 'Viewer')
}, 60_000)
afterAll(() => server?.stop())

const SIGN_IN = {
  id: 'a',
  name: 'Sign in',
  x: -10,
  y: 20,
  width: 500,
  height: 800,
  color: '#eef1ff',
  fillOpacity: 35,
  stroke: '#5688cc',
  strokeWidth: 2,
  borderRadius: 16,
  padding: 32,
}
const CHECKOUT = { ...SIGN_IN, id: 'b', name: 'Checkout', x: 600 }

async function setup() {
  const canvas = await (await owner.post('/api/canvases', { name: 'Sections' })).json()
  const first: CanvasPageInfo = canvas.pages[0]
  const base = `/api/canvases/${canvas.id}`
  const page = `${base}/pages/${first.id}`
  const edit = (changes: unknown[], client = owner) => client.put(`${page}/sections`, { changes })
  const save = (expectedPages: CanvasPageInfo[], pages: CanvasPageInfo[]) =>
    owner.put(`${base}/pages`, { expectedPages, pages })
  return { canvas, base, first, page, edit, save }
}

it('broadcasts page sections and rejects a stale group change without overwriting other sections', async () => {
  const { canvas, first, edit } = await setup()
  const socket = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
  const seen: ServerMessage[] = []
  socket.on('message', (raw) => seen.push(JSON.parse(socketText(raw)) as ServerMessage))
  socket.on('open', () =>
    socket.send(JSON.stringify({ type: 'join', canvasId: canvas.id, clientId: 'observer', name: 'A', kind: 'user' })),
  )
  try {
    await until(() => seen.some((m) => m.type === 'init'))
    expect(await (await edit([{ before: null, after: SIGN_IN }])).json()).toEqual([SIGN_IN])
    await expect
      .poll(() => seen.find((m) => m.type === 'canvas:pages')?.pages)
      .toEqual([{ ...first, sections: [SIGN_IN], sectionHandoffRevisions: { a: expect.any(Number) } }])
    expect(await (await edit([{ before: null, after: CHECKOUT }])).json()).toEqual([SIGN_IN, CHECKOUT])
    const moved = { ...SIGN_IN, colorToken: '--brand', colorTokenOpacity: 50, strokeToken: '--outline' }
    expect(await (await edit([{ before: SIGN_IN, after: moved }])).json()).toEqual([moved, CHECKOUT])
    const stale = await edit([
      { before: CHECKOUT, after: null },
      { before: SIGN_IN, after: null },
    ])
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ sections: [moved, CHECKOUT] })
    expect(await (await edit([{ before: moved, after: null }])).json()).toEqual([CHECKOUT])
  } finally {
    socket.close()
  }
})

it('keeps sections through copying, renaming and restoring pages, including a reload from storage', async () => {
  const { canvas, base, first, page, save, edit } = await setup()
  expect((await edit([{ before: null, after: SIGN_IN }])).status).toBe(200)
  const copy: RouteAnswer<'POST /api/canvases/:id/pages/:pageId/duplicate'> = await (
    await owner.post(`${page}/duplicate`)
  ).json()
  expect(copy.page.sections).toEqual([SIGN_IN])
  const renamed = {
    ...first,
    name: 'Main',
    sections: [SIGN_IN],
    sectionHandoffRevisions: copy.pages[0]!.sectionHandoffRevisions,
  }
  const stale = copy.pages.map(({ id, name }: CanvasPageInfo) => ({ id, name }))
  expect((await save(stale, [renamed])).status).toBe(409)
  const removed = await save(copy.pages, [{ ...renamed, sections: [CHECKOUT] }])
  expect(await removed.json()).toEqual([renamed])
  const restored = await save([renamed], [renamed, copy.page])
  const saved: CanvasPageInfo[] = await restored.json()
  expect(saved).toEqual([renamed, { ...copy.page, sectionHandoffRevisions: { a: expect.any(Number) } }])
  expect((await edit([{ before: SIGN_IN, after: null }])).status).toBe(200)
  const main = { ...first, name: 'Main' }
  await server.settleWrites()
  await until(() => server.dropIdle(canvas.id))
  expect((await (await owner.get(base)).json()).pages).toEqual([main, saved[1]])
  expect((await (await owner.post(`${base}/duplicate`)).json()).pages).toEqual([main, copy.page])
})

it('allows only editors and validates both normal writes and restored pages', async () => {
  const { base, first, edit, save } = await setup()
  await owner.patch(base, { linkAccess: 'comment' })
  const add = { before: null, after: SIGN_IN }
  expect((await edit([add], viewer)).status).toBe(403)
  expect((await owner.put(`${base}/pages/missing/sections`, { changes: [add] })).status).toBe(404)
  for (const changes of [[], [add, add], [{ before: null, after: null }], [{ before: SIGN_IN, after: CHECKOUT }]]) {
    expect((await edit(changes)).status).toBe(400)
  }
  for (const bad of [
    { width: 0 },
    { y: '1' },
    { name: '  ' },
    { name: '\u0000' },
    { color: 'red' },
    { colorToken: 'brand' },
    { colorTokenOpacity: 101 },
    { strokeToken: 'var(--brand)' },
    { fillOpacity: 101 },
    { stroke: 'currentColor' },
    { strokeWidth: -1 },
    { borderRadius: -1 },
    { padding: -10 },
  ]) {
    const after = { ...SIGN_IN, ...bad }
    expect((await edit([{ before: null, after }])).status).toBe(400)
  }
  const badPage = { id: 'other', name: 'Other', sections: [SIGN_IN, SIGN_IN] }
  expect((await save([first], [first, badPage])).status).toBe(400)
})

it('moves a section and its frames together or leaves every position alone', async () => {
  const { canvas, base, first, page, save, edit } = await setup()
  const other = { id: 'other', name: 'Other' }
  expect((await save([first], [first, other])).status).toBe(200)
  expect((await edit([{ before: null, after: SIGN_IN }])).status).toBe(200)
  async function moveFor(x: number, options: { locked?: boolean; pageId?: string } = {}): Promise<SectionFrameMove> {
    const before = { x, y: 100 }
    const frame = await (await owner.post(`${base}/frames`, { ...before, width: 80, height: 80, ...options })).json()
    return { id: frame.id, before, after: { x: x + 60, y: 75 } }
  }
  const one = await moveFor(10)
  const two = await moveFor(110)
  const locked = await moveFor(210, { locked: true })
  const elsewhere = await moveFor(310, { pageId: other.id })
  const moved = { ...SIGN_IN, x: SIGN_IN.x + 60, y: SIGN_IN.y - 25 }
  const drag = (second: SectionFrameMove) =>
    owner.put(`${page}/sections`, { changes: [{ before: SIGN_IN, after: moved }], frames: [one, second] })

  expect((await drag(one)).status).toBe(400)
  for (const refused of [{ ...two, before: { x: 111, y: 100 } }, locked, elsewhere]) {
    expect((await drag(refused)).status).toBe(409)
    const current = await (await owner.get(base)).json()
    expect(current.pages[0].sections).toEqual([SIGN_IN])
    for (const frame of [one, two, locked, elsewhere])
      expect(current.frames).toContainEqual(expect.objectContaining({ id: frame.id, ...frame.before }))
  }

  await server.settleWrites()
  await server.sql(
    `alter table frames add constraint refuse_section_move check (id <> '${one.id}' or x <> ${one.after.x}) not valid`,
  )
  try {
    expect((await drag(two)).status).toBe(422)
    const current = await (await owner.get(base)).json()
    expect(current.pages[0].sections).toEqual([SIGN_IN])
    for (const frame of [one, two])
      expect(current.frames).toContainEqual(expect.objectContaining({ id: frame.id, ...frame.before }))
    await server.settleWrites()
    expect(
      await server.sql(`
      select f.x, (c.pages->0->'sections'->0->>'x')::int as section_x from frames f join canvases c on c.id = f.canvas_id
      where f.id = '${two.id}'`),
    ).toEqual([{ x: two.before.x, section_x: SIGN_IN.x }])
  } finally {
    await server.sql('alter table frames drop constraint refuse_section_move')
  }
  expect((await owner.patch(`/api/frames/${one.id}`, { html: '<p>Edited before moving</p>' })).status).toBe(200)
  expect(await (await drag(two)).json()).toEqual([moved])
  const placed = await until(async () => {
    const rows = await server.sql(`
      select f.x, f.y from frames f join canvases c on c.id = f.canvas_id
      where c.id = '${canvas.id}' and f.id in ('${one.id}', '${two.id}')
        and c.pages->0->'sections'->0->>'x' = '${moved.x}'
      order by f.x`)
    return rows.length && rows
  })
  expect(placed).toEqual([one.after, two.after])
  await server.settleWrites()
  await until(() => server.dropIdle(canvas.id))
  const saved = await (await owner.get(base)).json()
  expect(saved.pages[0].sections).toEqual([moved])
  expect(saved.frames).toContainEqual(
    expect.objectContaining({ id: one.id, html: expect.stringContaining('Edited before moving') }),
  )
  for (const frame of [one, two])
    expect(saved.frames).toContainEqual(expect.objectContaining({ id: frame.id, ...frame.after }))
})
