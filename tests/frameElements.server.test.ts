import { socketText } from '../server/lib/socketText.ts'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type { Frame } from '../shared/types.ts'
import { Client, sharedServer, type Server } from './harness.ts'

/* A text typed in a frame, saved as that one element (server/canvas/routes/frameElements.ts), beside other people and agents
   at work in the same frame. */

const PATH = 'body > main > h1'
const HTML = `<!doctype html>
<html><head></head><body><main><h1>Headline</h1><p class='price'>From $10</p></main></body></html>`
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

let server: Server
let ada: Client
let bob: Client
let key: string
let canvasId: string
let frame: Frame

beforeAll(async () => {
  server = await sharedServer()
  ada = await new Client(server).signUp('elements-ada@test.dev', 'Ada')
  bob = await new Client(server).signUp('elements-bob@test.dev', 'Bob')
  key = ((await (await ada.post('/api/agent-keys', { name: 'elements' })).json()) as { secret: string }).secret
  canvasId = ((await (await ada.post('/api/canvases', { name: 'Elements' })).json()) as { id: string }).id
  await share('edit')
}, 70_000)
afterAll(() => server?.stop())

beforeEach(async () => {
  frame = (await (await ada.post(`/api/canvases/${canvasId}/frames`, { name: 'Hero', html: HTML })).json()) as Frame
})

async function share(linkAccess: 'view' | 'edit') {
  expect((await ada.patch(`/api/canvases/${canvasId}`, { linkAccess })).status).toBe(200)
}

const now = async () => {
  const { frames } = (await (await ada.get(`/api/canvases/${canvasId}`)).json()) as { frames: Frame[] }
  return frames.find(({ id }) => id === frame.id)!
}
const element = (id: string) => `/api/frames/${frame.id}/elements/${id}`
/** an editor says with everything it does which browser it runs in, and in which tab */
const from = (client: Client, tab = 'first') => {
  const whose = client === ada ? 'adas' : 'bobs'
  return { actor: { clientId: `${whose}-browser`, tab: `${whose}-${tab}-tab` } }
}
const open = async (
  id = 'title0',
  { client = ada, tab = 'first', selector = PATH, version = frame.updatedAt } = {},
) => {
  const response = await client.patch(element(id), { at: { selector, version }, ...from(client, tab) })
  return { status: response.status, body: (await response.json()) as Frame }
}
const type = (html: string, id = 'title0', client = ada, tab = 'first') =>
  client.patch(element(id), { html, ...from(client, tab) })

async function tool(name: string, args: Record<string, unknown>) {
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
      params: { name, arguments: { agent_name: 'Claude', frame_id: frame.id, ...args } },
    }),
  })
  const { result } = (await response.json()) as { result: { isError?: boolean; content: { text?: string }[] } }
  return { refused: !!result.isError, text: result.content.map(({ text }) => text ?? '').join('\n') }
}

