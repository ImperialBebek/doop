import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { prototypeReport } from '../server/agents/prototypeTools.ts'
import type { RouteAnswer } from '../shared/api'
import type { CanvasPageInfo, CanvasSection, Frame } from '../shared/types.ts'
import { Client, sharedServer, startServer, type Server } from './harness.ts'
import { until } from './support/until.ts'

const actors = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
let server: Server
let owner: Client
let editor: McpClient
let reader: McpClient

async function connect(user: Client) {
  const { secret } = await (await user.post('/api/agent-keys', { name: 'Design' })).json()
  const client = new McpClient({ name: 'sections', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', server.base), {
      requestInit: { headers: { Authorization: `Bearer ${secret}` } },
    }),
  )
  return client
}

beforeAll(async () => {
  server = actors ? await startServer({ CANVAS_ACTORS_SIGNUP_CAP: '1' }) : await sharedServer()
  owner = await new Client(server).signUp('mcp-sections-owner@test.dev', 'Owner')
  editor = await connect(owner)
  reader = await connect(await new Client(server).signUp('mcp-sections-viewer@test.dev', 'Viewer'))
}, 60_000)

afterAll(async () => {
  await editor?.close()
  await reader?.close()
  await server?.stop()
})

type Section = CanvasSection & { parent_section_id: string | null; frame_ids: string[] }
type Replies = {
  list_sections: { sections: Section[] }
  create_section: { section: Section }
  update_section: { section: Section }
  get_section_handoff: {
    expectedVersion: string
    streaming: boolean
    status: string | null
    lastHandoff: { approvedVia?: string; note?: string } | null
  }
  set_section_handoff: { handoff: unknown }
  create_frame: { frame: { id: string } }
  get_prototype: Awaited<ReturnType<typeof prototypeReport>>
}

async function setup() {
  const { id, pages, frameStore } = await (await owner.post('/api/canvases', { name: 'Sections' })).json()
  if (actors) expect(frameStore).toBe('actor')
  const base = `/api/canvases/${id}`
  const call = async <Name extends string>(name: Name, args: object = {}, client = editor) => {
    const result = await client.callTool({ name, arguments: { canvas_id: id, agent_name: 'Designer', ...args } })
    const [{ text }] = result.content as [{ text: string }]
    if (result.isError) throw new Error(text)
    return JSON.parse(text) as Name extends keyof Replies ? Replies[Name] : unknown
  }
  const frame = async (x: number) => {
    const screen: Frame = await (
      await owner.post(`${base}/frames`, {
        x,
        y: 160,
        width: 160,
        height: 240,
        html: '<p>Keep this screen</p>',
      })
    ).json()
    return screen
  }
  return { id, base, pageId: pages[0].id, call, frame }
}

it.each([
  { value: '#11223340', opacity: 25 },
  { value: '#112233', opacity: undefined },
  { value: 'color-mix(in srgb, red 50%, transparent)', opacity: 50 },
  { value: null, opacity: 50 },
])('preserves section opacity when replacing a fill bound to $value', async ({ value, opacity }) => {
  const { base, pageId, call } = await setup()
  const after = {
    id: 'flow',
    name: 'Flow',
    x: 0,
    y: 0,
    width: 600,
    height: 400,
    color: '#112233',
    colorToken: '--brand',
    colorTokenOpacity: 50,
  }
  if (value !== null) {
    const tokens = [
      { name: '--accent', type: 'color', value },
      { name: '--brand', type: 'color', value: 'var(--accent)' },
    ]
    expect((await owner.post(base + '/tokens', { tokens })).status).toBe(200)
  }
  const added = await owner.put(base + '/pages/' + pageId + '/sections', { changes: [{ before: null, after }] })
  expect(added.status).toBe(200)
  const { section } = await call('update_section', { section_id: after.id, color: '#abcdef' })
  expect(section.color).toBe('#abcdef')
  expect(section.fillOpacity).toBe(opacity)
  expect(section.colorToken).toBeUndefined()
  expect(section.colorTokenOpacity).toBeUndefined()
})

