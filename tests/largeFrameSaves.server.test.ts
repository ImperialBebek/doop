import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/* Reading, saving and creating large frames, from every place that does. The harness makes it an error for one of these to
   write out or parse a large frame on the main thread (DOOP_WRITE_OUT_GUARD, server/canvas/frames/writeOutGuard.ts), where it
   would hold up everyone else on the server. */

let server: Server
let owner: Client
let canvas: Canvas
let key: string

const ROW = '<doop-use component="Row"></doop-use>'
/** A few KB of references that stand for about 640,000 characters. */
const screen = (title: string, more = '') =>
  `<!doctype html><html><head></head><body><h1>${title}</h1>${more}${ROW.repeat(190)}</body></html>`
/** As long, and none of it a component. */
const plain = (title: string) =>
  `<!doctype html><html><head></head><body><h1>${title}</h1>${'<div class="card"><p>Text</p></div>'.repeat(9000)}</body></html>`

beforeAll(async () => {
  /* making a component of an element parses its large frame against the clock, which a busy machine runs down */
  server = await startServer({ SYNC_PAGE_INTERVAL_MS: '0', DOOP_WORK_BUDGET_MS: '0' })
  owner = await new Client(server).signUp('large-saves@test.dev', 'Ada')
  canvas = (await (await owner.post('/api/canvases', { name: 'Large' })).json()) as Canvas
  key = ((await (await owner.post('/api/agent-keys', { name: 'saves' })).json()) as { secret: string }).secret
  await component('Tag', '<b class="tag"><i class="dot"></i><span data-doop-prop="label">New</span></b>')
  await component('Cell', '<div class="cell"><p>Title</p><doop-use component="Tag" label="in cell"></doop-use></div>')
  await component('Row', `<section>${'<doop-use component="Cell"></doop-use>'.repeat(8)}</section>`)
}, 70_000)

afterAll(() => server?.stop())

async function component(name: string, html: string) {
  expect((await owner.post(`/api/canvases/${canvas.id}/components`, { name, html })).status).toBe(200)
}

const read = async () => (await (await owner.get(`/api/canvases/${canvas.id}`)).json()) as Canvas
const frameNow = async (id: string) => (await read()).frames.find((frame) => frame.id === id)!

async function made(html: string): Promise<Frame> {
  const response = await owner.post(`/api/canvases/${canvas.id}/frames`, { name: 'Screen', html })
  expect(response.status).toBe(200)
  return (await response.json()) as Frame
}

interface Answer {
  frame: { id: string; version: string }
  html_changed: boolean
  notes: string[]
  warnings: string[]
}

