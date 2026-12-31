// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyHandoff, handoffDesigns, sectionHandoff } from '../shared/sectionHandoff'
import { translateSection } from '../shared/sectionGeometry'
import type { CanvasSection, Frame } from '../shared/types'
import { copyProperties } from '../src/lib/actions/edits'
import { actionById, isEnabled, runAction, setActionHost, type ActionHost } from '../src/lib/actions/registry'
import * as bridge from '../src/lib/frameBridge'
import { api, ApiError } from '../src/lib/api'
import { editorSession, openEditorSession } from '../src/lib/editorSession'
import { settleSaves } from '../src/lib/editorMutation'
import { saveElement } from '../src/lib/elementSaves'
import { takeTurn } from '../src/lib/saveTurns'
import { resourcesOf } from '../src/lib/frameCompose'
import { saveSectionHandoff } from '../src/lib/sectionHandoff'
import { undo } from '../src/lib/history'
import { savePages } from '../src/lib/pageEdits'
import {
  beginSectionPreview,
  editSections,
  pageSections,
  rejoinWithSections,
  withPendingSections,
} from '../src/lib/sectionEdits'
import { contentsOf, wrapInSection } from '../src/lib/sections'
import { useStore } from '../src/lib/store'
import { expectText } from './support/expectText'

const SHOP = { id: 'outer', name: 'Shop', x: 0, y: 0, width: 800, height: 600 }
const CART = { ...SHOP, id: 'inner', name: 'Cart', width: 300, height: 300 }
const SCREEN: Frame = {
  id: 'f',
  name: 'Cart',
  canvasId: 'c',
  x: 20,
  y: 60,
  width: 100,
  height: 200,
  html: '',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Tester',
}
const PAGE = { id: 'p', name: 'App', sections: [SHOP] }
const HANDOFF = {
  sectionId: CART.id,
  status: 'completed' as const,
  approvedBy: 'Sam',
  approvedAt: 4,
  approvedByUserId: 's',
  snapshot: 'new',
}
const live = useStore.getState

function load(sections: CanvasSection[], frames = [SCREEN]) {
  live().setCanvas({ id: 'c', name: 'Mobile', pages: [{ ...PAGE, sections }], frames, createdAt: 1, updatedAt: 1 })
}
beforeEach(() => {
  openEditorSession('c')
  load([SHOP])
})
afterEach(() => {
  setActionHost(null)
  localStorage.removeItem('doop:style-clip')
  vi.restoreAllMocks()
})

it('moves nested sections and hidden screens, leaving locked, partially enclosed and rotated-out screens behind', () => {
  load(
    [SHOP, CART],
    [
      SCREEN,
      { ...SCREEN, id: 'hidden', hidden: true },
      { ...SCREEN, id: 'locked', locked: true },
      { ...SCREEN, id: 'partial', x: -1 },
      { ...SCREEN, id: 'turned', rotation: 90 },
    ],
  )
  const move = translateSection(contentsOf(SHOP), 100, 40)
  expect(move.changes.map(({ after }) => after?.id)).toEqual(['outer', 'inner'])
  expect(move.frames.map((m) => m.id)).toEqual(['f', 'hidden'])
})

it('undoes a new wrapper and its expanded ancestors together without moving frames', async () => {
  load([SHOP, CART])
  vi.spyOn(api, 'setSections').mockResolvedValue([])
  wrapInSection([SCREEN.id])
  await settleSaves(editorSession())
  const [shop, cart, wrapper] = pageSections(live())!
  expect(contentsOf(wrapper!).parent).toBe(cart)
  expect(contentsOf(cart!).parent).toBe(shop)
  expect(contentsOf(wrapper!).frames).toEqual([SCREEN])
  await undo()
  expect(pageSections(live())).toEqual([SHOP, CART])
  expect(live().canvas?.frames).toEqual([SCREEN])
})

it('keeps the smallest enclosing section and its paint-order tie break across undo', async () => {
  const other = { ...CART, id: 'other', x: 10 }
  const sections = [CART, other, { ...SHOP, x: 15 }]
  load(sections)
  expect(contentsOf(CART).frames).toEqual([])
  expect(contentsOf(other).frames).toEqual([SCREEN])
  expect(contentsOf(sections[2]!).frames).toEqual([])
  vi.spyOn(api, 'setSections').mockResolvedValue([])
  editSections([{ before: CART, after: null }])
  await undo()
  expect(contentsOf(other).frames).toEqual([SCREEN])
})

