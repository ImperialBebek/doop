// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { storable } from '../shared/storableText'
import type { Frame } from '../shared/types'
import { api, ApiError } from '../src/lib/api'
import { settleSaves } from '../src/lib/editorMutation'
import { editorSession, openEditorSession } from '../src/lib/editorSession'
import { FRAME_CLIP_KEY, SECTION_CLIP_KEY } from '../src/lib/clipboardKeys'
import { copyFrames } from '../src/lib/frameClipboard'
import { redo, undo } from '../src/lib/history'
import {
  copySections,
  duplicateSections,
  hasSectionClip,
  pasteIntoSection,
  pasteSections,
} from '../src/lib/sectionClipboard'
import { pageSections, withPendingSections } from '../src/lib/sectionEdits'
import { contentsOf } from '../src/lib/sections'
import { useStore } from '../src/lib/store'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const state = useStore.getState
const outer = { id: 'shop', name: 'Shop', x: 0, y: 0, width: 500, height: 400, color: '#fcba03', borderRadius: 22 }
const inner = { ...outer, id: 'cart', name: 'Cart', x: 25, y: 40, width: 200, height: 300, padding: 17 }
const screen: Frame = {
  id: 'one',
  name: 'First',
  canvasId: 'c',
  x: 60,
  y: 80,
  width: 120,
  height: 170,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Tester',
  html: '<button data-doop-on="click" data-doop-action="navigate:two">Next</button>',
}
const second = { ...screen, id: 'two', name: 'Second', x: 290, html: '', hidden: true, locked: true, rotation: 20 }
const other = { ...screen, id: 'other', x: 590, html: '' }

beforeEach(() => {
  openEditorSession('c')
  state().setCanvas({
    id: 'c',
    name: 'Shop',
    createdAt: 0,
    updatedAt: 0,
    pages: [
      { id: 'p', name: 'Home', sections: [outer, inner] },
      { id: 'q', name: 'Archive' },
    ],
    frames: [screen, second, other],
  })
  state().selectSections([outer.id, inner.id])
  let serial = 0
  vi.spyOn(api, 'createFrame').mockImplementation(async (canvasId, input) => ({
    ...screen,
    ...input,
    canvasId,
    id: 'new' + ++serial,
  }))
  vi.spyOn(api, 'updateFrame').mockImplementation(async (id, patch) => {
    const made = vi.mocked(api.createFrame).mock.calls[Number(id.slice(3)) - 1]![1]
    return { ...screen, ...made, ...patch, id, updatedAt: 2 }
  })
  vi.spyOn(api, 'deleteFrame').mockResolvedValue({ ok: true })
  vi.spyOn(api, 'setSections').mockResolvedValue([])
})
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  state().setCanvas(null)
})

it('duplicates an ancestor and selected child just once, skips occupied space and relinks on redo', async () => {
  duplicateSections()
  await settleSaves(editorSession())
  const sections = pageSections(state())!
  expect(sections).toHaveLength(4)
  const copy = sections[2]!
  expect(copy.id).not.toBe(outer.id)
  expect(copy).toMatchObject({ color: outer.color, borderRadius: 22, y: outer.y })
  expect(copy.x).toBeGreaterThan(other.x + other.width)
  expect(state().selectedSectionIds).toEqual([copy.id])
  const branch = contentsOf(copy)
  expect(branch.children).toMatchObject([{ x: copy.x + 25, y: 40, padding: 17 }])
  expect(branch.frames).toMatchObject([
    { x: copy.x + 60, y: 80, html: expect.stringContaining('navigate:new2') },
    { x: copy.x + 290, hidden: true, locked: true, rotation: 20 },
  ])
  await undo()
  expect(pageSections(state())).toEqual([outer, inner])
  expect(state().canvas?.frames).toEqual([screen, second, other])
  await redo()
  expect(state().selectedSectionIds).toEqual([copy.id])
  expect(contentsOf(copy).frames).toMatchObject([{ html: expect.stringContaining('navigate:new4') }, { id: 'new4' }])
})

it('duplicates a section again once its copied frame has loaded', async () => {
  state().selectSection(inner.id)
  vi.mocked(api.createFrame).mockImplementationOnce(async (canvasId, input) => {
    const frame = { ...screen, ...input, canvasId, id: 'copy' }
    state().upsertFrameMeta({ ...frame, html: undefined })
    return frame
  })
  duplicateSections()
  await settleSaves(editorSession())
  const copy = pageSections(state())![2]!
  expect(state().selectedSectionId).toBe(copy.id)

  duplicateSections()
  await settleSaves(editorSession())
  expect(api.createFrame).toHaveBeenCalledTimes(1)
  expect(pageSections(state())).toEqual([outer, inner, copy])

  const frame = contentsOf(copy).frames[0]!
  const html = '<p>Loaded copy</p>'
  state().adoptActorFrames([{ ...frame, html }])
  duplicateSections()
  await settleSaves(editorSession())
  const sections = pageSections(state())!
  expect(sections).toHaveLength(4)
  expect(contentsOf(sections[3]!).frames).toMatchObject([{ html }])

  await undo()
  expect(pageSections(state())).toEqual([outer, inner, copy])
  expect(contentsOf(copy).frames).toMatchObject([{ id: 'copy', html }])
})