describe('a text opened to type in it', () => {
  it('gets the id the editor gave it, and nothing else about the frame changes', async () => {
    const { status, body } = await open()
    expect(status).toBe(200)
    const { html, updatedAt } = await now()
    expect(html).toBe(HTML.replace('<h1>', '<h1 data-doop-id="title0">'))
    expect(body.updatedAt).toBe(updatedAt)
  })

  it('gets it also when the frame was only moved meanwhile', async () => {
    expect((await ada.patch(`/api/frames/${frame.id}`, { x: 400 })).status).toBe(200)
    expect((await open()).status).toBe(200)
  })

  it('gets none once the frame says something else, whatever stands at its place', async () => {
    const html = HTML.replace('Headline', 'Another headline')
    expect((await bob.patch(`/api/frames/${frame.id}`, { html })).status).toBe(200)
    expect((await open()).status).toBe(409)
    expect((await now()).html).not.toContain('title0')
  })

  it('keeps the id of whoever opened it first, and says so to the other', async () => {
    expect((await open('title0')).status).toBe(200)
    expect((await open('title1', { client: bob })).status).toBe(409)
    expect((await now()).html).toContain('<h1 data-doop-id="title0">')
    expect((await open('title0')).status).toBe(200)
  })

  it('gets its id after what the same editor has saved, and not after what anybody else has', async () => {
    const price = { selector: 'body > main > p' }
    await open()
    expect((await type('<h1>Summer sale</h1>')).status).toBe(200)
    expect((await open('price0', price)).status).toBe(200)
    expect((await type('<h1>Winter sale</h1>', 'title0', bob)).status).toBe(200)
    expect((await type('<p>From $20</p>', 'price0')).status).toBe(200)
    expect((await open('title2')).status).toBe(409)
  })

  it('gets none after what the same person has changed in another tab', async () => {
    const html = HTML.replace('<h1>', '<h1>New</h1><h1>')
    expect((await ada.patch(`/api/frames/${frame.id}`, { html, ...from(ada, 'second') })).status).toBe(200)
    expect((await open()).status).toBe(409)
    expect((await now()).html).not.toContain('title0')
  })

  it('gets its id however deep it stands', async () => {
    const deep = 80
    const html = `<!doctype html><html><head></head><body>${'<div>'.repeat(deep)}<p>Deep</p>${'</div>'.repeat(deep)}</body></html>`
    frame = (await (await ada.post(`/api/canvases/${canvasId}/frames`, { name: 'Deep', html })).json()) as Frame
    const selector = `body:nth-of-type(1)${' > div:nth-of-type(1)'.repeat(deep)} > p:nth-of-type(1)`
    expect((await open('deep00', { selector })).status).toBe(200)
    expect((await now()).html).toBe(html.replace('<p>', '<p data-doop-id="deep00">'))
  })

  it('costs an agent no rewrite of the frame it has read', async () => {
    const { text } = await tool('get_frame', {})
    const { version } = JSON.parse(text.slice(0, text.lastIndexOf('}') + 1)) as { version: string }
    await open()
    const rewrite = await tool('set_frame_html', { html: HTML.replace('Headline', 'Redesigned'), version })
    expect(rewrite).toMatchObject({ refused: false })
  })

  it('is shown to the room as the change of the editor that opened it', async () => {
    const messages: { type: string; actor?: { name: string; clientId?: string } }[] = []
    const room = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: bob.header() } })
    try {
      room.on('message', (raw) => messages.push(JSON.parse(socketText(raw)) as (typeof messages)[number]))
      room.on('open', () =>
        room.send(JSON.stringify({ type: 'join', canvasId, clientId: 'bobs-tab', name: 'Bob', kind: 'user' })),
      )
      await expect.poll(() => messages.some((message) => message.type === 'init')).toBe(true)
      await open()
      await expect
        .poll(() => messages.find((message) => message.type === 'frame:updated')?.actor)
        .toMatchObject({ name: 'Ada', clientId: 'adas-browser' })
    } finally {
      room.close()
    }
  })
})

describe('what is typed in it', () => {
  it('goes into the frame as it is by then', async () => {
    await open()
    expect(await tool('edit_frame_html', { old_str: 'From $10', new_str: 'From $20' })).toMatchObject({
      refused: false,
    })
    const saved = await type('<h1 data-doop-id="title0">Summer sale</h1>')
    expect(saved.status).toBe(200)
    const { html, updatedAt, updatedBy } = await now()
    expect(html).toBe(
      HTML.replace('<h1>Headline', '<h1 data-doop-id="title0">Summer sale').replace('From $10', 'From $20'),
    )
    expect(updatedBy).toBe('Ada')
    expect(await saved.json()).toMatchObject({ id: frame.id, updatedAt })
  })

  /* the page that is being left waits for no answer (src/lib/leaving.ts) */
  it('is saved with the id the text has not got yet, whichever request comes first', async () => {
    const at = { selector: PATH, version: frame.updatedAt }
    const save = (html?: string) => ada.patch(element('title0'), { html, at, ...from(ada) })
    expect((await save('<h1>Summer sale</h1>')).status).toBe(200)
    expect((await save()).status).toBe(200)
    expect((await now()).html).toBe(HTML.replace('<h1>Headline', '<h1 data-doop-id="title0">Summer sale'))

    frame = (await (await ada.post(`/api/canvases/${canvasId}/frames`, { name: 'Next', html: HTML })).json()) as Frame
    at.version = frame.updatedAt
    const both = await Promise.all([save(), save('<h1>Summer sale</h1>')])
    expect(both.map(({ status }) => status)).toEqual([200, 200])
    expect((await now()).html).toBe(HTML.replace('<h1>Headline', '<h1 data-doop-id="title0">Summer sale'))
  })

  it('goes nowhere when the text has got no id and the frame says something else by now', async () => {
    const html = HTML.replace('<h1>', '<h1>New</h1><h1>')
    expect((await bob.patch(`/api/frames/${frame.id}`, { html, ...from(bob) })).status).toBe(200)
    const at = { selector: PATH, version: frame.updatedAt }
    expect((await ada.patch(element('title0'), { html: '<h1>Sale</h1>', at, ...from(ada) })).status).toBe(409)
    expect((await now()).html).toBe(html)
  })

  it('keeps the blank line a preformatted text begins with', async () => {
    const html = HTML.replace('<h1>Headline</h1>', '<pre data-doop-id="title0">\n\nnpm start</pre>')
    expect((await ada.patch(`/api/frames/${frame.id}`, { html, ...from(ada) })).status).toBe(200)
    expect((await type('<pre data-doop-id="title0">\n\nbun start</pre>')).status).toBe(200)
    expect((await now()).html).toBe(html.replace('npm', 'bun'))
  })

  it('is not written anywhere once the text is gone', async () => {
    await open()
    const redesigned = HTML.replace('Headline', 'Redesigned')
    expect((await bob.patch(`/api/frames/${frame.id}`, { html: redesigned })).status).toBe(200)
    expect((await type('<h1>Summer sale</h1>')).status).toBe(409)
    expect((await now()).html).toBe(redesigned)
  })

  it('is undone only while it still stands there', async () => {
    await open()
    await type('<h1>Summer sale</h1>')
    const undo = { html: '<h1>Headline</h1>', was: '<h1>Summer sale</h1>' }
    await type('<h1>Winter sale</h1>', 'title0', bob)
    expect((await ada.patch(element('title0'), undo)).status).toBe(409)
    expect((await now()).html).toContain('Winter sale')
    await type('<h1>Summer sale</h1>', 'title0', bob)
    expect((await ada.patch(element('title0'), undo)).status).toBe(200)
    expect((await now()).html).toContain('<h1 data-doop-id="title0">Headline</h1>')
  })

  it('leaves the lock and the name that somebody else has given the text', async () => {
    await open()
    const marked = (await now()).html.replace('"title0"', '"title0" data-doop-locked="true" data-doop-name="Hero"')
    expect((await bob.patch(`/api/frames/${frame.id}`, { html: marked, ...from(bob) })).status).toBe(200)
    const [html, was] = ['<h1 data-doop-id="title0">Sale</h1>', '<h1 data-doop-id="title0">Headline</h1>']
    expect((await ada.patch(element('title0'), { html, was, ...from(ada) })).status).toBe(200)
    expect((await now()).html).toBe(marked.replace('Headline', 'Sale'))
  })
})