function nudge() {
  const section = pageSections(live())![0]!
  const move = translateSection(contentsOf(section), 10, 0)
  editSections(move.changes, move.frames)
}

it('reapplies rapid nudges over an earlier page broadcast without losing a peer’s rename', async () => {
  vi.spyOn(api, 'setSections').mockResolvedValue([])
  nudge()
  nudge()
  live().upsertFrame({ ...SCREEN, name: 'Basket', updatedAt: 2 })
  live().setPages(withPendingSections([{ ...PAGE, name: 'Checkout', sections: [{ ...SHOP, x: 10 }] }]))
  await settleSaves(editorSession())
  expect(live().canvas?.pages?.[0]).toMatchObject({ name: 'Checkout', sections: [{ x: 20 }] })
  expect(live().canvas?.frames[0]).toMatchObject({ x: 40, name: 'Basket' })
})

it('lets an earlier element fallback finish before a document queued behind a section move', async () => {
  const writes: string[] = []
  const frame = { ...SCREEN, html: '<p>Earlier</p>' }
  load([SHOP], [frame])
  vi.spyOn(api, 'setSections').mockResolvedValue([])
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { html } = JSON.parse(expectText(init?.body)) as { html: string }
    writes.push(html)
    return Response.json({ ...frame, html, updatedAt: writes.length + 1 })
  })
  takeTurn(frame.id, false).done('failed')
  const earlier = saveElement({ frameId: frame.id, id: 'title' }, { html: frame.html })
  nudge()
  const later = api.updateFrame(frame.id, { html: '<p>Later</p>' })
  await vi.waitFor(() => expect(writes).toEqual([frame.html, '<p>Later</p>']))
  await Promise.all([earlier, later])
})

it('keeps a second drag over a late echo and cancels only the preview on reconnect', async () => {
  vi.spyOn(api, 'setSections').mockResolvedValue([])
  const initial = live().canvas!
  nudge()
  const draft = beginSectionPreview('p', () => draft.clear())
  draft.move(translateSection(contentsOf(pageSections(live())![0]!), 20, 0))
  live().upsertFrameMeta({ ...SCREEN, x: 30 })
  expect(live().canvas?.frames[0]?.x).toBe(50)
  live().adoptActorFrames([{ ...SCREEN, html: '<p>New</p>', updatedAt: 2 }])
  expect(live().canvas?.frames[0]).toMatchObject({ x: 50, html: '<p>New</p>' })
  live().setCanvas(rejoinWithSections(initial))
  await settleSaves(editorSession())
  expect(pageSections(live())?.[0]?.x).toBe(10)
  expect(live().canvas?.frames[0]?.x).toBe(30)
})

it('unwinds a rejected drag and its dependent nudge without reverting a peer’s frame move', async () => {
  vi.spyOn(api, 'setSections').mockRejectedValue(new ApiError(409, 'conflict'))
  nudge()
  nudge()
  live().patchFrameLocal(SCREEN.id, { x: 70 })
  await settleSaves(editorSession())
  expect(editorSession().history.undo).toEqual([])
  expect(pageSections(live())).toEqual([SHOP])
  expect(live().canvas?.frames[0]?.x).toBe(70)
})

it('can undo an earlier edit past a section that another user signed', async () => {
  vi.spyOn(api, 'setSections').mockResolvedValue([])
  editSections([{ before: SHOP, after: { ...SHOP, name: 'Store' } }])
  editSections([{ before: null, after: CART }])
  await settleSaves(editorSession())
  live().setPages([{ ...PAGE, sections: pageSections(live()), sectionHandoffs: [HANDOFF] }])
  await undo()
  await undo()
  expect(pageSections(live())).toEqual([SHOP, CART])
})

it('keeps a newer section broadcast when the page rename response arrives last', async () => {
  const renamed = { ...PAGE, name: 'Checkout' }
  vi.spyOn(api, 'setPages').mockResolvedValue([renamed])
  const saving = savePages(live().canvas!, [renamed])
  live().setPages([{ ...renamed, sections: [CART], sectionHandoffs: [HANDOFF] }])
  await saving
  expect(live().canvas?.pages?.[0]).toMatchObject({ sections: [CART], sectionHandoffs: [HANDOFF] })
})

