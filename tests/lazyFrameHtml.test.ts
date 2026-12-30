import { Piscina } from 'piscina'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'

/* A canvas read into memory keeps its frames but not frame HTML, which
   loads per page (store.loadPages) and is dropped again when the page goes
   idle (store.evictIdle). */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const persist = await import('../server/db/persist.ts')
const frameHtmlRows = await import('../server/db/frameHtmlRows.ts')
const { store } = await import('../server/canvas/store.ts')
const { duplicateCanvas } = await import('../server/canvas/canvasCopies.ts')
const settings = await import('../server/canvas/canvasSettings.ts')
const { renderableFrame } = await import('../server/canvas/frames/unloadedFrames.ts')
const { CanvasLoadConflict } = await import('../server/canvas/canvasLifecycle.ts')
const { inCanvasOrder } = await import('../server/db/writes/commitQueue.ts')
const { FrameHtmlNotLoadedError, htmlLoaded, unloadHtml } = await import('../server/canvas/frames/frameHtml.ts')

const HOUR = 60 * 60_000

beforeEach(() => store.setInUse(() => false))

/** An agent signed in as the canvases' owner. */
async function mcpClient() {
  const { buildMcpServer } = await import('../server/agents/mcp.ts')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const client = new Client({ name: 'cold-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await buildMcpServer('Owner', 'owner').connect(b)
  await client.connect(a)
  return client
}

/** A canvas with two frames written to the database, then booted again:
 *  what the store holds after a restart. */
async function bootedCanvas(name: string) {
  const canvas = store.createCanvas(name, 'owner')
  const first = store.createFrame(canvas.id, { name: 'First', html: '<p>first</p>' }, 'owner')!
  const second = store.createFrame(canvas.id, { name: 'Second', html: '<p>second</p>' }, 'owner')!
  await persist.saveFrameNow(first)
  await persist.saveFrameNow(second)
  store.init([(await persist.readCanvas(canvas.id))!])
  return { canvasId: canvas.id, firstId: first.id, secondId: second.id }
}

it('boots frames without html, which throws until the canvas is loaded', async () => {
  const { canvasId, firstId } = await bootedCanvas('Boot')
  const frame = store.getFrame(firstId)!
  expect(frame.name).toBe('First')
  expect(store.isLoaded(canvasId)).toBe(false)
  expect(() => frame.html).toThrow(FrameHtmlNotLoadedError)

  const [a, b] = await Promise.all([store.load(canvasId), store.load(canvasId)])
  expect(a).toBe(b)
  expect(store.getFrame(firstId)!.html).toBe('<p>first</p>')
  expect(store.isLoaded(canvasId)).toBe(true)
})

it('starts loading a canvas whose html was read too early, so a retry works', async () => {
  const { canvasId, secondId } = await bootedCanvas('Miss')
  expect(() => store.getFrame(secondId)!.html).toThrow(FrameHtmlNotLoadedError)
  await expect.poll(() => store.isLoaded(canvasId)).toBe(true)
  expect(store.getFrame(secondId)!.html).toBe('<p>second</p>')
})

it('keeps html written while the load was in flight instead of the stored copy', async () => {
  const { canvasId, firstId, secondId } = await bootedCanvas('Write first')
  const loading = store.load(canvasId)
  store.getFrame(firstId)!.html = '<p>newer</p>'
  await loading
  expect(store.getFrame(firstId)!.html).toBe('<p>newer</p>')
  expect(store.getFrame(secondId)!.html).toBe('<p>second</p>')
})

it('drops an idle canvas, but not one held, in use or waiting on a commit or a write', async () => {
  const { canvasId, firstId } = await bootedCanvas('Evict')
  await store.load(canvasId)
  const at = (hours: number) => Date.now() + hours * HOUR

  const release = store.hold(canvasId)
  store.evictIdle(HOUR / 2, at(1))
  expect(store.isLoaded(canvasId)).toBe(true)
  release()

  store.setInUse((id) => id === canvasId)
  store.evictIdle(HOUR / 2, at(2))
  expect(store.isLoaded(canvasId)).toBe(true)
  store.setInUse(() => false)

  /* in use restarted the idle wait: the canvas is not idle yet */
  store.evictIdle(HOUR / 2, at(2.25))
  expect(store.isLoaded(canvasId)).toBe(true)

  let stored = () => {}
  const storing = inCanvasOrder([canvasId], () => new Promise<void>((resolve) => (stored = resolve)))
  store.evictIdle(HOUR / 2, at(2.75))
  expect(store.isLoaded(canvasId)).toBe(true)
  await Promise.resolve()
  stored()
  await storing

  store.updateFrame(firstId, { x: 40 }, 'owner') // debounced write pending
  store.evictIdle(HOUR / 2, at(3))
  expect(store.isLoaded(canvasId)).toBe(true)
  await persist.saveFrameNow(store.getFrame(firstId)!)

  store.evictIdle(HOUR / 2, at(4))
  expect(store.isLoaded(canvasId)).toBe(false)
  /* the canvas left memory with its pages, and is read again with what was written */
  expect(store.canvasIfLoaded(canvasId)).toBeUndefined()

  await store.load(canvasId)
  expect(store.getFrame(firstId)!.x).toBe(40)
  expect(store.getFrame(firstId)!.html).toBe('<p>first</p>')
})

it('renders one frame of an unloaded canvas without loading the canvas', async () => {
  const { canvasId, secondId } = await bootedCanvas('Render')
  const frame = await renderableFrame(secondId)
  expect(frame?.html).toBe('<p>second</p>')
  expect(frame?.name).toBe('Second')
  expect(store.isLoaded(canvasId)).toBe(false)
  expect(htmlLoaded(store.getFrame(secondId)!)).toBe(false)
})

it('copies a canvas without reading its frames or the copies into memory', async () => {
  const { canvasId } = await bootedCanvas('Copy source')
  const copy = (await duplicateCanvas(canvasId, 'owner', 'owner'))!
  expect([...store.getCanvas(canvasId)!.frames, ...copy.frames].filter(htmlLoaded)).toEqual([])
  await store.load(copy.id)
  expect(copy.frames.map((frame) => frame.html).sort()).toEqual(['<p>first</p>', '<p>second</p>'])
})

it('copies the edit of a frame that is not stored yet', async () => {
  const { canvasId, firstId, secondId } = await bootedCanvas('Copy unsaved')
  await store.load(canvasId)
  store.updateFrame(firstId, { html: '<p>edited</p>' }, 'owner')
  unloadHtml(store.getFrame(secondId)!)
  const copy = (await duplicateCanvas(canvasId, 'owner', 'owner'))!
  await store.load(copy.id)
  expect(copy.frames.map((frame) => frame.html).sort()).toEqual(['<p>edited</p>', '<p>second</p>'])
})

it('keeps a canvas while a frame write is in flight, and drops it once the write lands', async () => {
  const { canvasId, firstId } = await bootedCanvas('In flight')
  await store.load(canvasId)
  const later = Date.now() + HOUR
  store.getFrame(firstId)!.html = '<p>unsaved</p>'
  const writing = persist.saveFrameNow(store.getFrame(firstId)!)
  store.evictIdle(HOUR / 2, later)
  expect(store.isLoaded(canvasId)).toBe(true)
  await writing
  store.evictIdle(HOUR / 2, later)
  expect(store.isLoaded(canvasId)).toBe(false)
  await store.load(canvasId)
  expect(store.getFrame(firstId)!.html).toBe('<p>unsaved</p>')
})

it('answers compact canvas reads without loading any frame HTML, even for preview clients', async () => {
  const { buildMcpServer } = await import('../server/agents/mcp.ts')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { canvasId, firstId, secondId } = await bootedCanvas('Layout')
  const server = buildMcpServer('Owner', 'owner', 'openai-mcp')
  const client = new Client({ name: 'layout-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  await client.connect(a)
  try {
    for (const view of ['pages', 'layout']) {
      const result = await client.callTool({ name: 'get_canvas', arguments: { canvas_id: canvasId, view } })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toBeUndefined()
      expect(htmlLoaded(store.getFrame(firstId)!)).toBe(false)
      expect(htmlLoaded(store.getFrame(secondId)!)).toBe(false)
    }
  } finally {
    await client.close()
    await server.close()
  }
})

it.each([
  ['get_frame', {}],
  ['get_frame', { expand_components: true }],
  ['list_frame_versions', {}],
  ['edit_frame_html', { old_str: 'first', new_str: 'edited' }],
  ['set_frame_html', { html: '<p>replaced</p><doop-use component="Badge"></doop-use>' }],
  ['append_frame_html', { html_chunk: '<p>streamed</p>', start: true, done: true }],
  ['update_frame', { name: 'Renamed', x: 40 }],
  ['set_frame_approval', { status: 'Approved' }],
])('answers %s %o on a cold canvas without reading its other frames', async (name, args) => {
  const { blankComponent } = await import('../shared/framePipeline.ts')
  const { canvasId, firstId, secondId } = await bootedCanvas('One frame')
  const badge = blankComponent(() => 'cbadge0001', { name: 'Badge', by: 'owner', now: 1 })
  store.getCanvas(canvasId)!.components = [{ ...badge, template: '<b>New</b>' }]
  const agent = await mcpClient()
  const replaces = name === 'set_frame_html' || name === 'append_frame_html'
  const version = replaces ? { version: String(store.getFrame(firstId)!.updatedAt) } : {}
  try {
    const result = await agent.callTool({
      name,
      arguments: { frame_id: firstId, agent_name: 'Tester', ...args, ...version },
    })
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
    /* what the write leaves for later has run too: a read of another frame would load its page */
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(htmlLoaded(store.getFrame(firstId)!)).toBe(true)
    expect(htmlLoaded(store.getFrame(secondId)!)).toBe(false)
  } finally {
    await agent.close()
  }
})

it('creates and updates a component through MCP while unrelated frames stay cold', async () => {
  const { canvasId, firstId, secondId } = await bootedCanvas('Cold components')
  const agent = await mcpClient()
  try {
    for (const [name, input] of [
      ['create_component', { name: 'Label', html: '<b>Old</b>' }],
      ['update_component', { component: 'Label', find: 'Old', replace: 'New' }],
    ] as const) {
      const result = await agent.callTool({ name, arguments: { canvas_id: canvasId, agent_name: 'Tester', ...input } })
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
      expect([firstId, secondId].map((id) => htmlLoaded(store.getFrame(id)!))).toEqual([false, false])
    }
    expect(store.getComponents(canvasId)[0]?.template).toContain('New')
  } finally {
    await agent.close()
  }
})

it('answers get_canvas and the component lists again after a restart without reading a frame', async () => {
  const { blankComponent } = await import('../shared/framePipeline.ts')
  const { canvasId, firstId, secondId } = await bootedCanvas('Described')
  const badge = {
    ...blankComponent(() => 'cbadge0001', { name: 'Badge', by: 'owner', now: 1 }),
    template: '<b>New</b>',
  }
  const calls = [
    ['get_canvas', {}],
    ['list_components', {}],
    ['get_component', { component: 'Badge' }],
  ] as const
  const agent = await mcpClient()
  const answers = async () => {
    const said: unknown[] = []
    for (const [name, args] of calls) {
      const result = await agent.callTool({ name, arguments: { canvas_id: canvasId, ...args } })
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
      said.push(result.content)
    }
    return said
  }
  try {
    store.getCanvas(canvasId)!.components = [badge]
    const first = await answers()
    await persist.settleWrites((id) => store.getFrame(id))
    store.init([(await persist.readCanvas(canvasId))!])
    store.getCanvas(canvasId)!.components = [badge]
    expect(await answers()).toEqual(first)
    expect([firstId, secondId].map((id) => htmlLoaded(store.getFrame(id)!))).toEqual([false, false])
  } finally {
    await agent.close()
  }
})

it('reads the component mains for a frame write, and the whole canvas to delete a frame', async () => {
  const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
  const { onHome, onSecond, main } = await bootedPages('Tool scopes')
  const loaded = () => [onHome, onSecond, main].map((frame) => htmlLoaded(store.getFrame(frame.id)!))
  await withArgsCanvases({ frame_id: onHome.id }, () => expect(loaded()).toEqual([true, false, false]), 'get_frame')
  await withArgsCanvases(
    { frame_id: onHome.id },
    () => expect(loaded()).toEqual([true, false, true]),
    'edit_frame_html',
  )
  await withArgsCanvases({ frame_id: onHome.id }, () => expect(loaded()).toEqual([true, true, true]), 'delete_frame')
})

it('leaves the other mains to the actor for edit_frame_html', async () => {
  const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
  const { setActorCanvas } = await import('../server/canvas/actor/actorCanvasRegistry.ts')
  const { onHome, main } = await bootedPages('Actor edit')
  setActorCanvas(onHome.canvasId, true)
  try {
    await withArgsCanvases(
      { frame_id: onHome.id },
      () => {
        expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(true)
        expect(htmlLoaded(store.getFrame(main.id)!)).toBe(false)
      },
      'edit_frame_html',
    )
  } finally {
    setActorCanvas(onHome.canvasId, false)
  }
})

it('opens only metadata before a paged MCP token preview chooses its window', async () => {
  const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
  const { canvasId, firstId, secondId } = await bootedCanvas('Token previews')
  await withArgsCanvases(
    { canvas_id: canvasId, impact_of: '--ink' },
    async () => {
      expect(htmlLoaded(store.getFrame(firstId)!)).toBe(false)
      await store.loadPages(canvasId, [], [firstId])
      expect(htmlLoaded(store.getFrame(firstId)!)).toBe(true)
      expect(htmlLoaded(store.getFrame(secondId)!)).toBe(false)
    },
    'get_tokens',
  )
})

it('holds only the inspected or guarded MCP target, retaining broad loads for legacy changes', async () => {
  const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
  const { canvasId, firstId, secondId } = await bootedCanvas('Guarded MCP')
  const input = { canvas_id: canvasId, frame_id: firstId }
  const check = () => {
    store.evictIdle(HOUR / 2, Date.now() + HOUR)
    expect(store.getFrame(firstId)!.html).toBe('<p>first</p>')
    expect(htmlLoaded(store.getFrame(secondId)!)).toBe(false)
  }
  await withArgsCanvases({ frame_id: firstId, inspect_instances: {} }, check, 'get_frame')
  await withArgsCanvases({ ...input, instances: [{ property_edit: {} }] }, check, 'update_instances')
  await withArgsCanvases(
    { ...input, instances: [{ props: { text: 'old' } }] },
    () => {
      expect(store.getFrame(secondId)!.html).toBe('<p>second</p>')
    },
    'update_instances',
  )
})

it('holds the canvases a tool call names until the tool returns', async () => {
  const { withArgsCanvases } = await import('../server/agents/toolLoads.ts')
  const { canvasId, firstId } = await bootedCanvas('Tool hold')
  const later = Date.now() + HOUR
  const html = await withArgsCanvases({ frame_id: firstId }, async () => {
    store.evictIdle(HOUR / 2, later)
    return store.getFrame(firstId)!.html
  })
  expect(html).toBe('<p>first</p>')
  store.evictIdle(HOUR / 2, later + HOUR)
  expect(store.isLoaded(canvasId)).toBe(false)
})

it('leaves a canvas unloaded when the resident agent is woken with no work on it', async () => {
  const { onFeedback } = await import('../server/agents/resident.ts')
  const { canvasId } = await bootedCanvas('Nothing queued')
  onFeedback(canvasId)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(store.isLoaded(canvasId)).toBe(false)
})

/** A canvas with a frame on each of two pages (and a component's main on the
 *  second), written to the database and booted again. */
async function bootedPages(name: string) {
  const canvas = store.createCanvas(name, 'owner')
  const home = canvas.pages![0]!
  const second = { id: `${canvas.id}-second`, name: 'Second' }
  settings.setPages(canvas.id, [home, second])
  const onHome = store.createFrame(canvas.id, { name: 'Home', html: '<p>home</p>' }, 'owner')!
  const onSecond = store.createFrame(canvas.id, { name: 'Second', pageId: second.id, html: '<p>2</p>' }, 'owner')!
  const main = store.createFrame(canvas.id, { name: 'Main', pageId: second.id, html: '<p>main</p>' }, 'owner')!
  for (const frame of [onHome, onSecond, main]) await persist.saveFrameNow(frame)
  const stored = () => persist.readCanvas(canvas.id)
  await expect.poll(async () => (await stored())?.pages?.length).toBe(2)
  store.init([(await stored())!])
  store.getCanvas(canvas.id)!.components = [{ id: 'kit', mainFrameId: main.id } as ComponentDef]
  return { canvasId: canvas.id, home: home.id, second: second.id, onHome, onSecond, main }
}

it('loads one page without the others, and the whole canvas only when asked', async () => {
  const { canvasId, home, second, onHome, onSecond } = await bootedPages('Pages')
  await store.loadPages(canvasId, [home])
  expect(store.getFrame(onHome.id)!.html).toBe('<p>home</p>')
  expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  expect(store.isPageLoaded(canvasId, home)).toBe(true)
  expect(store.isPageLoaded(canvasId, second)).toBe(false)
  expect(store.isLoaded(canvasId)).toBe(false)

  await store.load(canvasId)
  expect(store.getFrame(onSecond.id)!.html).toBe('<p>2</p>')
  expect(store.isLoaded(canvasId)).toBe(true)
})

it('loads a frame with its page and the component mains, wherever they are', async () => {
  const { canvasId, onHome, onSecond, main } = await bootedPages('Frame write')
  await store.loadFrame(onHome.id)
  expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(true)
  expect(store.getFrame(main.id)!.html).toBe('<p>main</p>')
  expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  expect(store.isLoaded(canvasId)).toBe(false)
})

it('drops idle pages one by one, never one someone is looking at', async () => {
  const { canvasId, home, second, onHome, onSecond } = await bootedPages('Page evict')
  await store.load(canvasId)
  const at = (hours: number) => Date.now() + hours * HOUR

  store.setInUse((id) => (id === canvasId ? new Set([home]) : false))
  store.evictIdle(HOUR / 2, at(1))
  expect(store.isPageLoaded(canvasId, home)).toBe(true)
  expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  expect(store.stats().pages).toBeGreaterThan(0)

  /* nobody on it any more: the page the room pinned waits its idle time from now */
  store.setInUse(() => false)
  store.evictIdle(HOUR / 2, at(1.25))
  expect(store.isPageLoaded(canvasId, home)).toBe(true)
  store.evictIdle(HOUR / 2, at(2))
  expect(store.isPageLoaded(canvasId, home)).toBe(false)

  await store.loadPages(canvasId, [second])
  expect(store.getFrame(onSecond.id)!.html).toBe('<p>2</p>')
  expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(false)
})

it('keeps only the pages a write works on while it runs, and counts only those as used', async () => {
  const { canvasId, onHome, onSecond } = await bootedPages('Page holds')
  store.getCanvas(canvasId)!.components = []
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    await store.load(canvasId)
    /* a write on the home page, under way through an idle sweep: the other page is not its to keep */
    const writing = store.hold(canvasId, store.framesScope(canvasId, [onHome.id]))
    store.evictIdle(HOUR / 2, start + HOUR)
    writing()
    expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(true)
    expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)

    /* writes on home go on for a while: releasing them never makes the other page recent */
    await store.load(canvasId)
    now.mockReturnValue(start + HOUR)
    store.hold(canvasId, store.framesScope(canvasId, [onHome.id]))()
    store.evictIdle(HOUR / 2, start + HOUR + HOUR / 4)
    expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(true)
    expect(htmlLoaded(store.getFrame(onSecond.id)!)).toBe(false)
  } finally {
    now.mockRestore()
  }
})

it('previews a canvas by a thumbnail picked on a page it has not read, and reads what a reset needs', async () => {
  const { canvasId, second, onHome, onSecond } = await bootedPages('Preview pick')
  await store.loadPages(canvasId, [second])
  expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(false)

  settings.setThumbnail(canvasId, onSecond.id)
  expect(store.getCanvas(canvasId)!.previewFrameId).toBe(onSecond.id)
  expect(htmlLoaded(store.getFrame(onHome.id)!)).toBe(false)

  /* back to the default, the first page's first frame: that frame is read to tell it from a shape */
  settings.setThumbnail(canvasId, null)
  await expect.poll(() => store.getCanvas(canvasId)!.previewFrameId).toBe(onHome.id)
})

it('keeps html written while the row of its frame was being read', async () => {
  const { canvasId, firstId, secondId } = await bootedCanvas('Write during the read')
  const { loadFrameHtml } = frameHtmlRows
  const read = vi.spyOn(frameHtmlRows, 'loadFrameHtml').mockImplementationOnce(async (ids) => {
    const stored = await loadFrameHtml(ids)
    store.getFrame(firstId)!.html = '<p>newer</p>'
    return stored
  })
  try {
    await store.load(canvasId)
    expect(store.getFrame(firstId)!.html).toBe('<p>newer</p>')
    expect(store.getFrame(secondId)!.html).toBe('<p>second</p>')
  } finally {
    read.mockRestore()
  }
})

it('shares a failed page read and releases both load holds so the next read can retry', async () => {
  const { canvasId, firstId } = await bootedCanvas('Read retry')
  const read = vi.spyOn(frameHtmlRows, 'loadFrameHtml').mockRejectedValueOnce(new Error('read interrupted'))
  try {
    const results = await Promise.allSettled([store.load(canvasId), store.load(canvasId)])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(read).toHaveBeenCalledOnce()
    expect(store.isBusy(canvasId)).toBe(false)
    await store.load(canvasId)
    expect(read).toHaveBeenCalledTimes(2)
    expect(store.getFrame(firstId)?.html).toBe('<p>first</p>')
  } finally {
    read.mockRestore()
  }
})

it('restores page tracking when a canvas deletion rolls back', async () => {
  const { transaction } = await import('../server/db/writes/journal.ts')
  const { canvasId } = await bootedCanvas('Rollback')
  await store.load(canvasId)
  expect(() =>
    transaction(() => {
      store.deleteCanvas(canvasId)
      throw new Error('rollback')
    }),
  ).toThrow('rollback')
  expect(store.isLoaded(canvasId)).toBe(true)
  expect(store.isBusy(canvasId)).toBe(true)
  store.evictIdle(HOUR, Date.now() + HOUR * 2)
  expect(store.isLoaded(canvasId)).toBe(false)
})

it('discards cold worker results after a component replacement or a direct frame edit', async () => {
  const { canvasId, firstId, secondId } = await bootedCanvas('Cold load')
  const { blankComponent } = await import('../shared/framePipeline.ts')
  const def = {
    ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
    rev: 1,
    template: '<button data-doop-part="root">Before</button>',
  }
  const defs = [def]
  store.getCanvas(canvasId)!.components = defs
  const source = '<doop-use component="cbutton001" id="abc123"></doop-use>'
  const load = vi.spyOn(frameHtmlRows, 'loadFrameHtml').mockResolvedValue(
    new Map([
      [firstId, source],
      [secondId, source],
    ]),
  )
  const run = vi.spyOn(Piscina.prototype, 'run')
  try {
    run.mockImplementationOnce(async () => {
      defs[0] = { ...def, rev: 2, template: def.template.replace('Before', 'After') }
      return { view: 'stale component', verified: null }
    })
    await store.loadPages(canvasId, [], [firstId])
    expect(run).toHaveBeenCalledTimes(2)
    expect(store.getFrame(firstId)!.html).toContain('>After</button>')

    run.mockImplementationOnce(async () => {
      store.getFrame(secondId)!.html = 'direct edit'
      return { view: 'stale frame', verified: null }
    })
    await store.loadPages(canvasId, [], [secondId])
    expect(store.getFrame(secondId)!.html).toBe('direct edit')
  } finally {
    run.mockRestore()
    load.mockRestore()
  }
})

it('keeps verified references resident across metadata, eviction, definition replacement and rollback', async () => {
  const { canvasId, firstId, secondId } = await bootedCanvas('Resident references')
  const { blankComponent } = await import('../shared/framePipeline.ts')
  const { transaction } = await import('../server/db/writes/journal.ts')
  const { residentSource, carriesHtml, frameMeta } = await import('../server/canvas/frames/frameHtml.ts')
  const def = {
    ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
    rev: 4,
    template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
    props: [{ name: 'label', type: 'text' as const }],
  }
  const defs = [def]
  store.getCanvas(canvasId)!.components = defs
  const source = '<p data-note="🦀">Before</p><doop-use component="cbutton001" id="abc123"></doop-use>'
  const legacy = source + '<div data-doop-component="cbutton001">Main</div>'
  const load = vi.spyOn(frameHtmlRows, 'loadFrameHtml').mockResolvedValue(
    new Map([
      [firstId, source],
      [secondId, legacy],
    ]),
  )
  try {
    await store.load(canvasId)
    const first = store.getFrame(firstId)!
    const second = store.getFrame(secondId)!
    expect(residentSource(first)).toBe(source)
    expect(htmlLoaded(first)).toBe(true)
    expect(carriesHtml(first)).toBe(true)
    expect(frameMeta(first)).not.toHaveProperty('html')
    expect(residentSource(second)).toBeUndefined()
    expect(second.html).toContain('Main')
    defs[0] = { ...def, rev: 5, template: def.template.replace('Buy', 'New') }
    const prior = first.html
    expect(prior).toContain('>Buy</button>')
    expect({ ...first }.html).toBe(prior)
    expect(() =>
      transaction(() => {
        store.updateFrame(firstId, { html: 'Other' }, 'owner')
        expect(residentSource(first)).toBeUndefined()
        throw new Error('rollback')
      }),
    ).toThrow('rollback')
    expect(residentSource(first)).toBe(source)
    expect(first.html).toBe(prior)
    expect(() =>
      transaction(() => {
        store.rerenderFrame(firstId, 'changed')
        throw new Error('rollback')
      }),
    ).toThrow('rollback')
    expect(residentSource(first)).toBe(source)
    expect(first.html).toBe(prior)
    store.evictIdle(HOUR, Date.now() + 2 * HOUR)
    expect(htmlLoaded(first)).toBe(false)
    expect(residentSource(first)).toBeUndefined()
    const reopened = (await store.open(canvasId))!
    reopened.components = defs
    await store.load(canvasId)
    const current = store.getFrame(firstId)!
    expect(current.html).toContain('>New</button>')
    expect(residentSource(current)).toBe(source)
    current.html = 'Direct replacement'
    expect(residentSource(current)).toBeUndefined()
    expect(current.html).toBe('Direct replacement')
  } finally {
    load.mockRestore()
  }
})

it('counts verified document lengths without rendering resident views', async () => {
  const { canvasId, firstId } = await bootedCanvas('Memory counters')
  const { setResidentSource } = await import('../server/canvas/frames/frameHtml.ts')
  const { restingHtml } = await import('../shared/frameRest.ts')
  await store.load(canvasId)
  const frame = store.getFrame(firstId)!
  const before = store.stats().byStore.postgres.htmlChars - frame.html.length
  const render = vi.fn(() => '🦀')
  setResidentSource(frame, restingHtml('🦀', []), render, 2)
  expect(store.stats().byStore.postgres.htmlChars).toBe(before + 2)
  expect(render).not.toHaveBeenCalled()
  expect(frame.html).toBe('🦀')
  expect(render).toHaveBeenCalledOnce()
})

it('reads a warm canvas overview and preview beyond the render cache without expanding frames', async () => {
  const { canvasId, firstId } = await bootedCanvas('Overview')
  const { canvasOverview } = await import('../server/agents/canvasOverview.ts')
  const { previewOf } = await import('../server/agents/chatgptApp.ts')
  const { syncedFrameCount } = await import('../server/imports/ingest.ts')
  const { retainCompactRead } = await import('../server/canvas/frames/compactResident.ts')
  const { residentSource } = await import('../server/canvas/frames/frameHtml.ts')
  const { onOperation } = await import('../server/canvas/workBudget.ts')
  const { blankComponent } = await import('../shared/framePipeline.ts')
  const { wakingHtml } = await import('../shared/frameWake.ts')
  await store.load(canvasId)
  const canvas = store.getCanvas(canvasId)!
  const base = store.getFrame(firstId)!
  const defs = [
    {
      ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
      rev: 1,
      template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
      props: [{ name: 'label', type: 'text' as const }],
    },
  ]
  canvas.components = defs
  // The token supplies the palette, so the overview has no reason to inspect authored CSS.
  canvas.tokens = [{ name: '--brand', type: 'color', value: '#abc', order: 0, updatedAt: 1, updatedBy: 'Ada' }]
  canvas.frames = Array.from({ length: 257 }, (_, i) => {
    const marker = i === 0 ? '<meta name="doop-sync-page" content="key%2Fpage">' : ''
    const source = marker + '<p>🦀</p><doop-use component="cbutton001" id="abc123"></doop-use>'
    const id = 'view-' + i
    const frame = { ...base, id, html: wakingHtml(source, defs, id) }
    retainCompactRead(frame, source, frame.html, defs)
    expect(residentSource(frame)).toBe(source)
    return frame
  })
  const read = async () => {
    const overview = await canvasOverview(canvas, {}, 'mcp')
    if (!overview.ok) throw new Error(overview.error)
    return { data: overview.data, preview: previewOf(canvas, overview.shown) }
  }
  const first = await read()
  let expansions = 0
  const stop = onOperation({
    begin(op) {
      if (op.name.startsWith('expand resident frame')) expansions++
    },
    end() {},
  })
  try {
    expect(await read()).toEqual(first)
    expect(syncedFrameCount(canvas, 'key')).toBe(1)
    expect(expansions).toBe(0)
  } finally {
    stop()
  }
  canvas.frames[0]!.html = '   '
  expect(syncedFrameCount(canvas, 'key')).toBe(0)
  expect((await read()).preview.frames[0]?.empty).toBe(true)
})

describe('component edits during a cold load', () => {
  afterEach(() => vi.restoreAllMocks())

  const source = '<doop-use component="cbutton001" id="abc123"></doop-use>'

  async function coldButton(stored = source) {
    const { canvasId, firstId } = await bootedCanvas('Concurrent component edits')
    const { blankComponent } = await import('../shared/framePipeline.ts')
    const button = {
      ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
      rev: 1,
      template: '<button data-doop-part="root">Save</button>',
    }
    const other = { ...button, id: 'cother0001', name: 'Cancel', template: button.template.replace('Save', 'Cancel') }
    const defs = [button, other]
    store.getCanvas(canvasId)!.components = defs
    const load = vi.spyOn(frameHtmlRows, 'loadFrameHtml').mockResolvedValue(new Map([[firstId, stored]]))
    return { button, other, defs, load, canvasId, firstId, read: () => store.loadPages(canvasId, [], [firstId]) }
  }

  // Dispatch to the real worker, then edit while it holds its own snapshot.
  function duringRead(edit: (turn: number) => void) {
    let turn = 0
    const dispatch = Piscina.prototype.run
    return vi.spyOn(Piscina.prototype, 'run').mockImplementation(function (this: Piscina, input, options) {
      const result = dispatch.call(this, input, options)
      edit(++turn)
      return result
    })
  }

  it('keeps a cold frame readable while an unrelated component changes on every turn', async () => {
    const { defs, other, load, canvasId, firstId, read } = await coldButton()
    const run = duringRead((turn) => {
      defs[1] = { ...other, rev: turn + 1, template: other.template.replace('Cancel', 'Cancel ' + turn) }
    })
    const canvas = await read()
    expect(canvas?.id).toBe(canvasId)
    expect(store.getFrame(firstId)!.html).toContain('>Save</button>')
    expect(run).toHaveBeenCalledOnce()
    expect(load).toHaveBeenCalledOnce()
  })

  it('maps a large frame to the components it rendered when another is put before them meanwhile', async () => {
    const { frameMapOf } = await import('../server/canvas/frames/frameMaps.ts')
    const { WORKER_THRESHOLD } = await import('../server/canvas/frames/frameThread.ts')
    const { button, other, defs, firstId, read } = await coldButton(source + `<p>${'x'.repeat(WORKER_THRESHOLD)}</p>`)
    const run = duringRead(() => defs.unshift({ ...other, id: 'cfirst0001', name: 'First' }))
    await read()
    expect(run).toHaveBeenCalledOnce()
    const frame = store.getFrame(firstId)!
    expect(frame.html).toContain('>Save</button>')
    expect(frameMapOf(frame)?.defs).toEqual([button])
    expect(frameMapOf(frame)!.defs[0]).toBe(button)
  })

  it('rechecks a missing nested name and then its new winner on the last pass', async () => {
    const { button, other, defs, firstId, read } = await coldButton()
    defs[0] = {
      ...button,
      template: '<div data-doop-part="root"><doop-use component="Label" data-doop-part="label"></doop-use></div>',
    }
    const run = duringRead((turn) => {
      if (turn === 1) defs.push({ ...other, id: 'clabel0001', name: 'Label' })
      if (turn === 2) defs[1] = { ...other, name: 'label', template: button.template }
    })
    await read()
    expect(run).toHaveBeenCalledTimes(3)
    expect(store.getFrame(firstId)!.html).toContain('>Save</button>')
  })

  it('notices when an already written-out instance now needs a kept revision', async () => {
    const { wakingHtml } = await import('../shared/frameWake.ts')
    const { bumpRevision } = await import('../server/canvas/components/components.ts')
    const { button, other, defs, firstId, load, read } = await coldButton()
    const written = wakingHtml(source.replace(button.id, other.id).replace('abc123', 'def456'), defs, firstId)
    load.mockResolvedValue(new Map([[firstId, source + written]]))
    const save = vi.spyOn(persist, 'saveFrame').mockImplementation(() => {})
    const run = duringRead((turn) => {
      if (turn === 1) defs[1] = { ...bumpRevision(other, 'Ada'), template: other.template.replace('Cancel', 'Back') }
    })
    await read()
    expect(run).toHaveBeenCalledTimes(2)
    expect(store.getFrame(firstId)!.html).toContain('>Back</button>')
    expect(save).toHaveBeenCalledOnce()
  })

  it('rejects shared loads after three stale reads and lets the next read retry', async () => {
    const { button, defs, canvasId, firstId, read } = await coldButton()
    const run = duringRead((turn) => {
      defs[0] = { ...button, rev: turn + 1, template: button.template.replace('Save', 'Save ' + turn) }
    })
    await Promise.all([
      expect(read()).rejects.toBeInstanceOf(CanvasLoadConflict),
      expect(read()).rejects.toBeInstanceOf(CanvasLoadConflict),
    ])
    expect(run).toHaveBeenCalledTimes(3)
    expect(htmlLoaded(store.getFrame(firstId)!)).toBe(false)
    expect(store.isBusy(canvasId)).toBe(false)
    run.mockRestore()
    await read()
    expect(store.getFrame(firstId)!.html).toContain('>Save 3</button>')
  })

  it('falls back to the whole snapshot if a lookup exceeds the worker reply bound', async () => {
    const name = 'Button'.repeat(30)
    const { button, other, defs, firstId, read } = await coldButton(source.replace('cbutton001', name))
    defs[0] = { ...button, name }
    const run = duringRead((turn) => {
      if (turn === 1) defs[1] = { ...other, rev: 2 }
    })
    await read()
    expect(run).toHaveBeenCalledTimes(2)
    expect(store.getFrame(firstId)!.html).toContain('>Save</button>')
  })
})