it('wraps a flow, moves nested screens from cold storage, aligns and fits them, then removes just the section', async () => {
  const { id, base, pageId, call, frame } = await setup()
  const first = await frame(100)
  const second = await frame(360)
  const frame_ids = [first.id, second.id]
  const style = { color: '#c0ffee', fillOpacity: 40, stroke: '#333333', strokeWidth: 2, borderRadius: 16, padding: 20 }
  const { section } = await call('create_section', { name: 'Sign in', frame_ids, ...style })
  expect(section).toMatchObject({ pageId, frame_ids, x: 80, y: 140, width: 460, height: 280, ...style })
  const { section: child } = await call('create_section', { name: 'Start', x: 90, y: 150, width: 180, height: 260 })
  expect(child.parent_section_id).toBe(section.id)
  const update = (args: object) => call('update_section', { section_id: section.id, ...args })
  await server.settleWrites()
  await until(() => server.dropIdle(id))
  expect((await update({ x: 700, y: 300 })).section).toMatchObject({
    frame_ids,
    parent_section_id: null,
    child_section_ids: [child.id],
    section_ids: [child.id],
    borderRadius: 16,
  })
  if (actors) {
    await server.settleWrites()
    await until(() => server.dropIdle(id))
    await server.sql(`update canvases set pages = pages #- '{0,sections}' #- '{0,sectionRevision}' where id = '${id}'`)
    const recovered = (await call('list_sections', { pageId })).sections
    expect(recovered).toMatchObject([{ id: section.id, x: 700, y: 300, frame_ids }, { id: child.id }])
  }
  await update({ borderRadius: 0 })
  await update({ align: 'left' })
  const { section: fitted } = await update({ fit_to_content: true, padding: 40, stroke: null, name: 'Access' })
  expect(fitted).toMatchObject({
    x: 660,
    y: 270,
    width: 510,
    height: 340,
    name: 'Access',
    padding: 40,
    borderRadius: 0,
  })
  expect(fitted).not.toHaveProperty('stroke')
  await call('delete_section', { section_id: section.id })
  expect((await call('list_sections', { pageId })).sections).toMatchObject([
    { id: child.id, parent_section_id: null, child_section_ids: [], frame_ids: [first.id] },
  ])
  await server.settleWrites()
  await until(() => server.dropIdle(id))
  const saved = await (await owner.get(base)).json()
  expect(saved.pages[0].sections).toMatchObject([{ id: child.id, x: 700, y: 310 }])
  expect(saved.frames).toMatchObject([
    { id: first.id, x: 710, y: 320, updatedBy: 'Designer', html: expect.stringContaining('Keep this screen') },
    { id: second.id, x: 970, y: 320, updatedBy: 'Designer' },
  ])
})

it('grows the parent while fitting and restyling a nested section in one agent edit', async () => {
  const { call, frame, pageId } = await setup()
  const screen = await frame(100)
  const { section: parent } = await call('create_section', { name: 'Access', frame_ids: [screen.id], padding: 20 })
  const { section: child } = await call('create_section', { name: 'Start', frame_ids: [screen.id], padding: 20 })
  expect(child.parent_section_id).toBe(parent.id)
  const style = { name: 'Sign in', padding: 40, stroke: '#123456' }
  const { section } = await call('update_section', { section_id: child.id, fit_to_content: true, ...style })
  expect(section).toMatchObject({
    ...style,
    parent_section_id: parent.id,
    frame_ids: [screen.id],
    x: 60,
    y: 120,
    width: 240,
    height: 320,
  })
  expect((await call('list_sections', { pageId })).sections).toMatchObject([
    { id: parent.id, x: 40, y: 100, width: 280, height: 360, child_section_ids: [child.id] },
    section,
  ])
})