it('keeps a newer handoff clear when both a page rename and an approval answer late', async () => {
  const page = { ...PAGE, sections: [CART] }
  load(page.sections)
  const { version } = sectionHandoff(page, CART, [SCREEN], handoffDesigns(resourcesOf(live().canvas)))
  const save = vi.spyOn(api, 'setSectionHandoff').mockResolvedValue({ handoff: HANDOFF, revision: 4 })
  const approval = saveSectionHandoff(page.id, CART.id, HANDOFF.status, version)
  expect(save).toHaveBeenCalledOnce()
  const renamed = { ...page, name: 'Orders' }
  vi.spyOn(api, 'setPages').mockResolvedValue([renamed])
  const rename = savePages(live().canvas!, [renamed])
  const signed = applyHandoff(renamed, CART.id, HANDOFF, 4)
  live().setPages([signed])
  live().setPages([applyHandoff(signed, CART.id, null, 5)])
  await rename
  expect(await approval).toBe(false)
  const current = live().canvas?.pages?.[0]
  expect(current?.sectionHandoffs).toBeUndefined()
  expect(current?.sectionHandoffRevisions?.[CART.id]).toBe(5)
  expect(await saveSectionHandoff(page.id, CART.id, HANDOFF.status, version)).toBe(false)
  expect(save).toHaveBeenCalledOnce()
})

it('cancels a second drag when its starting position is rejected and restores the server version', async () => {
  const peer = { ...SHOP, name: 'Updated' }
  vi.spyOn(api, 'setSections').mockRejectedValue(new ApiError(409, JSON.stringify({ sections: [peer] })))
  nudge()
  const draft = beginSectionPreview('p', () => draft.clear())
  draft.move(translateSection(contentsOf(pageSections(live())![0]!), 20, 0))
  await settleSaves(editorSession())
  expect(pageSections(live())).toEqual([peer])
  expect(live().canvas?.frames[0]?.x).toBe(SCREEN.x)
})

const copy = actionById('copy-properties')
const paste = actionById('paste-properties')

it('pastes the appearance of a read-only source onto selected sections as one undoable change', async () => {
  const save = vi.spyOn(api, 'setSections').mockResolvedValue([])
  setActionHost({ canvasId: 'c' } as ActionHost)
  const style = { color: '#112233', fillOpacity: 0, borderRadius: 0 }
  const source = { ...CART, ...style, id: 'source', x: 850, padding: 48 }
  const outer = { ...SHOP, padding: 12, stroke: '#abcdef', strokeWidth: 4 }
  const inner = { ...CART, color: '#999999', borderRadius: 18 }
  load([source, outer, inner])
  live().setRole('view', false)
  live().selectSection(source.id)
  runAction(copy)
  live().selectSections([outer.id, inner.id])
  expect(isEnabled(paste)).toBe(false)
  live().setRole('edit', true)
  expect(isEnabled(copy)).toBe(false)
  runAction(paste)
  runAction(paste)
  await settleSaves(editorSession())
  expect(save).toHaveBeenCalledTimes(1)
  expect(pageSections(live())).toEqual([source, { ...SHOP, padding: 12, ...style }, { ...CART, ...style }])
  await undo()
  expect(pageSections(live())).toEqual([source, outer, inner])
  expect(live().canvas?.frames).toEqual([SCREEN])
})

it('keeps a late layer read from overwriting a section copy and rejects the wrong kind of properties', async () => {
  setActionHost({ canvasId: 'c' } as ActionHost)
  vi.spyOn(bridge, 'computedStyles').mockResolvedValue({ color: 'red' })
  vi.spyOn(bridge, 'inspectElement').mockResolvedValue({ hasText: true } as bridge.ElementInfo)
  const layer = { frameId: SCREEN.id, selector: 'p' }
  live().select(SCREEN.id)
  live().setSelectedElement(layer)
  const pending = copyProperties()
  live().selectSection(SHOP.id)
  runAction(copy)
  await pending
  expect(isEnabled(paste)).toBe(true)
  live().select(SCREEN.id)
  live().setSelectedElement(layer)
  expect(isEnabled(paste)).toBe(false)
  await copyProperties()
  expect(isEnabled(paste)).toBe(true)
  live().selectSection(SHOP.id)
  expect(isEnabled(paste)).toBe(false)
  localStorage.setItem('doop:style-clip', JSON.stringify({ section: { width: 5, color: '#fff' } }))
  expect(isEnabled(paste)).toBe(false)
})
