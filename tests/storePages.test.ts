import { setImmediate as nextTurn } from 'node:timers/promises'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Canvas, Frame } from '../shared/types.ts'

const rig = vi.hoisted(() => ({
  savedFrames: [] as { id: string; pageId?: string; immediate?: boolean }[],
  /* runs while a page copy is being written, before it lands in memory */
  duringCopy: null as (() => void) | null,
  /* the page list each page copy handed to its durable write */
  copiedLists: [] as string[][],
}))
vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    saveFrame: (frame, immediate) => void rig.savedFrames.push({ id: frame.id, pageId: frame.pageId, immediate }),
    savePageCopy: async (canvas) => {
      rig.copiedLists.push((canvas.pages ?? []).map((page) => page.name))
      rig.duringCopy?.()
    },
  }),
)
import { copyPage, duplicateCanvas } from '../server/canvas/canvasCopies.ts'
import * as settings from '../server/canvas/canvasSettings.ts'
import { store } from '../server/canvas/store.ts'
import { unloadHtml } from '../server/canvas/frames/frameHtml.ts'
import { canvasPages, pageFrames } from '../shared/pages.ts'
import { MAX_GUIDES } from '../shared/guides.ts'

const frame = (id: string, pageId?: string): Frame => ({
  id,
  canvasId: 'c1',
  name: id,
  pageId,
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html: '',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'test',
})

beforeEach(() => {
  for (const canvas of [...store.canvases.values()]) store.deleteCanvas(canvas.id)
  rig.savedFrames = []
  rig.duringCopy = null
  rig.copiedLists = []
})

it('stores the copy of a canvas’s one unsaved page after that page', async () => {
  /* no page list saved yet: the default page is made anew on every read, so the source is
     found in the list by its id, never as the same object */
  const canvas = store.createCanvas('Fresh', 'ada')
  delete canvas.pages
  const [only] = canvasPages(canvas)
  const copy = await copyPage(canvas.id, only!.id, 'alice')
  expect(rig.copiedLists).toEqual([[only!.name, copy!.page.name]])
  expect(copy!.pages.map((page) => page.name)).toEqual([only!.name, copy!.page.name])
})

it('preserves imported coordinates across a rename and ordinary duplication but drops them on a gallery copy', async () => {
  const canvas = store.createCanvas('Imported', 'alice')
  const first = canvasPages(canvas)[0]!
  const figmaSource = { fileKey: 'import-file', pageId: 'source-page' }
  settings.setPages(canvas.id, [{ ...first, figmaSource }])
  settings.setPages(canvas.id, [{ ...first, name: 'Renamed' }])
  const publicCopy = (await duplicateCanvas(canvas.id, 'bob', 'Bob', { community: true }))!
  expect(canvasPages(publicCopy)[0]).toEqual({ id: first.id, name: 'Renamed' })
  expect(canvasPages(canvas)[0]!.figmaSource).toEqual(figmaSource)
  const ordinary = (await duplicateCanvas(canvas.id, 'alice', 'Alice'))!
  expect(canvasPages(ordinary)[0]!.figmaSource).toEqual(figmaSource)
})

it('rehomes a frame whose page no longer exists to the first page on boot', () => {
  /* the frame move was still on the write debounce when the process died,
     but the page's deletion had already landed */
  const canvas: Canvas = {
    id: 'c1',
    name: 'Boot',
    ownerId: 'alice',
    createdAt: 1,
    updatedAt: 1,
    pages: [
      { id: 'c1:page1', name: 'Page 1' },
      { id: 'c1:page2', name: 'Page 2' },
    ],
    frames: [frame('kept', 'c1:page2'), frame('orphan', 'deleted-page'), frame('legacy')],
  }
  store.init([canvas])

  const booted = store.getCanvas('c1')!
  expect(pageFrames(booted, 'c1:page1').map((f) => f.id)).toEqual(['orphan', 'legacy'])
  expect(pageFrames(booted, 'c1:page2').map((f) => f.id)).toEqual(['kept'])
  expect(rig.savedFrames).toEqual([
    { id: 'orphan', pageId: 'c1:page1', immediate: true },
    { id: 'legacy', pageId: 'c1:page1', immediate: true },
  ])
})