it('moves a duplicated flow independently of its original canvas after reload', async () => {
  const { base, call, frame } = await setup()
  const screen = await frame(100)
  const { section } = await call('create_section', { name: 'Flow', frame_ids: [screen.id] })
  for (const x of [120, 220, 320]) await call('update_section', { section_id: section.id, x })
  await server.settleWrites()
  const copy = await (await owner.post(base + '/duplicate', {})).json()
  if (actors) expect(copy.frameStore).toBe('actor')
  await call('update_section', { canvas_id: copy.id, section_id: section.id, x: 520 })
  await server.settleWrites()
  await until(() => server.dropIdle(copy.id))
  const saved = await (await owner.get('/api/canvases/' + copy.id)).json()
  expect(saved.pages[0].sections).toMatchObject([{ id: section.id, x: 520 }])
  expect(saved.frames).toMatchObject([{ x: 600 }])
  expect((await call('list_sections')).sections).toMatchObject([{ id: section.id, x: 320 }])
})

it('keeps copied sections isolated by page and enforces view-only access', async () => {
  const { base, pageId, call, frame } = await setup()
  const original = await frame(100)
  const { section } = await call('create_section', { name: 'Flow', frame_ids: [original.id] })
  const { page } = await (await owner.post(`${base}/pages/${pageId}/duplicate`)).json()
  const edit = { section_id: section.id, name: 'Changed' }
  await expect(call('update_section', edit)).rejects.toThrow('pageId')
  await call('update_section', { ...edit, pageId: page.id })
  await owner.patch(base, { linkAccess: 'view' })
  const { sections } = await call('list_sections', {}, reader)
  expect(sections).toMatchObject([
    { pageId, name: 'Flow' },
    { pageId: page.id, name: 'Changed' },
  ])
  const frame_ids = [original.id, sections[1]!.frame_ids[0]!]
  await expect(call('create_section', { name: 'Both', frame_ids })).rejects.toThrow('same page')
  await expect(call('create_section', { name: 'Extra', frame_ids: [original.id] }, reader)).rejects.toThrow(
    'can only view',
  )
  await expect(call('update_section', { ...edit, pageId }, reader)).rejects.toThrow('can only view')
  await expect(call('delete_section', { section_id: section.id, pageId }, reader)).rejects.toThrow('can only view')
})

it('keeps direct and inherited section links on their own page after a cold read and a template edit', async () => {
  const { id, base, pageId, call, frame } = await setup()
  const screen = await frame(100)
  const { section: outer } = await call('create_section', { name: 'Access', frame_ids: [screen.id] })
  const { section: child } = await call('create_section', { name: 'Sign in', frame_ids: [screen.id], padding: 10 })
  const { pages } = await call('get_prototype')
  const target = pages[0]!.sections[1]!
  expect(target).toMatchObject({
    parentSectionId: outer.id,
    action: 'section:' + pageId + '/' + child.id,
    startFrameId: screen.id,
    prototype_url: pages[0]!.prototype_url + '&section=' + child.id,
  })
  const jump = (action: string) => `<button data-doop-on="key:Enter" data-doop-action="${action}">Sign in</button>`
  await call('create_component', { name: 'Jump', html: jump(target.action) })
  await call('create_component', { name: 'Nav', html: '<nav><doop-use component="Jump"></doop-use></nav>' })
  const { frame: home } = await call('create_frame', {
    name: 'Home',
    x: 600,
    y: 160,
    html: '<button>Return</button><doop-use component="Nav"></doop-use>',
  })
  await call('edit_frame_html', {
    frame_id: home.id,
    old_str: '<button>',
    new_str: '<button data-doop-on="click" data-doop-action="' + target.action + '">',
  })
  const { page, frames }: RouteAnswer<'POST /api/canvases/:id/pages/:pageId/duplicate'> = await (
    await owner.post(base + '/pages/' + pageId + '/duplicate')
  ).json()
  const copied = frames.find((f) => f.name === 'Home')!
  await call('update_section', { pageId: page.id, section_id: child.id, name: 'Sign in again' })
  await server.settleWrites()
  await until(() => server.dropIdle(id))
  const copy = await call('get_prototype')
  expect(copy.pages[1]!.sections[1]!.startFrameId).not.toBe(screen.id)
  const copiedTarget = {
    frameId: copied.id,
    action: 'section:' + page.id + '/' + child.id,
    targetName: 'Sign in again',
  }
  for (const on of ['click', 'key:Enter']) {
    expect(copy.interactions).toContainEqual(
      expect.objectContaining({ frameId: home.id, on, action: target.action, targetName: 'Sign in' }),
    )
    expect(copy.interactions).toContainEqual(expect.objectContaining({ ...copiedTarget, on }))
  }
  for (const link of copy.interactions) expect(link).not.toHaveProperty('problem')

  const parent = pages[0]!.sections[0]!
  await call('update_component', { component: 'Jump', html: jump(parent.action) })
  await call('delete_section', { pageId, section_id: child.id })
  await expect
    .poll(async () => (await call('get_prototype')).interactions, { timeout: 10_000 })
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ frameId: home.id, on: 'click', problem: expect.stringContaining('does not exist') }),
        expect.objectContaining({ frameId: home.id, on: 'key:Enter', action: parent.action, targetName: 'Access' }),
        expect.objectContaining({ ...copiedTarget, on: 'key:Enter' }),
      ]),
    )
})