it('undoes a saved duplicate when the copy suffix would split an emoji', async () => {
  const prefix = 'x'.repeat(94)
  const named = { ...outer, name: prefix + '🌱' }
  state().setSectionsLocal('p', [named, inner])
  duplicateSections()
  await settleSaves(editorSession())
  const saved = storable(state().canvas!.pages!)
  state().setPages(withPendingSections(saved))
  await undo()
  expect(pageSections(state())).toEqual([named, inner])
  expect(state().canvas?.frames).toMatchObject([screen, second, other])
  expect(saved[0]!.sections![2]!.name).toBe(prefix + ' copy')
})

it('keeps separate selected roots and their spacing through rapid repeated paste', async () => {
  const shelf = { ...inner, id: 'shelf', name: 'Shelf', x: 600 }
  state().setSectionsLocal('p', [outer, inner, shelf])
  state().selectSections([outer.id, shelf.id])
  copySections(new DataTransfer())
  state().setActivePage('q')
  pasteSections({ x: 10, y: 40 })
  pasteSections({ x: 10, y: 40 })
  await settleSaves(editorSession())
  const sections = pageSections(state())!
  expect(sections).toHaveLength(6)
  expect(sections[2]!.x - sections[0]!.x).toBe(600)
  expect(sections[3]!.x).toBeGreaterThan(sections[2]!.x + shelf.width)
  await undo()
  expect(pageSections(state())).toEqual(sections.slice(0, 3))
  await redo()
  expect(state().selectedSectionIds).toEqual([sections[3]!.id, sections[5]!.id])
})

it('leaves a peer’s renamed copy and its screens intact when undoing a stale step', async () => {
  duplicateSections()
  await settleSaves(editorSession())
  const edited = pageSections(state())!.map((section, i) => (i === 2 ? { ...section, name: 'Renamed' } : section))
  state().setSectionsLocal('p', edited)
  await undo()
  expect(api.deleteFrame).not.toHaveBeenCalled()
  expect(pageSections(state())).toEqual(edited)
  expect(editorSession().history.undo).toEqual([])
})

it('rolls back recreated screens if the section write fails on redo, then retries as one step', async () => {
  duplicateSections()
  await settleSaves(editorSession())
  await undo()
  vi.mocked(api.setSections).mockRejectedValueOnce(new Error('Offline'))
  await redo()
  expect(api.deleteFrame).toHaveBeenCalledWith('new3', 2)
  expect(api.deleteFrame).toHaveBeenCalledWith('new4', 1)
  expect(pageSections(state())).toEqual([outer, inner])
  await redo()
  const copy = pageSections(state())![2]!
  expect(state().selectedSectionIds).toEqual([copy.id])
  expect(contentsOf(copy).frames).toMatchObject([{ html: expect.stringContaining('navigate:new6') }, { id: 'new6' }])
})

it('pastes a snapshot on another page and lets an ordinary copy replace the section clipboard', async () => {
  state().patchFrameLocal(screen.id, {
    html:
      screen.html + '<a data-doop-action="section:p/cart">Cart</a><a data-doop-action="section:p/elsewhere">More</a>',
  })
  const data = new DataTransfer()
  expect(copySections(data)).toBe(true)
  state().patchFrameLocal(screen.id, { html: 'Changed since' })
  state().setActivePage('q')
  pasteSections({ x: 80, y: 100 })
  await settleSaves(editorSession())
  const sections = pageSections(state())!
  expect(sections).toMatchObject([
    { x: 80, y: 100 },
    { x: 105, y: 140 },
  ])
  expect(contentsOf(sections[0]!).frames).toMatchObject([
    { pageId: 'q', x: 140, html: expect.stringContaining('navigate:new2') },
    { pageId: 'q', x: 370 },
  ])
  const copied = () => contentsOf(sections[0]!).frames[0]!.html
  expect(copied()).toContain(`section:q/${sections[1]!.id}`)
  expect(copied()).toContain('section:p/elsewhere')
  await undo()
  await redo()
  expect(copied()).toContain(`section:q/${sections[1]!.id}`)
  copyFrames([screen])
  expect(hasSectionClip()).toBe(false)
})

const frameGuide = { id: 'g', pageId: 'p', axis: 'v' as const, at: 10, frameId: screen.id }