it('advances a frame version when multiple writes share the same timestamp', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(100)
  try {
    const canvas = store.createCanvas('Versions', 'alice')
    const frame = store.createFrame(canvas.id, { name: 'Path' }, 'alice')!
    const first = frame.updatedAt
    const second = store.updateFrame(frame.id, { html: '<p>Second</p>' }, 'alice')!.updatedAt
    const third = store.updateFrame(frame.id, { html: '<p>Third</p>' }, 'alice')!.updatedAt
    expect(second).toBeGreaterThan(first)
    expect(third).toBeGreaterThan(second)
  } finally {
    now.mockRestore()
  }
})

it('keeps a page copy within the guide limit when guides are added while it is written', async () => {
  const canvas = store.createCanvas('Guide race', 'alice')
  const [page] = canvasPages(canvas)
  const guide = (id: string, pageId = 'elsewhere') => ({ id, pageId, axis: 'v' as const, at: 0 })
  for (let i = 0; i < 10; i++) settings.setGuide(canvas.id, guide(`copied${i}`, page!.id))
  /* room for the copy's ten when it starts; a teammate fills most of it meanwhile */
  for (let i = 0; i < MAX_GUIDES - 25; i++) settings.setGuide(canvas.id, guide(`filler${i}`))
  rig.duringCopy = () => {
    for (let i = 0; i < 10; i++) settings.setGuide(canvas.id, guide(`late${i}`))
  }
  const copy = await copyPage(canvas.id, page!.id, 'alice')
  expect(copy!.guides).toHaveLength(5)
  expect(store.getCanvas(canvas.id)!.guides).toHaveLength(MAX_GUIDES)
})

it('stores a page renamed while a large page was copied under its new name', async () => {
  const canvas = store.createCanvas('Rename race', 'alice')
  const [page] = canvasPages(canvas)
  settings.setPages(canvas.id, [page!, { id: 'other-page', name: 'Other' }])
  /* copied over several turns of the event loop */
  const html = `<p>${'word '.repeat(20_000)}</p>`
  for (let i = 0; i < 12; i++) store.createFrame(canvas.id, { name: `Large ${i}`, pageId: page!.id, html }, 'alice')
  const copying = copyPage(canvas.id, page!.id, 'alice')
  await nextTurn()
  expect(rig.copiedLists).toEqual([])
  settings.setPages(canvas.id, [page!, { id: 'other-page', name: 'Renamed' }])
  const copy = await copying
  expect(rig.copiedLists).toEqual([[page!.name, copy!.page.name, 'Renamed']])
  expect(copy!.pages.map(({ name }) => name)).toEqual([page!.name, copy!.page.name, 'Renamed'])
  expect(copy!.frames).toHaveLength(12)
})

it('points a copied page’s prototype links and flow start at the copied frames', async () => {
  const canvas = store.createCanvas('Prototype copy', 'alice')
  const [page] = canvasPages(canvas)
  settings.setPages(canvas.id, [page!, { id: 'other-page', name: 'Other' }])
  const other = store.createFrame(canvas.id, { name: 'Elsewhere', pageId: 'other-page' }, 'alice')!
  const target = store.createFrame(canvas.id, { name: 'Target', pageId: page!.id }, 'alice')!
  const multi = JSON.stringify([
    { on: 'click', action: `overlay:${target.id}` },
    { on: 'key:Escape', action: `navigate:${other.id}` },
  ]).replaceAll('"', '&quot;')
  store.createFrame(
    canvas.id,
    {
      name: 'Start',
      pageId: page!.id,
      html: `<a data-doop-on="click" data-doop-action="navigate:${target.id}">Go</a><b data-doop-interactions="${multi}"></b>`,
    },
    'alice',
  )
  settings.setFlowStart(canvas.id, page!.id, target.id)

  const copy = (await copyPage(canvas.id, page!.id, 'alice'))!
  const copiedTarget = copy.frames.find((f) => f.name === 'Target')!
  const copiedStart = copy.frames.find((f) => f.name === 'Start')!
  expect(copy.page.startFrameId).toBe(copiedTarget.id)
  expect(copiedStart.html).toContain(`navigate:${copiedTarget.id}`)
  expect(copiedStart.html).toContain(`overlay:${copiedTarget.id}`)
  /* the link to a frame on another page was not part of the copy */
  expect(copiedStart.html).toContain(`navigate:${other.id}`)
  expect(copiedStart.html).not.toContain(target.id)
})