it('reviews the current nested flow across agent and HTTP handoff, reloads and copies', async () => {
  const { base, call, frame, pageId, id } = await setup()
  const screen = await frame(100)
  const { section: outer } = await call('create_section', { name: 'Auth', frame_ids: [screen.id] })
  const { section: inner } = await call('create_section', { name: 'Entry', frame_ids: [screen.id], padding: 12 })
  const target = { pageId, section_id: outer.id }
  const read = (section_id = outer.id) => call('get_section_handoff', { pageId, section_id })
  const draft = await read()
  expect(draft).toMatchObject({ status: null, signedOff: 0, frames: [{ frame_id: screen.id, category: 'draft' }] })
  const ready = {
    ...target,
    status: 'ready_for_dev',
    expectedVersion: draft.expectedVersion,
    note: 'Check focus order',
  }
  await owner.patch(base, { linkAccess: 'view' })
  await expect(call('set_section_handoff', ready, reader)).rejects.toThrow('can only view')
  await expect(call('set_section_handoff', { ...ready, agent_name: 'A'.repeat(101) })).rejects.toThrow('display name')
  const saved = await call('set_section_handoff', { ...ready, agent_name: 'De\u0000signer' })
  expect(saved.handoff).toMatchObject({ approvedBy: 'Owner', approvedVia: 'Designer', note: ready.note })
  await expect(call('set_section_handoff', ready)).rejects.toThrow('changed')
  expect((await read(inner.id)).status).toBeNull()
  await call('update_section', { ...target, x: 200 })
  await server.settleWrites()
  await until(() => server.dropIdle(id))
  const restored = await call('get_section_handoff', target, reader)
  expect(restored).toMatchObject({
    status: 'ready_for_dev',
    changed: false,
    signedOff: 0,
    lastHandoff: { approvedVia: 'Designer' },
  })
  const url = `${base}/pages/${pageId}/sections/${outer.id}/handoff`
  const complete = { status: 'completed', expectedVersion: restored.expectedVersion, approvedBy: 'Forged' }
  expect((await owner.put(url, complete)).status).toBe(200)
  const approved = await read()
  expect(approved).toMatchObject({ status: 'completed', lastHandoff: { approvedBy: 'Owner' } })
  expect(approved.lastHandoff!.approvedVia).toBeUndefined()
  expect((await owner.put(url, complete)).status).toBe(409)
  const copy = await (await owner.post(`${base}/pages/${pageId}/duplicate`)).json()
  expect(copy.page.sectionHandoffRevisions).toBeUndefined()
  expect((await call('get_section_handoff', { ...target, pageId: copy.page.id })).status).toBeNull()
  const clone = await (await owner.post(base + '/duplicate', {})).json()
  expect(clone.pages[0].sectionHandoffRevisions).toBeUndefined()
  expect((await call('get_section_handoff', { ...target, canvas_id: clone.id })).status).toBeNull()
  const child = await read(inner.id)
  await call('set_section_handoff', { ...ready, section_id: inner.id, expectedVersion: child.expectedVersion })
  expect((await owner.patch(`/api/frames/${screen.id}`, { html: '<p>New design</p>' })).ok).toBe(true)
  expect(await read()).toMatchObject({ status: 'changed', lastHandoff: { status: 'completed' } })
  expect((await read(inner.id)).status).toBe('changed')
  await expect(call('set_section_handoff', { ...ready, expectedVersion: approved.expectedVersion })).rejects.toThrow(
    'changed',
  )
  await call('set_section_handoff', { ...target, status: null, expectedVersion: (await read()).expectedVersion })
  expect((await read()).status).toBeNull()
  expect((await read(inner.id)).status).toBe('changed')
  const nested = { pageId, section_id: inner.id }
  await expect(call('delete_section', nested)).rejects.toThrow('handoff')
  const signed: CanvasPageInfo[] = (await (await owner.get(base)).json()).pages
  const section = signed[0]!.sections!.find((s) => s.id === inner.id)
  const removal = await owner.put(`${base}/pages/${pageId}/sections`, {
    changes: [{ before: section, after: null }],
    frames: [],
  })
  expect(removal.status).toBe(403)
  await owner.patch(`/api/frames/${screen.id}`, { pageId: copy.page.id })
  const drop = await owner.put(base + '/pages', { expectedPages: signed, pages: [copy.page] })
  expect(drop.status).toBe(403)
  const protectedReview = await read(inner.id)
  expect(protectedReview.lastHandoff!.note).toBe(ready.note)
  await call('set_section_handoff', { ...nested, status: null, expectedVersion: protectedReview.expectedVersion })
  await call('delete_section', nested)
  const pages = (await (await owner.get(base)).json()).pages
  expect(pages[0].sectionHandoffs).toBeUndefined()
})

