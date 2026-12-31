// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useCanvasClipboard } from '../src/hooks/use-canvas-clipboard'
import { deleteSelection } from '../src/lib/layerEdits'
import { pasteLayer, writePickedClipboard } from '../src/lib/elementClipboard'
import { pendingCanvasCopy } from '../src/lib/canvasClipboard'

vi.mock('../src/lib/store', () => ({
  useStore: {
    getState: () => ({
      canvas: { id: 'c', frames: [{ id: 'f', html: '<p>Hi</p>' }] },
      selectedElement: { frameId: 'f', selector: 'p' },
    }),
  },
  pickedSelectors: () => ['p'],
  canEditOpenCanvas: () => true,
}))
vi.mock('../src/lib/layerEdits', () => ({ deleteSelection: vi.fn() }))
vi.mock('../src/lib/elementClipboard', () => ({
  writePickedClipboard: vi.fn(() => true),
  hasElementClip: () => true,
  pasteLayer: vi.fn(),
}))
vi.mock('../src/lib/canvasClipboard', () => ({ pendingCanvasCopy: vi.fn() }))
vi.mock('../src/lib/webCapture', () => ({ isWebCapture: () => false }))
vi.mock('../src/lib/sectionClipboard', () => ({ hasSectionClip: () => false }))
vi.mock('../src/lib/frameClipboard', () => ({
  splitIncoming: () => ({}),
  hasIncoming: () => false,
  svgMarkupOf: () => undefined,
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Listener() {
  useCanvasClipboard('c', vi.fn())
  return null
}

function clipboard(type: 'cut' | 'paste') {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'token', files: [] } })
  document.body.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
}

it('discards a delayed cut and paste when the same canvas reopens', async () => {
  const root = createRoot(document.createElement('div'))
  let finish!: (ok: boolean) => void
  const pending = new Promise<boolean>((resolve) => {
    finish = resolve
  })
  vi.mocked(pendingCanvasCopy).mockReturnValue(pending)
  try {
    await act(async () => root.render(<Listener key="first" />))
    clipboard('cut')
    clipboard('paste')
    expect(pendingCanvasCopy).toHaveBeenCalledWith('token')
    await act(async () => root.render(<Listener key="second" />))
    vi.mocked(writePickedClipboard).mock.calls[0]![3]!('token')
    finish(true)
    await pending
    expect(deleteSelection).not.toHaveBeenCalled()
    expect(pasteLayer).not.toHaveBeenCalled()

    clipboard('cut')
    vi.mocked(writePickedClipboard).mock.calls[1]![3]!('token')
    clipboard('paste')
    await pending
    expect(deleteSelection).toHaveBeenCalledTimes(1)
    expect(pasteLayer).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => root.unmount())
  }
})