it('points a copied canvas’s prototype links and flow starts at the copied frames', async () => {
  const canvas = store.createCanvas('Prototype canvas', 'alice')
  const [page] = canvasPages(canvas)
  const target = store.createFrame(canvas.id, { name: 'Target', pageId: page!.id }, 'alice')!
  store.createFrame(
    canvas.id,
    { name: 'Start', pageId: page!.id, html: `<a data-doop-on="click" data-doop-action="overlay:${target.id}">Go</a>` },
    'alice',
  )
  settings.setFlowStart(canvas.id, page!.id, target.id)

  const copy = (await duplicateCanvas(canvas.id, 'bob', 'bob'))!
  const copiedTarget = copy.frames.find((f) => f.name === 'Target')!
  expect(copy.frames.find((f) => f.name === 'Start')!.html).toContain(`overlay:${copiedTarget.id}`)
  expect(canvasPages(copy)[0]!.startFrameId).toBe(copiedTarget.id)
})

it('keeps a page’s background across page-list saves and gives it to copies of the page and the canvas', async () => {
  const canvas = store.createCanvas('Painted', 'alice')
  const [page] = canvasPages(canvas)
  expect(settings.setPageBackground(canvas.id, 'missing', '#1e1e1e')).toBeUndefined()
  expect(settings.setPageBackground(canvas.id, page!.id, '#1e1e1e')).toEqual([{ ...page, background: '#1e1e1e' }])
  /* a rename or reorder never touches the color, whatever the client sends for it */
  const saved = settings.setPages(canvas.id, [
    { id: page!.id, name: 'Renamed', background: '#ffffff' },
    { id: 'second', name: 'Second', background: '#ff0000' },
  ])
  expect(saved!.pages).toEqual([
    { id: page!.id, name: 'Renamed', background: '#1e1e1e' },
    { id: 'second', name: 'Second' },
  ])
  const copy = await copyPage(canvas.id, page!.id, 'alice')
  expect(copy!.page.background).toBe('#1e1e1e')
  const twin = await duplicateCanvas(canvas.id, 'alice', 'alice')
  expect(canvasPages(twin!).map((p) => p.background)).toEqual(['#1e1e1e', '#1e1e1e', undefined])
  expect(settings.setPageBackground(canvas.id, page!.id, null)).toEqual([
    { id: page!.id, name: 'Renamed' },
    { id: copy!.page.id, name: 'Renamed copy', background: '#1e1e1e' },
    { id: 'second', name: 'Second' },
  ])
})

it('serializes legacy preview HTML reads and coalesces repeated dashboard visits', async () => {
  const canvases = ['one', 'two'].map((id) => {
    const banner = { ...frame(id, 'page'), canvasId: id }
    const screen = { ...frame(id + '-screen', 'page'), canvasId: id, width: 800, height: 600 }
    unloadHtml(screen)
    return {
      id,
      name: id,
      createdAt: 1,
      updatedAt: 1,
      pages: [{ id: 'page', name: 'Page' }],
      frames: [banner, screen],
      previewFrameId: banner.id,
    }
  })
  store.init(canvases)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const loads = vi.spyOn(store, 'loadPages').mockImplementation(async (id) => {
    if (id === 'one') await gate
    return store.canvasIfLoaded(id)
  })
  try {
    store.previews.review('one')
    store.previews.review('one')
    store.previews.review('two')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(loads.mock.calls.map(([id]) => id)).toEqual(['one'])
    release()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(loads.mock.calls.map(([id]) => id)).toEqual(['one', 'two'])
  } finally {
    release()
    loads.mockRestore()
  }
})