it('refuses signing an empty section or a nested frame in mid-stream', async () => {
  const { call, frame, base, pageId } = await setup()
  const { section } = await call('create_section', { name: 'New', x: 0, y: 0, width: 500, height: 500 })
  const target = { section_id: section.id, pageId }
  const sign = async () => {
    const { expectedVersion, streaming } = await call('get_section_handoff', target)
    const response = await owner.put(`${base}/pages/${pageId}/sections/${section.id}/handoff`, {
      status: 'ready_for_dev',
      expectedVersion,
    })
    return { streaming, status: response.status }
  }
  expect((await sign()).status).toBe(400)
  const screen = await frame(100)
  await call('create_section', { name: 'Entry', frame_ids: [screen.id], padding: 12 })
  const append = `/api/frames/${screen.id}/append`
  await owner.post(append, { html_chunk: '<p>New', start: true })
  try {
    expect(await sign()).toEqual({ streaming: true, status: 409 })
    if (actors) {
      await server.stop({ keepData: true })
      server = await startServer({ CANVAS_ACTORS_SIGNUP_CAP: '1' }, server.dataDir)
      expect(await sign()).toEqual({ streaming: true, status: 409 })
    }
  } finally {
    await owner.post(append, { html_chunk: ' design</p>', done: true })
  }
  expect(await sign()).toEqual({ streaming: false, status: 200 })
})

it('requires another review when a shared color used by the signed design changes', async () => {
  const { call, frame } = await setup()
  const screen = await frame(100)
  const html = '<p style="color:var(--brand)">Check contrast</p>'
  expect((await owner.patch(`/api/frames/${screen.id}`, { html })).ok).toBe(true)
  await call('create_tokens', {
    tokens: ['--brand', '--other'].map((name) => ({ name, type: 'color', value: '#000000' })),
  })
  const { section } = await call('create_section', { name: 'Login', frame_ids: [screen.id] })
  const target = { section_id: section.id }
  const read = () => call('get_section_handoff', target)
  await call('set_section_handoff', { ...target, expectedVersion: (await read()).expectedVersion, status: 'completed' })
  const changeColor = (name: string) => call('set_tokens', { tokens: [{ name, value: '#ffffff' }] })
  await changeColor('--other')
  expect((await read()).status).toBe('completed')
  await changeColor('--brand')
  expect((await read()).status).toBe('changed')
})