async function api(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${server.base}/api/v1${path}`, {
    method,
    body,
    headers: { Authorization: `Bearer ${key}`, 'Doop-Agent': 'Tester', 'Content-Type': 'text/html', ...headers },
  })
  return { status: response.status, text: await response.text() }
}

async function save(id: string, html: string, headers?: Record<string, string>) {
  const { status, text } = await api('PUT', `/frames/${id}/html`, html, headers)
  expect({ status, text: status === 200 ? '' : text }).toEqual({ status: 200, text: '' })
  return JSON.parse(text) as Answer
}

async function tool(name: string, args: Record<string, unknown>): Promise<string> {
  const response = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: { ...args, agent_name: 'Tester' } },
    }),
  })
  const text = await response.text()
  expect(text).not.toContain('"isError":true')
  return text
}

describe('over the agent API', () => {
  it('creates a frame and replaces its document', async () => {
    const { status, text } = await api('POST', `/canvases/${canvas.id}/frames?name=Api`, screen('Made'))
    expect(status).toBe(201)
    const created = JSON.parse(text) as Answer
    const saved = await save(created.frame.id, screen('Saved', '<p>more</p>'))
    /* it reads back with the ids its instances were given */
    expect(saved.html_changed).toBe(true)
    const { html } = await frameNow(created.frame.id)
    expect(html).toContain('<h1>Saved</h1><p>more</p>')
    expect(html.length).toBeGreaterThan(600_000)
  })

  it('says when a document was stored as it was sent', async () => {
    const { id } = await made(screen('Again'))
    const { text } = await api('GET', `/frames/${id}/html`)
    expect((await save(id, text)).html_changed).toBe(false)
    expect((await save(id, plain('Plain'))).html_changed).toBe(false)
  })

  it('says what a document should have reused', async () => {
    const { id } = await made(screen('Notes'))
    const { notes } = await save(id, plain('Cards'))
    expect(notes).toEqual([expect.stringContaining('9000 blocks in this frame share one structure')])
  })

  it('refuses a tag left open and inline data, and writes nothing', async () => {
    const { id, html } = await made(screen('Refused'))
    const open = await api('PUT', `/frames/${id}/html`, screen('Open', '<doop-use component="Tag">'))
    expect(open.status).toBe(422)
    const inline = await api(
      'PUT',
      `/frames/${id}/html`,
      screen('Inline', `<img src="data:image/png;base64,${'A'.repeat(4000)}">`),
    )
    expect(inline.status).toBe(422)
    expect(inline.text).toContain('nothing was written')
    expect((await frameNow(id)).html).toBe(html)
  })

  it('holds a save with a version against the frame, and one without overwrites whatever is there', async () => {
    const { id, updatedAt } = await made(screen('Versions'))
    const newer = await save(id, screen('Newer'), { 'If-Match': `"${updatedAt}"` })
    expect((await api('PUT', `/frames/${id}/html`, screen('Stale'), { 'If-Match': `"${updatedAt}"` })).status).toBe(409)
    expect(Number(newer.frame.version)).toBeGreaterThan(updatedAt)
    await save(id, screen('Last'))
    expect((await frameNow(id)).html).toContain('<h1>Last</h1>')
  })

  it('answers each of two saves at once with its own version', async () => {
    const { id } = await made(screen('Two'))
    const [first, second] = await Promise.all([save(id, screen('First')), save(id, screen('Second'))])
    expect(Number(second.frame.version)).toBeGreaterThan(Number(first.frame.version))
    expect((await frameNow(id)).updatedAt).toBe(Number(second.frame.version))
  })

  it('carries a change to a component’s main to its definition', async () => {
    const { id } = await made(screen('Main', '<nav class="top" data-doop-id="mainnav"><p>Menu</p></nav>'))
    const from = { name: 'Nav', frameId: id, element: 'mainnav' }
    expect((await owner.post(`/api/canvases/${canvas.id}/components`, from)).status).toBe(200)
    const { text } = await api('GET', `/frames/${id}/html`)
    await save(id, text.replace('Menu</p>', 'Changed menu</p>'))
    const named = (defs: ComponentDef[] = []) => defs.find((def) => def.name === 'Nav')!
    expect(named((await read()).components).template).toContain('Changed menu')
    /* the same document in another frame: the main stays where it is, this one shows an instance */
    const { id: second } = await made(screen('Second'))
    await save(second, text)
    expect(named((await read()).components).mainFrameId).toBe(id)
    expect((await frameNow(second)).html).not.toContain('data-doop-component="')
  })
})

it('over MCP', async () => {
  const created = await tool('create_frame', { canvas_id: canvas.id, name: 'Mcp', html: screen('Made') })
  const id = /\\"id\\":\s*\\"([\w-]+)\\"/.exec(created)![1]!
  await tool('set_frame_html', { frame_id: id, html: plain('Set') })
  expect((await frameNow(id)).html).toContain('<h1>Set</h1>')
  expect(await tool('set_frame_html', { frame_id: id, html: screen('Set again') })).not.toContain('REUSE')
  expect((await frameNow(id)).html).toContain('<h1>Set again</h1>')
})

/** What MCP answered, as the agent reads it. */
const answerOf = <T>(response: string): T => {
  const line = response.startsWith('{') ? response : /^data: (.*)$/m.exec(response)![1]!
  return JSON.parse((JSON.parse(line) as { result: { content: { text: string }[] } }).result.content[0]!.text) as T
}

it.each([
  ['of components alone', screen('Read')],
  ['holding a component’s main', screen('Read', '<header class="own" data-doop-id="own001"><h2>Own</h2></header>')],
  ['with no component in it', plain('Read')],
])('read by agents, %s', async (_what, html) => {
  const { id } = await made(html)
  if (html.includes('own001')) {
    const input = { name: 'Own', frameId: id, element: 'own001' }
    expect((await owner.post(`/api/canvases/${canvas.id}/components`, input)).status).toBe(200)
  }
  const { html: shown, updatedAt } = await frameNow(id)
  interface Read {
    html: string
    instances?: { instance_id: string }[]
  }
  const read = answerOf<Read>(await tool('get_frame', { frame_id: id }))
  const full = answerOf<Read>(await tool('get_frame', { frame_id: id, expand_components: true }))
  expect(read.html).toContain('<h1>Read</h1>')
  expect(full.html.length).toBeGreaterThan(300_000)
  expect(full.instances).toEqual(read.instances)
  expect(read.instances?.length ?? 0).toBe(html.includes(ROW) ? 190 : 0)
  const file = await fetch(`${server.base}/api/v1/frames/${id}/html`, { headers: { Authorization: `Bearer ${key}` } })
  expect(file.headers.get('etag')).toBe(`"${updatedAt}"`)
  expect(await file.text()).toBe(read.html)
  expect((await api('GET', `/frames/${id}/html?form=rendered`)).text).toBe(full.html)
  expect(shown).toContain('<h1>Read</h1>')
  const { instances } = answerOf<Read>(await tool('get_frame', { frame_id: id, inspect_instances: {} }))
  expect(instances).toHaveLength(html.includes(ROW) ? 20 : 0)
  if (!instances?.length) return
  const inspect_instances = { instance_id: read.instances![0]!.instance_id, reset_instance: true }
  expect(await tool('get_frame', { frame_id: id, inspect_instances })).toContain('overrides_json')
})

it('streamed over MCP, section by section', async () => {
  const { id, updatedAt } = await made(screen('Replaced'))
  const append = (html_chunk: string, more = {}) => tool('append_frame_html', { frame_id: id, html_chunk, ...more })
  await append('<!doctype html><html><head></head><body><h1>Streamed</h1>', { start: true, version: String(updatedAt) })
  await append(ROW.repeat(190))
  await append('<p>more</p>')
  await append('</body></html>', { done: true })
  const { html } = await frameNow(id)
  expect(html).toContain('<p>more</p></body>')
  expect(html.length).toBeGreaterThan(600_000)
  const versions = (await (await owner.get(`/api/frames/${id}/versions`)).json()) as unknown[]
  expect(versions).toHaveLength(1)
})

it('an earlier version, shown and then restored by a person and by an agent', async () => {
  const { id } = await made(screen('Earlier'))
  await save(id, screen('Later'))
  const [version] = (await (await owner.get(`/api/frames/${id}/versions`)).json()) as { id: string }[]
  const path = `/api/frames/${id}/versions/${version!.id}`
  const shown = (await (await owner.get(path)).json()) as { html: string }
  expect(shown.html).toContain('<h1>Earlier</h1>')
  expect(shown.html.length).toBeGreaterThan(600_000)
  const response = await owner.post(`${path}/restore`)
  expect(response.status).toBe(200)
  const { frame, replaced } = (await response.json()) as { frame: Frame; replaced: { html: string } }
  expect(frame.html).toContain('<h1>Earlier</h1>')
  expect(replaced.html).toContain('<h1>Later</h1>')
  await save(id, screen('Latest'))
  await tool('restore_frame_version', { frame_id: id, version_id: version!.id })
  expect((await frameNow(id)).html).toContain('<h1>Earlier</h1>')
})

it('comments on its elements, links to them and layer exports', async () => {
  const { id } = await made(screen('Discussed', '<p class="lead">First</p><p class="note">Second</p>'))
  const link = async (selector: string, snippet: string) =>
    (await (await owner.post(`/api/frames/${id}/element-id`, { selector, snippet })).json()) as { elementId?: string }
  const { elementId } = await link('body > p:nth-of-type(1)', '<p class="lead">First</p>')
  expect((await frameNow(id)).html).toContain(`<p class="lead" data-doop-id="${elementId}">`)
  /* another element by now, as the client saw it */
  expect((await link('body > p:nth-of-type(2)', '<p class="lead">First</p>')).elementId).toBeUndefined()
  const comment = async (input: object) => {
    const response = await owner.post(`/api/frames/${id}/comments`, { text: 'Look', x: 5, y: 5, ...input })
    expect(response.status).toBe(200)
    return (await response.json()) as { id: string; elementId?: string }
  }
  expect(await comment({ elementId, snippet: '<p class="lead">' })).toMatchObject({ elementId })
  const note = await comment({ selector: 'body > p:nth-of-type(2)', snippet: '<p class="note">Second</p>' })
  expect((await frameNow(id)).html).toContain(`<p class="note" data-doop-id="${note.elementId}">`)
  const moved = await owner.patch(`/api/comments/${note.id}/anchor`, { frameId: id, elementId, x: 1, y: 1 })
  expect(await moved.json()).toMatchObject({ elementId })
  expect(await tool('export_layer', { frame_id: id, element_id: elementId })).toContain(`element=${elementId}`)
})

it('instances placed in it, changed and cut loose', async () => {
  const { id } = await made(screen('Composed', '<p data-doop-id="para01">Text</p>'))
  const path = `/api/frames/${id}/instances`
  const placed = await owner.post(path, {
    component: 'Tag',
    target: 'para01',
    position: 'after',
    props: { label: 'A' },
  })
  expect(placed.status).toBe(200)
  const { frame, instanceId } = (await placed.json()) as { frame: Frame; instanceId: string }
  expect(frame.html).toMatch(/Text<\/p><b class="tag"[^>]*><i[^>]*><\/i><span[^>]*>A</)
  const changed = await owner.patch(path, { changes: [{ instanceId, props: { label: 'B' } }] })
  expect(changed.status).toBe(200)
  expect(((await changed.json()) as { frame: Frame }).frame.html).toMatch(/<span[^>]*>B</)
  const refused = await owner.post(path, { component: 'Tag', target: 'gone01' })
  expect(refused.status).toBe(400)
  expect(await refused.text()).toContain('no element “gone01” in this frame')
  await tool('insert_instance', { canvas_id: canvas.id, frame_id: id, component: 'Tag', props: { label: 'C' } })
  const instances = [{ instance_id: instanceId, props: { label: 'D' } }]
  expect(await tool('update_instances', { canvas_id: canvas.id, frame_id: id, instances })).toContain(instanceId)
  expect((await frameNow(id)).html).toMatch(/<span[^>]*>D<[\s\S]*<span[^>]*>C</)
})

it.each([
  ['little of it components', plain('Properties')],
  ['nearly all of it components', screen('Properties')],
])(
  'properties of instances set in the editor, and one cut loose: %s',
  async (_kind, html) => {
    const { id } = await made(html.replace('</h1>', '</h1><p data-doop-id="para02">Text</p>'))
    const place = async (label: string) => {
      const props = { label }
      const at = { target: 'para02', position: 'after' }
      const response = await owner.post(`/api/frames/${id}/instances`, { component: 'Tag', props, ...at })
      return ((await response.json()) as { instanceId: string }).instanceId
    }
    const second = await place('second')
    const first = await place('first')
    const tag = (await read()).components!.find((def) => def.name === 'Tag')!
    const labels = async () =>
      [...(await frameNow(id)).html.matchAll(/<span[^>]*>([^<]*)</g)].map(([, text]) => text).slice(0, 2)
    let sent = 0
    const issued = `server:${Date.now()}:edit`
    /* "pending" asks for the same request again, once the save before it is in the database */
    const send = async (change: Record<string, unknown>) => {
      const target = { canvasId: canvas.id, frameId: id, requestId: issued + ++sent }
      const command = { ...target, ...change }
      let answer: { kind?: string } = {}
      const answered = async () => {
        const response = await owner.patch(`/api/frames/${id}/component-property`, { command })
        answer = (await response.json()) as typeof answer
        return answer.kind
      }
      await expect.poll(answered, { timeout: 20_000 }).not.toBe('pending')
      return { answer, command }
    }
    const instance = async (instanceId: string) => ({
      baseVersion: (await frameNow(id)).updatedAt,
      componentId: tag.id,
      revision: tag.rev,
      instanceId,
    })
    const label = async (instanceId: string, from: string, to: string) => ({
      ...(await instance(instanceId)),
      type: 'set-component-property',
      property: 'label',
      expected: { kind: 'literal', value: from },
      expectedValue: from,
      next: { kind: 'literal', value: to },
    })
    const committed = { kind: 'committed', changed: true }
    const change = await label(first, 'first', 'changed')
    const set = await send(change)
    expect(set.answer).toMatchObject(committed)
    expect((await send(set.command)).answer).toMatchObject({ kind: 'repeated', changed: true })
    expect((await send(change)).answer).toMatchObject({ kind: 'conflict' })
    expect(await labels()).toEqual(['changed', 'second'])
    const undo = { type: 'reverse-component-property', targetRequestId: set.command.requestId }
    expect((await send(undo)).answer).toMatchObject(committed)
    expect(await labels()).toEqual(['first', 'second'])

    const cut = await send({ ...(await instance(first)), type: 'detach-component-instance' })
    expect(cut.answer).toMatchObject(committed)
    expect((await frameNow(id)).html).toContain(`data-doop-detached-from="${tag.id}.${tag.rev}"`)
    /* the document is no longer lined up with its source */
    expect((await send(await label(second, 'second', 'after'))).answer).toMatchObject(committed)
    expect(await labels()).toEqual(['first', 'after'])
  },
  60_000,
)

it('an element of it made a component, which is changed, put back, deleted and brought back', async () => {
  const hero = '<header class="hero" data-doop-id="hero01"><h2>Hello</h2></header>'
  const { id } = await made(plain('Hero').replace('</h1>', `</h1>${hero}`))
  const path = `/api/canvases/${canvas.id}/components`
  const answered = async (response: Promise<Response>) => {
    const answer = await response
    const text = await answer.text()
    expect(answer.status, text).toBe(200)
    return JSON.parse(text) as { component: ComponentDef; frames?: Frame[] }
  }
  const { component, frames } = await answered(owner.post(path, { name: 'Hero', frameId: id, element: 'hero01' }))
  expect(component).toMatchObject({ name: 'Hero', mainFrameId: id, rev: 1 })
  expect(frames![0]!.html).toContain(`data-doop-component="${component.id}"`)
  const heading = async () => /<h2[^>]*>([^<]*)</.exec((await frameNow(id)).html)?.[1]
  const own = `${path}/${component.id}`
  await answered(owner.patch(own, { html: '<header class="hero"><h2>Changed</h2></header>' }))
  expect(await heading()).toBe('Changed')
  await answered(owner.post(`${own}/restore`, { rev: 1 }))
  expect(await heading()).toBe('Hello')
  expect((await owner.delete(own)).status).toBe(200)
  await answered(owner.post(`${own}/undelete`))
  const named = { canvas_id: canvas.id, component: 'Hero' }
  await tool('update_component', { ...named, find: 'Hello', replace: 'By an agent' })
  expect(await heading()).toBe('By an agent')
  await tool('restore_component_version', { ...named, rev: 1 })
  expect(await heading()).toBe('Hello')
  await tool('delete_component', named)
  await tool('restore_component', named)
  const card = await owner.post(`/api/frames/${id}/element-id`, { selector: 'body > div:nth-of-type(1)' })
  const { elementId } = (await card.json()) as { elementId: string }
  await tool('create_component', { canvas_id: canvas.id, name: 'Card', frame_id: id, element: elementId })
  expect((await read()).components!.find(({ name }) => name === 'Card')).toMatchObject({ mainFrameId: id })
}, 60_000)

it('every instance of a component cut loose, in every frame', async () => {
  await component('Stamp', '<em class="stamp">Paid</em>')
  const stamp = (await read()).components!.find((def) => def.name === 'Stamp')!
  const { id } = await made(screen('Paid', '<doop-use component="Stamp"></doop-use>'))
  const marked = `data-doop-instance="${stamp.id}"`
  expect((await frameNow(id)).html).toContain(marked)
  const asked = await owner.post(`/api/canvases/${canvas.id}/components/${stamp.id}/detach-instances`)
  expect(await asked.json()).toMatchObject({ queued: true, instances: 1, frames: 1 })
  await expect.poll(async () => (await frameNow(id)).html, { timeout: 20_000 }).not.toContain(marked)
  expect((await frameNow(id)).html).toMatch(/<em class="stamp"[^>]*>Paid<\/em>/)
})

it('from a person’s editor', async () => {
  const { id } = await made(screen('Typed'))
  const response = await owner.patch(`/api/frames/${id}`, { html: screen('Pasted over', '<p>x</p>') })
  expect(response.status).toBe(200)
  expect(((await response.json()) as Frame).html).toContain('<h1>Pasted over</h1><p>x</p>')
})

it('a text typed in it, saved and undone by its id', async () => {
  for (const html of [screen('Typed'), plain('Typed')]) {
    const { id, updatedAt } = await made(html)
    const path = `/api/frames/${id}/elements/typed1`
    const at = { selector: 'body:nth-of-type(1) > h1:nth-of-type(1)', version: updatedAt }
    expect((await owner.patch(path, { at })).status).toBe(200)
    const was = '<h1 data-doop-id="typed1">Summer</h1>'
    expect((await owner.patch(path, { html: was })).status).toBe(200)
    const typed = (await frameNow(id)).html
    expect(typed).toContain(`<body>${was}`)
    expect(typed.length).toBeGreaterThan(300_000)
    expect((await owner.patch(path, { html: '<h1>Typed</h1>', was: '<h1>Winter</h1>' })).status).toBe(409)
    expect((await owner.patch(path, { html: '<h1>Typed</h1>', was })).status).toBe(200)
    expect((await frameNow(id)).html).toBe(typed.replace('Summer', 'Typed'))
  }
})

it('from the design sync', async () => {
  const minted = await owner.post(`/api/canvases/${canvas.id}/sync-keys`, { name: 'App' })
  const { secret } = (await minted.json()) as { secret: string }
  const send = async (title: string) => {
    const response = await fetch(`${server.base}/ingest/${secret}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: '/home', html: plain(title), title }),
    })
    expect(response.status).toBe(200)
    return (await response.json()) as { frameId: string; created?: boolean; updated?: boolean }
  }
  const first = await send('First')
  expect(first.created).toBe(true)
  expect(await send('Second')).toEqual({ ok: true, frameId: first.frameId, updated: true })
  expect((await frameNow(first.frameId)).html).toContain('<h1>Second</h1>')
})
