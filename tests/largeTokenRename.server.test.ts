import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'
import { Client, startServer, type Server } from './harness.ts'

/* A token write that rewrites large frames, which a worker does (server/canvas/components/tokenRestyle.ts), and what else happens to the
   canvas meanwhile. That the main thread does none of it is tested in largeCanvasOpen.server.test.ts. */

let server: Server
let owner: Client
let canvas: Canvas
let frames: Frame[]

const cells = '<doop-use component="Cell"></doop-use>'.repeat(300)
const plain = '<div class="card"><p>Text</p></div>'.repeat(6000)
const document = (title: string, body: string) =>
  `<!doctype html><html><head><style>h1{color:var(--ink)}</style></head><body><h1>${title}</h1>${body}</body></html>`

async function answer<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  const text = await res.text()
  expect(res.status, text).toBe(200)
  return JSON.parse(text) as T
}
const url = (rest: string) => `/api/canvases/${canvas.id}${rest}`
const htmlOf = async ({ id }: Frame) => (await answer<Canvas>(owner.get(url('')))).frames.find((f) => f.id === id)!.html

beforeAll(async () => {
  server = await startServer()
  owner = await new Client(server).signUp('large-tokens@test.dev', 'Ada')
  canvas = await answer(owner.post('/api/canvases', { name: 'Tokens' }))
  const ink = { name: '--ink', type: 'color', value: '#111111', themes: { dark: '#eeeeee' } }
  await answer(owner.put(url('/token-themes'), { themes: ['dark'] }))
  await answer(owner.post(url('/tokens'), { tokens: [ink] }))
  const component = (name: string, html: string, css = '') =>
    answer(owner.post(url('/components'), { name, html, css }))
  await component('Tag', '<b class="tag"><span data-doop-prop="label">New</span></b>', '.tag{color:var(--ink)}')
  await component(
    'Cell',
    `<div class="cell">${'<doop-use component="Tag" label="in cell"></doop-use>'.repeat(6)}</div>`,
  )
  frames = []
  for (const [name, body] of Object.entries({ first: cells, second: cells, plain }))
    frames.push(await answer(owner.post(url('/frames'), { name, html: document(name, body) })))
  for (const frame of frames) expect(frame.html.length).toBeGreaterThan(128 * 1024)
  await server.settleWrites()
}, 60_000)

afterAll(() => server?.stop())

it('renames it in every frame, and in the components they use', async () => {
  await answer(owner.put(url('/tokens/--ink'), { newName: '--text' }))
  for (const frame of frames) {
    const html = await htmlOf(frame)
    expect(html).toContain('h1{color:var(--text)}')
    expect(html).not.toContain('--ink')
  }
  const { components } = await answer<Canvas>(owner.get(url('')))
  expect(components!.find(({ name }) => name === 'Tag')!.css).toContain('{color:var(--text)}')
})

it('keeps what is written in a frame while the rename is worked out, and renames there too', async () => {
  const renamed = answer(owner.put(url('/tokens/--text'), { newName: '--body' }))
  const marked = await Promise.all(
    frames.map(({ id }) =>
      answer<{ elementId: string }>(owner.post(`/api/frames/${id}/element-id`, { selector: 'body > h1' })),
    ),
  )
  await renamed
  for (const [at, frame] of frames.entries()) {
    const html = await htmlOf(frame)
    expect(html).toContain(marked[at]!.elementId)
    expect(html).toContain('h1{color:var(--body)}')
  }
})

it('goes on when another token write lands while it is worked out', async () => {
  const [renamed] = await Promise.all([
    answer<{ tokens: { name: string; value: string }[] }>(owner.put(url('/tokens/--body'), { newName: '--copy' })),
    answer(owner.post(url('/tokens'), { tokens: [{ name: '--gap', type: 'spacing', value: '8px' }] })),
  ])
  expect(renamed.tokens.map(({ name }) => name)).toEqual(expect.arrayContaining(['--copy', '--gap']))
  for (const frame of frames) expect(await htmlOf(frame)).toContain('h1{color:var(--copy)}')
})

it('renames a theme and drops another in one write', async () => {
  await answer(owner.put(url('/token-themes'), { themes: ['night'], renames: [{ from: 'dark', to: 'night' }] }))
  const { tokens, tokenThemes } = await answer<Canvas>(owner.get(url('')))
  expect(tokenThemes).toEqual(['night'])
  expect(tokens!.find(({ name }) => name === '--copy')!.themes).toEqual({ night: '#eeeeee' })
})

it('answers that the canvas is gone when it is deleted meanwhile', async () => {
  const renamed = owner.put(url('/tokens/--copy'), { newName: '--late' })
  await answer(owner.delete(url('')))
  expect([200, 404]).toContain((await renamed).status)
})
