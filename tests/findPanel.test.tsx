// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Canvas, Frame } from '../shared/types'

const updateFrame = vi.fn((_id: string, _patch: Partial<Frame>) => Promise.resolve())
vi.mock('../src/lib/api', () => ({
  api: {
    canvasLibrary: () => new Promise(() => {}),
    updateFrame: (id: string, patch: Partial<Frame>) => updateFrame(id, patch),
  },
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const { useStore } = await import('../src/lib/store')
const { LayersPanel } = await import('../src/components/LayersPanel')
const { TooltipProvider } = await import('../src/components/ui/tooltip')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const doc = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`
const frame = (id: string, name: string, body: string, pageId: string, x = 0) =>
  ({ id, canvasId: 'c1', name, pageId, x, y: 0, width: 100, height: 100, html: doc(body) }) as Frame

let container: HTMLDivElement
let root: Root
/* the canvas page's own shortcuts, which listen on window */
const reachedWindow = vi.fn()
const store = () => useStore.getState()

const field = (label = 'Find') => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
const button = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[data-slot="find"] button')].find(
    (b) => b.getAttribute('aria-label') === label || b.textContent === label,
  )!
const count = () => container.querySelector('[data-slot="find-count"]')?.textContent
const current = () => container.querySelector('[data-find-row][aria-current="true"]')?.textContent
const results = () => [...container.querySelectorAll('[data-find-row]')].map((el) => el.textContent)
const textOf = (id: string) =>
  new DOMParser().parseFromString(store().canvas!.frames.find((f) => f.id === id)!.html, 'text/html').body.textContent

function type(el: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function press(el: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => void el.dispatchEvent(event))
  return event
}

/** Opens the options menu and picks one of its rows; `null` only reads them. */
function choose(label: string | null) {
  press(button('Find options'), 'Enter')
  const items = [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')]
  const rows = items.map((el) => `${el.getAttribute('aria-checked') === 'true' ? '✓ ' : ''}${el.textContent}`)
  if (label) act(() => items.find((el) => el.textContent.startsWith(label))!.click())
  return rows
}

describe('Find in the Layers tab', () => {
  beforeEach(() => {
    updateFrame.mockClear()
    reachedWindow.mockClear()
    window.addEventListener('keydown', reachedWindow)
    store().setCanvas(null)
    store().setCanvas({
      id: 'c1',
      name: 'Canvas',
      pages: [
        { id: 'p1', name: 'Marketing' },
        { id: 'p2', name: 'Plans' },
      ],
      frames: [
        frame('f1', 'Landing', '<h1>Pick a plan</h1><p>One plan or more plans</p>', 'p1'),
        frame('f2', 'Footer', '<p data-doop-locked="true">Your plan</p><p>plan b</p>', 'p1', 200),
        frame('f3', 'Plan details', '<p>plan</p>', 'p2'),
      ],
    } as Canvas)
    useStore.setState({ selectedId: null, selectedIds: [], selectedElement: null, layersOpen: true })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() =>
      root.render(
        <TooltipProvider>
          <LayersPanel onAddFrame={() => {}} />
        </TooltipProvider>,
      ),
    )
  })

  afterEach(() => {
    window.removeEventListener('keydown', reachedWindow)
    act(() => root.unmount())
    container.remove()
  })

  it('takes the place of the lists, with the keyboard in its field, and Esc brings them back', () => {
    expect(container.querySelector('[role="tree"]')).not.toBeNull()
    act(() => store().openFind('find'))
    expect(container.querySelector('[role="tree"]')).toBeNull()
    expect(document.activeElement).toBe(field())
    press(field(), 'Escape')
    expect(container.querySelector('[role="tree"]')).not.toBeNull()
    expect(reachedWindow).not.toHaveBeenCalled()
  })

  it('steps through layers and text from the first result, picking each and flying to its frame', () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    /* 3 in Landing and 2 in Footer; the page Plans and its frame are listed apart */
    expect(count()).toBe('5 results')
    press(field(), 'Enter')
    expect(count()).toBe('1 of 5')
    expect(current()).toBe('Pick a plan')
    expect(store().selectedElement).toMatchObject({ frameId: 'f1', selector: expect.stringContaining('h1') })
    expect(store().flyTo).toMatchObject({ frameId: 'f1' })
    press(field(), 'ArrowDown')
    expect(count()).toBe('2 of 5')
    press(field(), 'Enter', { shiftKey: true })
    press(field(), 'Enter', { shiftKey: true })
    expect(count()).toBe('5 of 5')
    expect(current()).toBe('plan b')
    expect(store().activePageId).toBe('p1')
    expect(reachedWindow.mock.calls.filter(([e]) => (e as KeyboardEvent).key === 'ArrowDown')).toEqual([])
  })

  it('opens another page from its result, and searches inside that page then', () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    act(() => container.querySelector<HTMLElement>('[data-find-row="frame"]:last-of-type')!.click())
    expect(store()).toMatchObject({ activePageId: 'p2', selectedId: 'f3', selectedElement: null })
    expect(count()).toBe('1 of 2')
    expect(current()).toBe('Plan details')
  })

  it('takes ↩ to another page only when this one has no result', () => {
    act(() => store().openFind('find'))
    type(field(), 'details')
    expect(count()).toBeUndefined()
    press(field(), 'Enter')
    expect(store()).toMatchObject({ activePageId: 'p2', selectedId: 'f3' })
    expect(count()).toBe('1 of 1')
  })

  it('answers the Edit menu’s Find next and previous', () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    act(() => store().requestFindStep(1))
    expect(count()).toBe('1 of 5')
    act(() => store().requestFindStep(-1))
    expect(count()).toBe('5 of 5')
  })

  it('brings the Layers tab back to step when Find next is picked from another tab', () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    act(() => store().setLayersTab('components'))
    expect(field()).toBeNull()
    act(() => store().requestFindStep(1))
    expect(count()).toBe('1 of 5')
    act(() => store().requestFindStep(1))
    expect(count()).toBe('2 of 5')
  })

  it('draws the rest of a long list as it is scrolled, this page first and then the others', () => {
    const many = (page: string, n: number) =>
      Array.from({ length: n }, (_, i) => frame(`${page}-${i}`, `Offer ${page} ${i}`, '', page, i * 200))
    act(() =>
      useStore.setState((s) => ({ canvas: { ...s.canvas!, frames: [...many('p1', 250), ...many('p2', 250)] } })),
    )
    act(() => store().openFind('find'))
    type(field(), 'offer')
    const list = container.querySelector('[data-slot="find"] [data-slot="panel-body"]')!
    const scroll = () => act(() => void list.dispatchEvent(new Event('scroll')))
    expect(results()).toHaveLength(200)
    scroll()
    /* the other page's heading is a row too */
    expect(results()).toHaveLength(400)
    expect(results()).toContain('Offer p1 249')
    scroll()
    expect(results()).toHaveLength(501)
    expect(results().at(-1)).toBe('Offer p2 249')
    type(field(), 'offer p')
    expect(results()).toHaveLength(200)
  })

  it('narrows to a kind from the options menu, which counts each on this page', async () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    const rows = choose('Frame')
    expect(rows.slice(2)).toEqual([
      '✓ All5',
      'Text5',
      'Frame / Group',
      'Component',
      'Instance',
      'Image',
      'Shape',
      'Match case',
      'Whole words',
    ])
    expect(results()).toEqual(['Plans', 'Plan details'])
    /* the menu hands focus on a tick after it closes */
    await vi.waitFor(() => expect(document.activeElement === field()).toBe(true))
    choose('Text')
    expect(count()).toBe('5 results')
    expect(results()).not.toContain('Plan details')
  })

  it('matches case and whole words from the menu', () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    choose('Whole words')
    /* "plans" is another word */
    expect(count()).toBe('4 results')
    choose('Match case')
    expect(results()).not.toContain('Plan details')
  })

  it('keeps Find open when Esc or an arrow key is the menu’s', () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    press(button('Find options'), 'Enter')
    const menu = document.querySelector('[role="menu"]')!
    press(menu, 'ArrowDown')
    expect(count()).toBe('5 results')
    press(menu, 'Escape')
    expect(store().find).not.toBeNull()
  })

  it('replaces the current match and goes to the next, passing a locked one over', () => {
    act(() => store().openFind('replace'))
    type(field(), 'plan')
    type(field('Replace with'), 'tier')
    const replace = field('Replace with')
    /* with none current yet, the first press only goes to it */
    press(replace, 'Enter')
    expect(updateFrame).not.toHaveBeenCalled()
    press(replace, 'Enter')
    expect(textOf('f1')).toBe('Pick a tierOne plan or more plans')
    expect(current()).toBe('One plan or more plans')
    press(replace, 'Enter')
    press(replace, 'Enter')
    expect(textOf('f1')).toBe('Pick a tierOne tier or more tiers')
    expect(current()).toBe('plan b')
    press(replace, 'Enter')
    expect(textOf('f2')).toBe('Your plantier b')
  })

  it('puts the keyboard back in the field once nothing is left to replace, as the buttons that had it go off', () => {
    act(() => store().openFind('replace'))
    type(field(), 'plan')
    type(field('Replace with'), 'tier')
    act(() => {
      button('Replace all').focus()
      button('Replace all').click()
    })
    expect(button('Replace all').disabled).toBe(true)
    expect(document.activeElement === field()).toBe(true)
    type(field(), 'pick')
    act(() => button('Replace').click())
    act(() => {
      button('Replace').focus()
      button('Replace').click()
    })
    expect(textOf('f1')).toBe('tier a tierOne tier or more tiers')
    expect(document.activeElement === field()).toBe(true)
  })

  it('goes to the match after the new text, also when that text joins its neighbours into a match', () => {
    const put = (body: string) =>
      act(() => useStore.setState((s) => ({ canvas: { ...s.canvas!, frames: [frame('f1', 'Landing', body, 'p1')] } })))
    put('<p>aaa</p><p>aa</p>')
    act(() => store().openFind('replace'))
    type(field(), 'aa')
    type(field('Replace with'), 'a')
    const replace = field('Replace with')
    press(replace, 'Enter')
    press(replace, 'Enter')
    expect(count()).toBe('2 of 2')
    expect(store().selectedElement?.selector).toContain('nth-of-type(2)')
    press(replace, 'Enter')
    expect(store().canvas!.frames[0]!.html).toContain('<p>aa</p><p>a</p>')
    /* the only match left was made by a replacement: it is listed, not gone to */
    put('<p>aaa</p>')
    expect(count()).toBe('1 of 1')
    press(replace, 'Enter')
    expect(store().canvas!.frames[0]!.html).toContain('<p>aa</p>')
    expect(count()).toBe('1 result')
  })

  it('goes on past a replacement that holds the query itself', () => {
    act(() => store().openFind('replace'))
    type(field(), 'plan')
    type(field('Replace with'), 'plan plan')
    const replace = field('Replace with')
    press(replace, 'Enter')
    press(replace, 'Enter')
    press(replace, 'Enter')
    expect(textOf('f1')).toBe('Pick a plan planOne plan plan or more plans')
  })

  it('replaces every match on the page at once, leaving locked text and other pages', () => {
    act(() => store().openFind('replace'))
    type(field(), 'plan')
    type(field('Replace with'), 'tier')
    act(() => button('Replace all').click())
    expect(textOf('f1')).toBe('Pick a tierOne tier or more tiers')
    expect(textOf('f2')).toBe('Your plantier b')
    expect(textOf('f3')).toBe('plan')
  })

  it('switches between Find and Replace from the menu or the shortcuts, and leaves Replace for another kind', () => {
    act(() => store().openFind('find'))
    expect(field('Replace with')).toBeNull()
    choose('Replace')
    expect(field('Replace with')).not.toBeNull()
    expect(
      choose('Image')
        .filter((row) => row.startsWith('✓'))
        .map((row) => row.slice(0, 6)),
    ).toEqual(['✓ Repl', '✓ Text'])
    expect(field('Replace with')).toBeNull()
    act(() => store().openFind('replace'))
    expect(field('Replace with')).not.toBeNull()
    act(() => store().openFind('find'))
    expect(field('Replace with')).toBeNull()
  })

  it('hears a shortcut pressed again within the same millisecond', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1)
    act(() => store().openFind('find'))
    act(() => store().openFind('replace'))
    expect(field('Replace with')).not.toBeNull()
    act(() => store().openFind('find'))
    expect(field('Replace with')).toBeNull()
    clock.mockRestore()
  })

  it('offers no replace to someone who cannot edit', () => {
    act(() => useStore.setState((s) => ({ canvas: { ...s.canvas!, role: 'view' } })))
    act(() => store().openFind('replace'))
    expect(field()).not.toBeNull()
    expect(field('Replace with')).toBeNull()
    expect(choose(null)[0]).toBe('✓ All')
  })

  it('starts again from the last query', () => {
    act(() => store().openFind('find'))
    type(field(), 'plan')
    press(field(), 'Escape')
    act(() => store().openFind('find'))
    expect(field().value).toBe('plan')
    expect(count()).toBe('5 results')
  })
})

describe('Find and the panel it opens in', () => {
  it('opens a collapsed panel for as long as Find is open', () => {
    useStore.setState({ layersOpen: false, layersTab: 'tokens', find: null })
    store().openFind('find')
    expect(store()).toMatchObject({ layersOpen: true, layersTab: 'layers' })
    store().openFind('replace')
    store().closeFind()
    expect(store()).toMatchObject({ layersOpen: false, find: null })
  })

  it('leaves an open panel open, and ends with a panel that is collapsed', () => {
    useStore.setState({ layersOpen: true, find: null })
    store().openFind('find')
    store().closeFind()
    expect(store().layersOpen).toBe(true)
    store().openFind('find')
    store().setLayersOpen(false)
    expect(store().find).toBeNull()
  })
})
