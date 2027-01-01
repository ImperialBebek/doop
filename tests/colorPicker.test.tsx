// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, useLayoutEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ColorPicker } from '../src/components/ui/property-field'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

/* the picker goes by the place on the page, which happy-dom leaves at 0 */
const mouse = (type: string, pageX: number, pageY: number) =>
  Object.defineProperties(new MouseEvent(type, { bubbles: true, cancelable: true, buttons: 1 }), {
    pageX: { value: pageX },
    pageY: { value: pageY },
  })

it('saves the color a quick drag ends on', () => {
  const saved: string[] = []
  const previews: (string | null)[] = []
  function Drag() {
    const [preview, setPreview] = useState<string | null>(null)
    /* the last move comes when the first is on screen and its effects have yet to run */
    useLayoutEffect(() => {
      if (preview && previews.push(preview) === 1) window.dispatchEvent(mouse('mousemove', 0, 100))
    }, [preview])
    return <ColorPicker color="#ff0000" commitOnEnd onPreview={setPreview} onChange={(hex) => void saved.push(hex)} />
  }
  act(() => root.render(<Drag />))
  const area = container.querySelector<HTMLElement>('.react-colorful__saturation [role="slider"]')!
  area.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100)
  act(() => void area.dispatchEvent(mouse('mousedown', 50, 50)))
  expect(previews).toEqual(['#804040', '#000000'])
  act(() => void window.dispatchEvent(mouse('mouseup', 0, 100)))
  expect(saved).toEqual(['#000000'])
})

it('accumulates rapid arrow presses before the new opacity reaches the inspector', () => {
  const commit = vi.fn()
  const render = (alpha: number) =>
    act(() => root.render(<ColorPicker color="#112233" alpha={alpha} onAlpha={commit} onChange={vi.fn()} />))
  render(0.5)
  const slider = container.querySelector<HTMLInputElement>('input[type=range]')!
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  function press(step = 1) {
    const key = step === 1 ? 'ArrowRight' : 'ArrowLeft'
    act(() => void slider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
    act(() => {
      set.call(slider, String(Number(slider.value) + step))
      slider.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => void slider.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true })))
  }
  for (let i = 0; i < 8; i++) press()
  expect(commit).toHaveBeenLastCalledWith(0.58)
  render(0.54)
  act(() => void slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true })))
  press()
  expect(commit).toHaveBeenLastCalledWith(0.59)
  render(0.59)
  press()
  press(-1)
  render(0.6)
  expect(slider.value).toBe('59')
  press()
  render(0.72)
  expect(slider.value).toBe('72')
})
