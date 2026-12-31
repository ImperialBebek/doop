// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { useCanvasDialogs, type CanvasDialogsState } from '../src/components/canvas/useCanvasDialogs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'
import { actionById, isEnabled, runAction, setActionHost, type ActionHost } from '../src/lib/actions/registry'
import * as frameExport from '../src/lib/frameExport'
import { useStore } from '../src/lib/store'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const pdf = actionById('export-pdf')
const state = useStore.getState
const parent = { id: 'flow', name: 'Flow', x: 0, y: 0, width: 500, height: 300 }
const child = { ...parent, id: 'child', width: 130 }
const sibling = { ...child, id: 'sibling', x: 360 }
const empty = { ...child, id: 'empty', x: 700 }
const first: Frame = {
  id: 'first',
  name: 'First',
  canvasId: 'c',
  x: 10,
  y: 20,
  width: 100,
  height: 150,
  html: '',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
}

beforeEach(() => {
  setActionHost({ canvasId: 'c' } as ActionHost)
  state().setCanvas({
    id: 'c',
    name: 'Checkout',
    pages: [
      { id: 'p', name: 'Page', sections: [parent, child, sibling, empty] },
      { id: 'other', name: 'Other' },
    ],
    frames: [
      { ...first, id: 'locked', x: 160, locked: true },
      { ...first, id: 'hidden', x: 370, hidden: true },
      { ...first, id: 'outside', x: 550 },
      { ...first, id: 'other-page', pageId: 'other' },
      first,
    ],
    createdAt: 0,
    updatedAt: 0,
  })
})

afterEach(() => {
  setActionHost(null)
  state().setCanvas(null)
  vi.restoreAllMocks()
})

it('exports the union of the selected branches in reading order, including hidden and locked frames', () => {
  const download = vi.spyOn(frameExport, 'downloadFramesPdf').mockResolvedValue()
  state().selectSection(child.id)
  runAction(pdf)
  state().selectSections([sibling.id, child.id])
  runAction(pdf)
  state().selectSections([parent.id, child.id])
  runAction(pdf)
  expect(download.mock.calls.map(([canvasId, frames]) => [canvasId, frames.map((f) => f.id)])).toEqual([
    ['c', ['first']],
    ['c', ['first', 'hidden']],
    ['c', ['first', 'locked', 'hidden']],
  ])
})

it('disables direct PDF for an empty section and restores page export after deselection', () => {
  const download = vi.spyOn(frameExport, 'downloadFramesPdf').mockResolvedValue()
  state().selectSection(empty.id)
  expect(isEnabled(pdf)).toBe(false)
  runAction(pdf)
  expect(download).not.toHaveBeenCalled()
  state().selectSection(null)
  runAction(pdf)
  expect(download.mock.calls[0]?.[1].map((f) => f.id)).toEqual(['first', 'locked', 'hidden', 'outside'])
})

it('disables direct PDF while the selected section’s page is stale', () => {
  state().selectSection(parent.id)
  state().setPageStale('p')
  expect(isEnabled(pdf)).toBe(false)
})

it('waits for a pending member before exporting a section to PDF or opening the export dialog', () => {
  const download = vi.spyOn(frameExport, 'downloadFramesPdf').mockResolvedValue()
  state().selectSection(child.id)
  useStore.setState({ pendingFrames: { first: true } })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  let dialogs!: CanvasDialogsState
  function Host() {
    dialogs = useCanvasDialogs()
    return null
  }
  try {
    act(() => root.render(createElement(Host)))
    expect(isEnabled(pdf)).toBe(false)
    runAction(pdf)
    act(() => dialogs.openExport())
    expect(download).not.toHaveBeenCalled()
    expect(dialogs.open.exporting).toBeNull()

    state().upsertFrame({ ...first, html: '<p>Ready</p>' })
    expect(isEnabled(pdf)).toBe(true)
    runAction(pdf)
    act(() => dialogs.openExport())
    const expected = [expect.objectContaining({ id: first.id, html: '<p>Ready</p>' })]
    expect(download).toHaveBeenCalledWith('c', expected)
    expect(dialogs.open.exporting?.frames).toEqual(expected)
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