describe('refusals', () => {
  it('brings the font along that it is set in, also where an undo sets it again', async () => {
    await open()
    const [plain, set] = ['', ' style="font-family: Geist"'].map(
      (style) => `<h1 data-doop-id="title0"${style}>New</h1>`,
    )
    expect((await type(set!)).status).toBe(200)
    expect((await now()).html).toMatch(/<link[^>]+data-doop-webfonts[^>]*>/)
    expect((await type(plain!)).status).toBe(200)
    /* a person takes the font's link out meanwhile, in the code editor */
    const html = (await now()).html.replace(/<link[^>]+data-doop-webfonts[^>]*>/, '')
    expect((await bob.patch(`/api/frames/${frame.id}`, { html, ...from(bob) })).status).toBe(200)
    expect((await now()).html).not.toContain('data-doop-webfonts')
    expect((await ada.patch(element('title0'), { html: set, was: plain, ...from(ada) })).status).toBe(200)
    expect((await now()).html).toMatch(/<link[^>]+data-doop-webfonts[^>]*>/)
  })

  it('takes no file with a text: those come with the whole document', async () => {
    await open()
    expect((await type(`<h1>Sale <img src="${PNG}"></h1>`)).status).toBe(422)
    expect((await now()).html).toContain('Headline')
  })

  it('takes nothing from somebody who may only look', async () => {
    await open()
    await share('view')
    try {
      expect((await open('title1', { client: bob })).status).toBe(403)
      expect((await type('<h1>Hello</h1>', 'title0', bob)).status).toBe(403)
    } finally {
      await share('edit')
    }
    expect((await now()).html).toContain('Headline')
  })

  it('says what is wrong with a request that is not one', async () => {
    const answer = async (response: Response) => [response.status, ((await response.json()) as { error: string }).error]
    for (const [at, wrong] of [
      [{ selector: PATH }, /^at\.version:/],
      [{ version: 1 }, /^at\.selector:/],
      [{ selector: 'x'.repeat(20_001), version: 1 }, /^at\.selector:/],
    ] as const)
      expect(await answer(await ada.patch(element('title0'), { at }))).toEqual([400, expect.stringMatching(wrong)])
    expect(await answer(await ada.patch(element('Title!'), { html: '<h1>x</h1>' }))).toEqual([
      400,
      expect.stringMatching(/^elementId:/),
    ])
    await open()
    for (const html of [undefined, 1, '', 'text alone', '<h1>one</h1><h1>two</h1>'])
      expect(await answer(await ada.patch(element('title0'), { html }))).toEqual([400, expect.stringMatching(/^html:/)])
    expect((await ada.patch('/api/frames/nowhere/elements/title0', { html: '<h1>x</h1>' })).status).toBe(404)
  })
})