it('rejects an old unsigned version after sign-off, clear and reload', async () => {
  const { id, base, call, frame, pageId } = await setup()
  const screen = await frame(100)
  const { section } = await call('create_section', { name: 'Auth', frame_ids: [screen.id] })
  const read = () => call('get_section_handoff', { pageId, section_id: section.id })
  const url = `${base}/pages/${pageId}/sections/${section.id}/handoff`
  const draft = { status: 'ready_for_dev', expectedVersion: (await read()).expectedVersion }
  expect((await owner.put(url, draft)).status).toBe(200)
  expect((await owner.put(url, draft)).status).toBe(409)
  expect((await owner.put(url, { status: null, expectedVersion: (await read()).expectedVersion })).status).toBe(200)
  const cleared = await read()
  expect(cleared.status).toBeNull()
  expect(cleared.expectedVersion).not.toBe(draft.expectedVersion)
  await server.settleWrites()
  await until(() => server.dropIdle(id))
  const response = await owner.put(url, draft)
  expect(response.status).toBe(409)
  expect(await read()).toMatchObject({ status: null, expectedVersion: cleared.expectedVersion })
  await call('set_section_handoff', {
    section_id: section.id,
    status: 'completed',
    expectedVersion: cleared.expectedVersion,
  })
  expect((await read()).status).toBe('completed')
})

it.each(['section', 'page'])('rejects an old unsigned version after undoing removal of the %s', async (removed) => {
  const { id, base, call, frame, pageId } = await setup()
  const screen = await frame(100)
  const { section } = await call('create_section', { name: 'Auth', frame_ids: [screen.id] })
  const read = () => call('get_section_handoff', { pageId, section_id: section.id })
  const sections = `${base}/pages/${pageId}/sections`
  const url = `${sections}/${section.id}/handoff`
  const sign = (expectedVersion: string) => owner.put(url, { status: 'completed', expectedVersion })
  const draft = await read()
  expect((await sign(draft.expectedVersion)).status).toBe(200)
  expect((await owner.put(url, { status: null, expectedVersion: (await read()).expectedVersion })).status).toBe(200)
  const cleared = await read()

  if (removed === 'section') {
    expect((await owner.put(sections, { changes: [{ before: section, after: null }] })).status).toBe(200)
    expect((await owner.put(sections, { changes: [{ before: null, after: section }] })).status).toBe(200)
  } else {
    const pages: CanvasPageInfo[] = (await (await owner.get(base)).json()).pages
    const other = { id: 'other', name: 'Other' }
    const both = [...pages, other]
    const save = async (expectedPages: CanvasPageInfo[], pages: CanvasPageInfo[]) =>
      expect((await owner.put(`${base}/pages`, { expectedPages, pages })).status).toBe(200)
    await save(pages, both)
    expect((await owner.patch(`/api/frames/${screen.id}`, { pageId: other.id })).ok).toBe(true)
    await save(both, [other])
    await save([other], both)
    expect((await owner.patch(`/api/frames/${screen.id}`, { pageId })).ok).toBe(true)
  }
  await server.settleWrites()
  await until(() => server.dropIdle(id))
  expect((await sign(draft.expectedVersion)).status).toBe(409)
  expect((await sign(cleared.expectedVersion)).status).toBe(409)
  const restored = await read()
  expect(restored).toMatchObject({ status: null, frames: [{ frame_id: screen.id }] })
  expect((await sign(restored.expectedVersion)).status).toBe(200)
  expect((await read()).status).toBe('completed')
})
