// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ColorField, NumberField, PropertyReadContext, TextField } from '../src/components/ui/property-field'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
const commit = vi.fn()

beforeEach(() => {
  commit.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const input = () => container.querySelector('input')!

/** The field as the panel shows it after `read`, an object of its own for each read. */
function show(field: ReactNode, read: object) {
  act(() => root.render(<PropertyReadContext.Provider value={read}>{field}</PropertyReadContext.Provider>))
}

function type(text: string) {
  act(() => {
    input().focus()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe.each([
  { kind: 'number', field: <NumberField value={84} unit="px" onCommit={commit} />, was: '84', typed: '160' },
  { kind: 'text', field: <TextField value="auto" onCommit={commit} />, was: 'auto', typed: '160px' },
  { kind: 'color', field: <ColorField value="#0000ff" onCommit={commit} />, was: '#0000ff', typed: '#ffff00' },
])('a $kind field', ({ field, was, typed }) => {
  it('shows what was committed until the layer is read again, then its value, the old one too', () => {
    const before = {}
    show(field, before)
    type(typed)
    act(() => input().blur())
    expect(commit).toHaveBeenCalledOnce()
    show(field, before)
    expect(input().value).toBe(typed)
    /* undone before the panel had read it, or held by CSS */
    show(field, {})
    expect(input().value).toBe(was)
  })

  it('keeps the keys typed since when the layer is read again', () => {
    show(field, {})
    type(typed)
    show(field, {})
    expect(input().value).toBe(typed)
    act(() => input().blur())
    expect(commit).toHaveBeenCalledOnce()
  })
})