it('finishes saving copied guides before an immediate undo, and restores them on redo', async () => {
  state().setGuideLocal(frameGuide.id, frameGuide)
  const order: string[] = []
  vi.spyOn(api, 'putGuide').mockImplementation(async (_canvasId, guide) => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    order.push('guide ' + guide.frameId)
    return guide
  })
  vi.mocked(api.deleteFrame).mockImplementation(async (id) => {
    order.push('delete ' + id)
    return { ok: true }
  })
  duplicateSections()
  await undo()
  expect(order[0]).toBe('guide new1')
  expect(order).toContain('delete new1')
  await redo()
  await settleSaves(editorSession())
  expect(order.at(-1)).toBe('guide new3')
})

it('pastes the guides as they were when the section was copied, without the source frames', async () => {
  state().setGuideLocal(frameGuide.id, frameGuide)
  const put = vi.spyOn(api, 'putGuide').mockImplementation(async (_canvasId, guide) => guide)
  copySections(new DataTransfer())
  state().setGuideLocal(frameGuide.id, null)
  state().removeFrame(screen.id)
  state().setActivePage('q')
  pasteSections({ x: 80, y: 100 })
  await settleSaves(editorSession())
  expect(put.mock.calls.map(([, guide]) => guide)).toMatchObject([{ pageId: 'q', axis: 'v', at: 10, frameId: 'new1' }])
})

it('removes successful copies when a sibling fails, leaving the source and history untouched', async () => {
  vi.mocked(api.createFrame).mockRejectedValueOnce(new Error('Offline'))
  duplicateSections({ x: 650, y: 90 })
  await settleSaves(editorSession())
  expect(api.deleteFrame).toHaveBeenCalledExactlyOnceWith('new1', 1)
  expect(api.setSections).not.toHaveBeenCalled()
  expect(editorSession().history.undo).toEqual([])
  expect(pageSections(state())).toEqual([outer, inner])
})

it('cleans up after a section conflict and leaves only the copies that could not be removed undoable', async () => {
  vi.mocked(api.setSections).mockRejectedValueOnce(new ApiError(409, 'conflict'))
  vi.mocked(api.deleteFrame).mockRejectedValueOnce(new Error('Offline'))
  duplicateSections()
  await settleSaves(editorSession())
  expect(pageSections(state())).toEqual([outer, inner])
  expect(api.deleteFrame).toHaveBeenCalledTimes(2)
  await undo()
  expect(api.deleteFrame).toHaveBeenLastCalledWith('new1')
  expect(editorSession().history.undo).toEqual([])
})

it('pastes a linked frame group into a nested destination using the rotated bounds and relinks on redo', async () => {
  copyFrames([screen, { ...screen, id: second.id, x: 210, html: '', rotation: 90 }])
  const target = { ...inner, width: 345, height: 210, padding: 10 }
  state().setActivePage('q')
  state().setSectionsLocal('q', [outer, target])
  state().selectSection(target.id)
  pasteIntoSection(target)
  await settleSaves(editorSession())
  const pasted = () => contentsOf(target).frames
  expect(pasted()).toMatchObject([
    { id: 'new1', pageId: 'q', x: 35, y: 50, html: expect.stringContaining('navigate:new2') },
    { id: 'new2', pageId: 'q', x: 185, y: 50, rotation: 90 },
  ])
  expect(state().selectedIds).toEqual(['new1', 'new2'])
  state().setSectionsLocal('q', [outer, { ...target, name: 'Still here' }])
  expect(api.setSections).not.toHaveBeenCalled()
  await undo()
  expect(pasted()).toHaveLength(0)
  await redo()
  expect(pasted()).toMatchObject([{ html: expect.stringContaining('navigate:new4') }, { id: 'new4' }])
})

it('pastes a branch below occupied space, leaving a smaller overlapping owner and its screen untouched', async () => {
  state().patchFrameLocal(screen.id, { html: '<button data-doop-action="section:p/cart">Cart</button>' })
  copySections(new DataTransfer())
  const target = { ...outer, id: 'target', width: 580, height: 800, padding: 40 }
  const overlap = { ...inner, id: 'other-owner', x: -40, y: -40, width: 530, height: 300 }
  state().setSectionsLocal('p', [target, overlap])
  state().selectSection(target.id)
  pasteIntoSection(target)
  await settleSaves(editorSession())
  const copy = contentsOf(target).children[0]!
  expect(copy.x).toBe(40)
  expect(copy.y).toBeGreaterThan(260)
  const branch = contentsOf(copy)
  expect(branch.parent?.id).toEqual(target.id)
  expect(branch.frames).toHaveLength(2)
  expect(branch.frames[0]!.html).toContain('section:p/' + branch.children[0]!.id)
  expect(contentsOf(overlap).frames.map((f) => f.id)).toEqual([screen.id])
  await undo()
  expect(pageSections(state())).toEqual([target, overlap])
})

