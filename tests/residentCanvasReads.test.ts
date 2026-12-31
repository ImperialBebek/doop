import { expectText } from './support/expectText.ts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/* The reads only look; the writes these tests make are stubbed out of the database. */
/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { execTool, newRunState } = await import('../server/agents/resident.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

/* A run on Kevin's canvas reads Ana's canvases: the one she shared by link, and the one she did not. */
const KEVIN = 'kevin'
const ANA = 'ana'
const brandHtml = '<!doctype html><html><body><h1 style="color:#0177d3">Ana brand</h1></body></html>'
const workHtml = '<!doctype html><html><body>work</body></html>'

const actor = () => actions.resolveActor({ name: roleName(DEFAULT_ROLE_ID), kind: 'agent' })
const person = (name: string) => actions.resolveActor({ name, kind: 'user' })

let workId: string
let sharedId: string
let sharedFrameId: string
let privateId: string
let privateFrameId: string

type RunOverrides = Parameters<typeof newRunState>[0]

async function call(name: string, input: Record<string, unknown>, state: RunOverrides = { requesterId: KEVIN }) {
  const result = await execTool({ type: 'tool_use', id: 't1', name, input }, workId, actor(), newRunState(state))
  return { error: result.is_error === true, text: expectText(result.content) }
}

beforeEach(async () => {
  actions.wire(
    () => {},
    () => {},
  )
  workId = store.createCanvas('Work', KEVIN).id
  actions.createFrame(workId, { name: 'Home', width: 390, height: 844, html: workHtml, x: 0, y: 0 }, person('Kevin'))
  sharedId = store.createCanvas('Ana brand', ANA).id
  sharedFrameId = actions.createFrame(
    sharedId,
    { name: 'Brand hero', width: 1200, height: 630, html: brandHtml, x: 0, y: 0 },
    person('Ana'),
  )!.id
  store.getCanvas(sharedId)!.linkAccess = 'view'
  privateId = store.createCanvas('Ana private', ANA).id
  privateFrameId = actions.createFrame(
    privateId,
    { name: 'Secret', width: 390, height: 844, html: brandHtml, x: 0, y: 0 },
    person('Ana'),
  )!.id
  /* each canvas's tokens, made by a run on it */
  await execTool(
    {
      type: 'tool_use',
      id: 'seed',
      name: 'create_tokens',
      input: { tokens: [{ name: '--color-brand', type: 'color', value: '#0177d3' }] },
    },
    sharedId,
    actor(),
    newRunState({ requesterId: ANA }),
  )
})

describe('the Doop Agent reads another canvas', () => {
  it('searches non-demo frames by name and page and preserves their canvas-wide numbers across pages of results', async () => {
    const canvas = store.getCanvas(workId)!
    const original = canvas.frames[0]!
    canvas.frames.push(
      { ...original, id: 'demo', demo: true, name: 'Sheet demo' },
      { ...original, id: 'elsewhere', pageId: 'other', name: 'Sheet elsewhere' },
      { ...original, id: 'one', pageId: 'p', name: 'Sheet One' },
      { ...original, id: 'two', pageId: 'p', name: 'Sheet Two' },
    )
    const args = { query: 'SHEET', page_id: 'p', limit: 1 }
    const first = JSON.parse((await call('list_frames', args)).text)
    expect(first).toEqual({ frames: [{ number: 3, id: 'one', name: 'Sheet One', pageId: 'p' }], next_offset: 1 })
    expect(JSON.parse((await call('list_frames', { ...args, offset: first.next_offset })).text)).toEqual({
      frames: [{ number: 4, id: 'two', name: 'Sheet Two', pageId: 'p' }],
      next_offset: null,
    })
    expect((await call('list_frames', { limit: 51 })).error).toBe(true)
    expect((await call('get_frame_images', { frame_id: privateFrameId })).error).toBe(true)
  })

  it('reads sections only on accessible references and keeps edits on the work canvas', async () => {
    const page = store.getCanvas(sharedId)!.pages![0]!
    page.sections = [{ id: 'flow', name: 'Brand', x: 0, y: 0, width: 1300, height: 730 }]
    const read = await call('list_sections', { canvas_id: sharedId })
    expect(JSON.parse(read.text)).toMatchObject({ sections: [{ id: 'flow', frame_ids: [sharedFrameId] }] })
    expect((await call('list_sections', { canvas_id: privateId })).error).toBe(true)
    expect((await call('delete_section', { canvas_id: sharedId, section_id: 'flow' })).error).toBe(true)
    expect(await call('list_sections', { canvas_id: sharedId })).toEqual(read)
  })

  it('reads its own canvas when no canvas_id is given', async () => {
    const own = await call('get_canvas', {})
    expect(own.error).toBe(false)
    expect(JSON.parse(own.text)).toMatchObject({ id: workId, name: 'Work' })
  })

  it('reads a canvas the person who asked can view by its link', async () => {
    const overview = await call('get_canvas', { canvas_id: sharedId })
    expect(overview.error).toBe(false)
    expect(JSON.parse(overview.text)).toMatchObject({
      id: sharedId,
      name: 'Ana brand',
      frames: [{ id: sharedFrameId, name: 'Brand hero' }],
    })
    const tokens = await call('get_tokens', { canvas_id: sharedId })
    expect(tokens.text).toContain('--color-brand')
    const html = await call('get_frame_html', { frame_id: sharedFrameId })
    expect(html.error).toBe(false)
    expect(html.text).toContain('Ana brand')
  })

  it('is told to match that canvas, not to design with its tokens', async () => {
    const elsewhere = JSON.parse((await call('get_canvas', { canvas_id: sharedId })).text) as { note: string }
    expect(elsewhere.note).toContain('You are reading this canvas as a reference')
    expect(elsewhere.note).not.toContain('use one by writing var(--name)')
    expect(elsewhere.note).not.toContain('create_tokens before')
    /* its own canvas is the one it designs on */
    const own = JSON.parse((await call('get_canvas', {})).text) as { note: string }
    expect(own.note).not.toContain('as a reference')
  })

  it('looks at a frame on that canvas', async () => {
    /* a text-only model skips the render: what this checks is that the frame is reached */
    const shot = await call('screenshot_frame', { frame_id: sharedFrameId }, { requesterId: KEVIN, vision: false })
    expect(shot.error).toBe(false)
    expect(shot.text).toContain('Brand hero')
  })

  it('refuses a canvas the person who asked cannot view', async () => {
    const overview = await call('get_canvas', { canvas_id: privateId })
    expect(overview).toEqual({
      error: true,
      text: `no canvas with id ${privateId} that the person you work for can view`,
    })
    expect((await call('get_tokens', { canvas_id: privateId })).error).toBe(true)
    /* a frame out of reach answers as a missing one does */
    const missing = await call('get_frame_html', { frame_id: 'nope' })
    expect(await call('get_frame_html', { frame_id: privateFrameId })).toEqual(missing)
    expect(missing.error).toBe(true)
  })

  it('reads as the account an automation is billed to, and as nobody without one', async () => {
    const asPayer = await call('get_canvas', { canvas_id: privateId }, { payerId: ANA })
    expect(asPayer.error).toBe(false)
    expect(JSON.parse(asPayer.text)).toMatchObject({ id: privateId })
    expect((await call('get_canvas', { canvas_id: sharedId }, {})).error).toBe(true)
  })

  it('lists ruler guides on get_canvas views and frame reads without emitting empty keys', async () => {
    const canvas = store.getCanvas(workId)!
    const frame = canvas.frames[0]!
    const page1 = canvas.pages?.[0]?.id ?? `${workId}:page1`
    const page2 = 'page-two'
    canvas.pages = [
      { id: page1, name: 'Page 1' },
      { id: page2, name: 'Page 2' },
    ]
    frame.pageId = page1
    frame.x = 100
    frame.y = 50
    frame.width = 390
    frame.height = 844

    const plainFull = JSON.parse((await call('get_canvas', {})).text) as Record<string, unknown>
    expect('rulerGuides' in plainFull).toBe(false)
    expect('rulerGuides' in (plainFull.frames as Record<string, unknown>[])[0]!).toBe(false)

    const plainLayout = JSON.parse((await call('get_canvas', { view: 'layout' })).text) as Record<string, unknown>
    expect('rulerGuides' in plainLayout).toBe(false)
    expect('rulerGuides' in (plainLayout.frames as Record<string, unknown>[])[0]!).toBe(false)

    canvas.guides = [
      { id: 'fg-v', pageId: page2, axis: 'v', at: 48, frameId: frame.id },
      { id: 'cg-h-cross', pageId: page1, axis: 'h', at: 90 },
      { id: 'cg-v-miss', pageId: page1, axis: 'v', at: 900 },
      { id: 'cg-p2', pageId: page2, axis: 'v', at: 200 },
    ]

    const full = JSON.parse((await call('get_canvas', {})).text) as {
      rulerGuides?: unknown[]
      frames: Array<{ id: string; rulerGuides?: unknown[] }>
    }
    expect(full.rulerGuides).toEqual([
      { y: 90, pageId: page1 },
      { x: 900, pageId: page1 },
      { x: 200, pageId: page2 },
    ])
    expect(full.frames[0]!.rulerGuides).toEqual([{ x: 48 }])

    const fullPage1 = JSON.parse((await call('get_canvas', { page_id: page1 })).text) as {
      rulerGuides?: unknown[]
      frames: Array<{ id: string; rulerGuides?: unknown[] }>
    }
    expect(fullPage1.rulerGuides).toEqual([
      { y: 90, pageId: page1 },
      { x: 900, pageId: page1 },
    ])
    expect(fullPage1.frames[0]!.rulerGuides).toEqual([{ x: 48 }])

    const layout = JSON.parse((await call('get_canvas', { view: 'layout', page_id: page1 })).text) as {
      rulerGuides?: unknown[]
      frames: Array<{ id: string; rulerGuides?: unknown[] }>
    }
    expect(layout.rulerGuides).toEqual([
      { y: 90, pageId: page1 },
      { x: 900, pageId: page1 },
    ])
    expect(layout.frames[0]!.rulerGuides).toEqual([{ x: 48 }])

    const pages = JSON.parse((await call('get_canvas', { view: 'pages' })).text) as Record<string, unknown>
    expect('rulerGuides' in pages).toBe(false)

    const htmlFull = await call('get_frame_html', { frame_id: frame.id })
    expect(htmlFull.error).toBe(false)
    expect(htmlFull.text).toContain('[{"x":48},{"y":40,"canvas":true}]')

    const htmlQuery = await call('get_frame_html', { frame_id: frame.id, query: 'work' })
    expect(htmlQuery.error).toBe(false)
    expect(htmlQuery.text).toContain('[{"x":48},{"y":40,"canvas":true}]')
  })

  it('omits out-of-bounds and rotated frame guides from agent reads', async () => {
    const canvas = store.getCanvas(workId)!
    const frame = canvas.frames[0]!
    const page1 = canvas.pages?.[0]?.id ?? `${workId}:page1`
    frame.pageId = page1
    frame.x = 100
    frame.y = 50
    frame.width = 200
    frame.height = 300
    canvas.guides = [{ id: 'fg-oob', pageId: page1, axis: 'v', at: 250, frameId: frame.id }]

    const oobCanvas = JSON.parse((await call('get_canvas', {})).text) as {
      frames: Array<Record<string, unknown>>
    }
    expect('rulerGuides' in oobCanvas.frames[0]!).toBe(false)
    const oobHtml = await call('get_frame_html', { frame_id: frame.id })
    expect(oobHtml.text).not.toContain('Ruler guides:')

    canvas.guides = [{ id: 'fg-in', pageId: page1, axis: 'v', at: 48, frameId: frame.id }]
    frame.rotation = 15
    const rotatedCanvas = JSON.parse((await call('get_canvas', {})).text) as {
      frames: Array<Record<string, unknown>>
    }
    expect('rulerGuides' in rotatedCanvas.frames[0]!).toBe(false)
    const rotatedHtml = await call('get_frame_html', { frame_id: frame.id })
    expect(rotatedHtml.text).not.toContain('Ruler guides:')
  })

  it('never writes to the other canvas', async () => {
    const edit = await call('edit_frame_html', { frame_id: sharedFrameId, old_str: 'Ana brand', new_str: 'Kevin' })
    expect(edit.error).toBe(true)
    expect(store.getFrame(sharedFrameId)!.html).toContain('Ana brand')
    /* a write handed a canvas_id ignores it: the token lands on the run's own canvas */
    const created = await call('create_tokens', {
      canvas_id: sharedId,
      tokens: [{ name: '--color-ink', type: 'color', value: '#111111' }],
    })
    expect(created.error).toBe(false)
    expect(store.getTokens(workId).map((t) => t.name)).toEqual(['--color-ink'])
    expect(store.getTokens(sharedId).map((t) => t.name)).toEqual(['--color-brand'])
  })
})
