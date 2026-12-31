import { assert, expect, it } from 'vitest'
import {
  alignSectionContents,
  fitSectionContents,
  insertSection,
  paddedBounds,
  pageSectionContents,
  sectionContents,
  sectionHierarchy,
  translateSection,
} from '../shared/sectionGeometry'

const FLOW = { id: 'flow', name: 'Checkout', x: -100, y: 0, width: 600, height: 400 }
const STEP = { id: 'step', name: 'Pay', x: 200, y: 120, width: 100, height: 160 }
const ROTATED = { id: 'cart', x: 0, y: 32, width: 40, height: 120, rotation: 90 }

it('wraps the rotated extent and nested sections, rounding fractional edges outwards', () => {
  const child = { ...STEP, x: 200.25 }
  expect(paddedBounds([ROTATED], [child], 10)).toEqual({ x: -50, y: 62, width: 361, height: 228 })
  expect(paddedBounds([ROTATED], [], 0)).toEqual({ x: -40, y: 72, width: 120, height: 40 })
})

it('keeps a nested section attached when wrapping it with zero padding', () => {
  const parent = { ...FLOW, ...paddedBounds([], [STEP], 0) }
  expect(sectionContents(parent, [parent, STEP], []).sections).toEqual([parent, STEP])
})

it('extends only overflowing ancestor edges when fitting an inner flow', () => {
  const root = { ...FLOW, x: 0, width: 500, height: 500, padding: 12 }
  const parent = { ...FLOW, id: 'parent', x: 20, y: 20, width: 400, height: 400, padding: 32 }
  const child = { ...STEP, x: 25, padding: 40 }
  const frame = { id: 'item', x: 30, y: 160, width: 50, height: 60 }
  const group = sectionContents(child, [child, root, parent], [frame])
  expect(fitSectionContents(group)).toEqual({
    changes: [
      { before: child, after: { ...child, x: -10, y: 120, width: 130, height: 140 } },
      { before: parent, after: { ...parent, x: -42, width: 462 } },
      { before: root, after: { ...root, x: -54, width: 554 } },
    ],
    frames: [],
  })
  expect(fitSectionContents(group, { ...child, padding: 10 })).toMatchObject({
    changes: [{ before: child, after: { x: 20, padding: 10 } }],
  })
})

it('keeps a zero-padding parent strictly larger when its child fits exactly', () => {
  const parent = { ...FLOW, x: 0, width: 120, height: 120, padding: 0 }
  const child = { ...STEP, x: 10, y: 10, width: 100, height: 100, padding: 10 }
  const frame = { ...child, id: 'content' }
  expect(fitSectionContents(sectionContents(child, [parent, child], [frame]))).toMatchObject({
    changes: [{ after: { x: 0, y: 0, width: 120, height: 120 } }, { after: { x: -1, y: -1, width: 122, height: 122 } }],
  })
})

it('allows overlaps unless a fit would move the section or its frame into another branch', () => {
  const sibling = { ...STEP, id: 'sibling', x: 210, width: 125, height: 180 }
  const frame = { id: 'checkout', x: 222, y: 150, width: 40, height: 70 }
  const group = sectionContents(STEP, [FLOW, STEP, sibling], [frame])
  expect(fitSectionContents(group, { ...STEP, padding: 10 })).toBe('conflict')
  expect(fitSectionContents(group, { ...STEP, padding: 50 })).toBe('conflict')
  expect(fitSectionContents(group, { ...STEP, padding: 30 })).toMatchObject({ changes: [{ before: STEP }] })
})

it('refuses a fit at the first pixel that would take a neighbouring screen', () => {
  const child = { ...STEP, x: 0, y: 0, height: 100 }
  const sibling = { ...STEP, id: 'other', x: 110, y: -40, width: 350, height: 250 }
  const root = { ...FLOW, y: -100 }
  const frames = [
    { id: 'a', x: 10, y: 10, width: 80, height: 80 },
    { id: 'b', x: 120, y: 20, width: 20, height: 20 },
  ]
  for (const sections of [[child, sibling, root], [child, root], [child]]) {
    const contents = sectionContents(child, sections, frames)
    expect(fitSectionContents(contents, { ...child, padding: 49 })).toMatchObject({ changes: [{ before: child }] })
    expect(fitSectionContents(contents, { ...child, padding: 50 })).toBe('conflict')
  }
})