it('reserves vacant space for rapid pastes and refuses to overflow a full destination', async () => {
  copyFrames([screen])
  const target = { ...outer, width: 120, height: 340 }
  state().setActivePage('q')
  state().setSectionsLocal('q', [target])
  state().selectSection(target.id)
  const notice = vi.spyOn(state(), 'pushNotice')
  pasteIntoSection(target)
  pasteIntoSection(target)
  pasteIntoSection(target)
  await settleSaves(editorSession())
  expect(contentsOf(target).frames.map((f) => f.y)).toEqual([0, 170])
  expect(api.createFrame).toHaveBeenCalledTimes(2)
  expect(notice).toHaveBeenCalledOnce()
})

it('removes a provisional paste if the destination disappears during the save', async () => {
  state().selectSection(inner.id)
  copySections(new DataTransfer())
  state().setActivePage('q')
  state().setSectionsLocal('q', [outer])
  state().selectSection(outer.id)
  vi.mocked(api.createFrame).mockImplementationOnce(async () => {
    state().setSectionsLocal('q', [])
    return { ...screen, id: 'pending' }
  })
  pasteIntoSection(outer)
  await settleSaves(editorSession())
  expect(api.deleteFrame).toHaveBeenCalledWith('pending', 1)
  expect(api.setSections).not.toHaveBeenCalled()
  expect(editorSession().history.undo).toHaveLength(0)
})

it('rejects malformed clipboard layouts before creating anything', async () => {
  state().selectSection(outer.id)
  localStorage.setItem(FRAME_CLIP_KEY, JSON.stringify({ frames: [{ ...screen, width: -20 }] }))
  pasteIntoSection(outer)
  localStorage.setItem(SECTION_CLIP_KEY, JSON.stringify({ sections: [inner], frames: [other] }))
  pasteIntoSection(outer)
  await settleSaves(editorSession())
  expect(api.createFrame).not.toHaveBeenCalled()
  expect(api.setSections).not.toHaveBeenCalled()
})

it.each(['occupied', 'moved', 'removed'])('declines a frame paste redo if its target is %s', async (change) => {
  copyFrames([screen])
  state().setActivePage('q')
  state().setSectionsLocal('q', [outer])
  state().selectSection(outer.id)
  pasteIntoSection(outer)
  await settleSaves(editorSession())
  const copy = contentsOf(outer).frames[0]!
  await undo()
  expect(contentsOf(outer).frames).toHaveLength(0)
  if (change === 'occupied') state().upsertFrame({ ...copy, id: 'peer' })
  if (change === 'moved') state().setSectionsLocal('q', [{ ...outer, x: outer.x + 1000 }])
  if (change === 'removed') state().setSectionsLocal('q', [])
  await redo()
  expect(api.createFrame).toHaveBeenCalledOnce()
  expect(editorSession().history.undo).toHaveLength(0)
})

it('cleans up an in-flight branch redo when a peer fills the destination', async () => {
  state().selectSection(inner.id)
  copySections(new DataTransfer())
  state().setActivePage('q')
  state().setSectionsLocal('q', [outer])
  state().selectSection(outer.id)
  pasteIntoSection(outer)
  await settleSaves(editorSession())
  await undo()
  const peer = { ...inner, id: 'new-owner', x: 100, y: 100, width: 130, height: 140 }
  vi.mocked(api.createFrame).mockImplementationOnce(async (canvasId, input) => {
    state().setSectionsLocal('q', [outer, peer])
    return { ...screen, ...input, canvasId, id: 'pending' }
  })
  await redo()
  expect(api.deleteFrame).toHaveBeenCalledWith('pending', 1)
  expect(api.setSections).toHaveBeenCalledTimes(2)
  expect(pageSections(state())).toEqual([outer, peer])
})

it('never falls back to the first page if a peer removes the target page halfway through redo', async () => {
  copyFrames([screen, second])
  state().setActivePage('q')
  state().setSectionsLocal('q', [outer])
  state().selectSection(outer.id)
  pasteIntoSection(outer)
  await settleSaves(editorSession())
  await undo()
  vi.mocked(api.createFrame).mockImplementationOnce(async (canvasId, input) => {
    state().setPages(
      state().canvas!.pages!.filter((p) => p.id !== 'q'),
      'c',
    )
    return { ...screen, ...input, canvasId, id: 'partial' }
  })
  await redo()
  expect(api.createFrame).toHaveBeenCalledTimes(3)
  expect(api.deleteFrame).toHaveBeenCalledWith('partial', 1)
  expect(state().canvas?.frames.map((f) => f.id)).toEqual([screen.id, second.id, other.id])
})