it('only wraps screens from different flows when the new section contains them both', () => {
  const cart = { ...FLOW, x: 0, width: 1000, height: 500 }
  const pay = { ...cart, id: 'pay', y: 600 }
  const screens = [
    { id: 'a', x: 100, y: 100, width: 200, height: 300 },
    { id: 'b', x: 700, y: 700, width: 200, height: 300 },
  ]
  const wrap = (padding: number) =>
    insertSection({ ...STEP, ...paddedBounds(screens, [], padding) }, [cart, pay], {
      selected: screens,
      pageFrames: screens,
    })
  expect(wrap(80)).toBe('conflict')
  expect(wrap(100)).toHaveLength(1)
})

it('wraps sibling flows only while they stay inside their parent', () => {
  const parent = { ...FLOW, x: 60, y: 60, width: 1000, height: 180 }
  const screens = [100, 400].map((x) => ({ id: String(x), x, y: 100, width: 100, height: 100 }))
  const children = screens.map((frame) => ({ ...STEP, id: 'step-' + frame.id, ...paddedBounds([frame], [], 20) }))
  const wrap = (padding: number) =>
    insertSection({ ...STEP, ...paddedBounds(screens, [], padding) }, [parent, ...children], {
      selected: screens,
      pageFrames: screens,
    })
  expect(wrap(40)).toHaveLength(1)
  expect(wrap(41)).toBe('conflict')
})

it('moves a nested flow only with its closest parent when two larger sections overlap', () => {
  const other = { ...FLOW, id: 'other', x: 100 }
  const panel = { ...STEP, id: 'panel', width: 75 }
  const screen = { id: 'form', x: 205, y: 140, width: 60, height: 100 }
  const sections = [panel, FLOW, STEP, other]
  const listing = pageSectionContents(sections, [screen])
  expect(listing[1]).toMatchObject({ sections: [FLOW], frames: [] })
  const group = sectionContents(other, sections, [screen])
  expect(listing[3]).toMatchObject({ sections: [other, panel, STEP], frames: [screen] })
  const moved = translateSection(group, 50, 30)
  expect(moved.changes.map(({ after }) => after.id)).toEqual(['other', 'panel', 'step'])
  expect(moved.frames).toEqual([{ id: 'form', before: { x: 205, y: 140 }, after: { x: 255, y: 170 } }])
})

it('keeps coincident siblings in draw order and promotes children when their parent is removed', () => {
  const sibling = { ...STEP, id: 'sibling' }
  const child = { ...STEP, id: 'child', width: 80 }
  const sections = [child, STEP, sibling, FLOW]
  const tree = sectionHierarchy(sections)
  expect(tree.childrenById.get(FLOW.id)).toEqual([STEP, sibling])
  expect(tree.parentById.get(child.id)).toBe(sibling)
  expect(sectionHierarchy([child, STEP, FLOW]).parentById.get(child.id)).toBe(STEP)
  expect(sectionHierarchy([child, FLOW]).parentById.get(child.id)).toBe(FLOW)
})

it('aligns contents together while leaving the parent and locked screens in place', () => {
  const frames = [
    ROTATED,
    { id: 'pay', x: 210, y: 140, width: 60, height: 100 },
    { id: 'fixed', x: -100, y: 0, width: 60, height: 60, locked: true },
  ]
  const contents = sectionContents(FLOW, [FLOW, STEP], frames)
  const left = alignSectionContents(contents, 'left')
  assert(left !== 'conflict')
  expect(left.changes).toEqual([
    { before: FLOW, after: FLOW },
    { before: STEP, after: { ...STEP, x: 140 } },
  ])
  expect(left.frames).toEqual([
    { id: 'cart', before: { x: 0, y: 32 }, after: { x: -60, y: 32 } },
    { id: 'pay', before: { x: 210, y: 140 }, after: { x: 150, y: 140 } },
  ])
  expect(alignSectionContents(contents, 'middle')).toMatchObject({
    frames: [{ after: { y: 56 } }, { after: { y: 164 } }],
  })
})

it('keeps a rotated frame inside the section and skips a repeated alignment', () => {
  const frame = { ...ROTATED, rotation: 37 }
  const move = alignSectionContents(sectionContents(FLOW, [FLOW], [frame]), 'right')
  assert(move !== 'conflict')
  const aligned = { ...frame, ...move.frames[0]!.after }
  const contents = sectionContents(FLOW, [FLOW], [aligned])
  expect(contents.frames).toEqual([aligned])
  expect(alignSectionContents(contents, 'right')).toEqual({ changes: [], frames: [] })
})

it('refuses alignment that would detach or adopt a locked screen in a nested section', () => {
  for (const x of [210, -90]) {
    const locked = { id: 'pinned', x, y: 140, width: 40, height: 60, locked: true }
    const contents = sectionContents(FLOW, [FLOW, STEP], [locked])
    expect(alignSectionContents(contents, 'left')).toBe('conflict')
  }
})
