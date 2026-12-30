// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'
import {
  copyLayer,
  copyLayers,
  copyPicked,
  writePickedClipboard,
  hasElementClip,
  pasteFrameClip,
  pasteLayer,
} from '../src/lib/elementClipboard'
import { copyFrames, hasFrameClip } from '../src/lib/frameClipboard'
import { insertElement } from '../src/lib/layers'
import { useStore } from '../src/lib/store'
import { deleteLayer, duplicateLayers, standaloneSelector } from '../src/lib/layerEdits'
import { clearHistory, redo, undo } from '../src/lib/history'

const createFrame = vi.fn((_canvasId: string, frame: Partial<Frame>) => Promise.resolve({ ...frame, id: 'new' }))
vi.mock('../src/lib/api', () => ({
  api: {
    updateFrame: vi.fn().mockResolvedValue({}),
    createFrame: (canvasId: string, frame: Partial<Frame>) => createFrame(canvasId, frame),
  },
}))
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

const frame: Frame = {
  id: 'f',
  canvasId: 'c',
  name: 'Frame',
  x: 0,
  y: 0,
  width: 300,
  height: 200,
  html: '<div id="source"><label for="field">Name</label><input id="field"></div><p id="target">Target</p>',
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'Tester',
}

beforeEach(() => {
  clearHistory()
  localStorage.clear()
  useStore.getState().setCanvas({ id: 'c', name: 'Canvas', frames: [frame], createdAt: 0, updatedAt: 0 })
})

afterEach(() => vi.restoreAllMocks())

/* a shape drawn on the canvas: a transparent shell holding its one layer */
const shape: Frame = {
  ...frame,
  id: 'shape',
  html: '<!doctype html><html><head></head><body data-doop-canvas-element="true"><div data-doop-drawing="rect" data-name="Rectangle"></div></body></html>',
}

describe('standalone element copy', () => {
  beforeEach(() => {
    createFrame.mockClear()
    useStore.setState({ pendingFrames: {} })
    useStore.getState().setCanvas({ id: 'c', name: 'Canvas', frames: [frame, shape], createdAt: 0, updatedAt: 0 })
  })

  it('copies a picked standalone shape as the element it is, not as a layer of its shell', () => {
    const selector = standaloneSelector(shape)!
    expect(copyPicked(shape, [selector])).toBe(true)
    expect(hasFrameClip()).toBe(true)
    expect(hasElementClip()).toBe(false)
    /* a paste lands nothing inside the original's shell */
    expect(pasteLayer(shape, selector)).toBe(false)
    expect(useStore.getState().canvas!.frames[1]!.html).toBe(shape.html)
  })

  it('still copies a picked layer of an ordinary frame as a layer', () => {
    expect(copyPicked(frame, ['#source'])).toBe(true)
    expect(hasElementClip()).toBe(true)
    expect(hasFrameClip()).toBe(false)
  })

  it('uses the copied shape after a cut and keeps its size, rotation and scoped styles', () => {
    const html =
      '<style>#tag{color:red}</style><body data-doop-canvas-element="true"><div id="tag" data-doop-id="original">Hi</div></body>'
    copyFrames([{ ...shape, html, width: 80, height: 40, rotation: 30 }])
    useStore.getState().removeFrame(shape.id)
    pasteFrameClip('c', frame)
    const result = useStore.getState().canvas!.frames[0]!.html
    const copy = new DOMParser().parseFromString(result, 'text/html').querySelector<HTMLElement>('#tag-copy')!
    expect(copy.style.left).toBe('110px')
    expect(copy.style.top).toBe('80px')
    expect(copy.style.getPropertyValue('rotate')).toBe('30deg')
    expect(copy.hasAttribute('data-doop-id')).toBe(false)
    expect(result).toContain('color: red')
    expect(createFrame).not.toHaveBeenCalled()
  })

  it.each(['locked', 'hidden', 'loading'])('pastes onto the canvas when the target is %s', (condition) => {
    copyFrames([shape])
    if (condition === 'loading') useStore.setState({ pendingFrames: { [frame.id]: true } })
    else useStore.getState().patchFrameLocal(frame.id, { [condition]: true })
    pasteFrameClip('c', frame)
    expect(useStore.getState().canvas!.frames[0]!.html).toBe(frame.html)
    expect(createFrame).toHaveBeenCalledTimes(1)
    expect(createFrame.mock.calls[0]![1].html).toBe(shape.html)
  })

  it('clips a cropped picture at its original bounds inside the frame', () => {
    const html =
      '<body data-doop-canvas-element="true"><img data-doop-drawing="image" style="position:absolute;left:-50%;top:0;width:200%;height:100%;object-fit:cover"></body>'
    copyFrames([{ ...shape, html, width: 100, height: 60 }])
    pasteFrameClip('c', frame)
    const result = useStore.getState().canvas!.frames[0]!.html
    const img = new DOMParser().parseFromString(result, 'text/html').querySelector('img')!
    expect(img.style.left).toBe('-50%')
    expect(img.style.width).toBe('200%')
    expect(img.parentElement!.style.overflow).toBe('hidden')
    expect(img.parentElement!.style.width).toBe('100px')
    expect(img.parentElement!.style.height).toBe('60px')
  })

  it('centres standalone shapes together and keeps their styles separate even with identical ids', async () => {
    const tag = (color: string) =>
      `<style>#tag{color:${color}}</style><body data-doop-canvas-element="true"><div id="tag">${color}</div></body>`
    copyFrames([
      { ...shape, html: tag('red'), x: 90, y: -40, width: 60, height: 40 },
      { ...shape, id: 'other', html: tag('blue'), x: 10, y: 20, width: 40, height: 20 },
    ])
    pasteFrameClip('c', frame)
    const html = useStore.getState().canvas!.frames[0]!.html
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const copies = [...doc.querySelectorAll<HTMLElement>('[id^="tag"]')]
    expect(copies.map((el) => [el.textContent, el.style.left, el.style.top, el.style.width, el.style.height])).toEqual([
      ['red', '160px', '60px', '60px', '40px'],
      ['blue', '80px', '120px', '40px', '20px'],
    ])
    expect(copies.map((el) => el.id)).toEqual(['tag-copy', 'tag-copy-2'])
    const styles = [...doc.querySelectorAll('style')].map((el) => el.textContent)
    expect(styles).toEqual([
      expect.stringMatching(/#tag-copy\b.*color: red/s),
      expect.stringMatching(/#tag-copy-2.*color: blue/s),
    ])
    expect(useStore.getState().selectedElements).toEqual(['#tag-copy', '#tag-copy-2'])
    expect(createFrame).not.toHaveBeenCalled()
    await undo()
    expect(useStore.getState().canvas!.frames[0]!.html).toBe(frame.html)
  })

  it('keeps a mixed copy of shapes and whole frames together on the canvas', () => {
    copyFrames([shape, frame])
    pasteFrameClip('c', frame)
    expect(createFrame).toHaveBeenCalledTimes(2)
    expect(useStore.getState().canvas!.frames[0]!.html).toBe(frame.html)
  })

  it('pastes an unmeasured layer beside a standalone shape without copying comment anchors', async () => {
    const html = '<style>.tag{color:red}</style><p class="tag" data-doop-id="a"><b data-doop-id="b">Hi</b></p>'
    copyLayer({ ...frame, html }, '.tag')
    expect(pasteLayer(shape, standaloneSelector(shape))).toBe(true)
    await vi.waitFor(() => expect(useStore.getState().selectedIds).toEqual(['new']))
    const copy = createFrame.mock.calls[0]![1]
    expect(copy).toMatchObject({ width: 120, height: 120 })
    expect(copy.html).toContain('color: red')
    expect(copy.html).not.toContain('data-doop-id')
    expect(useStore.getState().canvas!.frames[1]!.html).toBe(shape.html)
  })

  it('duplicates a picked standalone shape as a second element on the canvas', async () => {
    const selector = standaloneSelector(shape)!
    useStore.getState().pickElement({ frameId: shape.id, selector })
    duplicateLayers(shape, [selector])
    await vi.waitFor(() => expect(createFrame).toHaveBeenCalledTimes(1))
    expect(createFrame.mock.calls[0]![1]).toMatchObject({ html: shape.html, x: 40, y: 40, width: 300, height: 200 })
    expect(useStore.getState().canvas!.frames[1]!.html).toBe(shape.html)
  })
})

describe('element clipboard', () => {
  it('undoes a rapid paste and delete as separate actions', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000)
    copyLayer(frame, '#source')
    expect(pasteLayer(frame, '#target')).toBe(true)
    const pasted = useStore.getState().canvas!.frames[0]!
    expect(deleteLayer(pasted, '#source-copy')).toBe(true)
    const deleted = useStore.getState().canvas!.frames[0]!.html

    await undo()
    expect(useStore.getState().canvas!.frames[0]!.html).toBe(pasted.html)
    await undo()
    expect(useStore.getState().canvas!.frames[0]!.html).toBe(frame.html)
    await redo()
    expect(useStore.getState().canvas!.frames[0]!.html).toBe(pasted.html)
    await redo()
    expect(useStore.getState().canvas!.frames[0]!.html).toBe(deleted)
  })

  it('pastes one layer after the target, updates references, and selects the copy', () => {
    expect(copyLayer(frame, '#source')).toBe(true)
    expect(pasteLayer(frame, '#target')).toBe(true)
    const html = useStore.getState().canvas!.frames[0]!.html
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.querySelector('#target')?.nextElementSibling?.id).toBe('source-copy')
    expect(doc.querySelector('#source-copy label')?.getAttribute('for')).toBe('field-copy')
    expect(useStore.getState().selectedElement).toEqual({ frameId: 'f', selector: '#source-copy' })
  })

  it('uses the latest destination document and can paste onto blank frame space', () => {
    copyLayer(frame, '#source')
    useStore.getState().patchFrameLocal(frame.id, { html: '<p id="new">Collaborator edit</p>' })
    expect(pasteLayer(frame, null)).toBe(true)
    expect(useStore.getState().canvas!.frames[0]!.html).toContain('Collaborator edit')
  })

  it('refuses a missing target or a locked frame or ancestor', () => {
    copyLayer(frame, '#source')
    expect(pasteLayer(frame, '#missing')).toBe(false)
    useStore.getState().patchFrameLocal(frame.id, { locked: true })
    expect(pasteLayer(frame, null)).toBe(false)
    useStore
      .getState()
      .patchFrameLocal(frame.id, { locked: false, html: '<div data-doop-locked><p id="target"></p></div>' })
    expect(pasteLayer(frame, '#target')).toBe(false)
  })

  it('replaces the other kind of clipboard when copying frames or elements', () => {
    copyFrames([frame])
    copyLayer(frame, '#source')
    expect(hasFrameClip()).toBe(false)
    expect(hasElementClip()).toBe(true)
    copyFrames([frame])
    expect(hasElementClip()).toBe(false)
    expect(hasFrameClip()).toBe(true)
  })

  it('gives each paste a scope of its own, with the carried sheet renamed to match', () => {
    const styled: Frame = {
      ...frame,
      id: 'styled',
      html: '<!doctype html><html><head><style>.hi{color:red}</style></head><body><p class="hi">x</p></body></html>',
    }
    const other: Frame = {
      ...frame,
      id: 'other',
      html: '<!doctype html><html><head></head><body><b>y</b></body></html>',
    }
    useStore.getState().setCanvas({ id: 'c', name: 'Canvas', frames: [styled, other], createdAt: 0, updatedAt: 0 })
    copyLayer(styled, '.hi')
    expect(pasteLayer(other, null)).toBe(true)
    expect(
      pasteLayer(
        useStore.getState().canvas!.frames.find((f) => f.id === 'other')!,
        null,
      ),
    ).toBe(true)
    const html = useStore.getState().canvas!.frames.find((f) => f.id === 'other')!.html
    const scopes = [...html.matchAll(/<p class="hi" data-doop-carried-scope="(\w+)"/g)].map((m) => m[1])
    expect(scopes).toHaveLength(2)
    expect(new Set(scopes).size).toBe(2)
    for (const scope of scopes)
      expect(html).toContain(`[data-doop-carried-scope="${scope}"] *):is(.hi) { color: red; }`)
  })

  it('gives each copied root its own scope, with the CSS collected for it alone', () => {
    const styled: Frame = {
      ...frame,
      id: 'styled',
      html: '<!doctype html><html><head><style>.red{--ink:red} .blue{--ink:blue} .card{color:var(--ink)}</style></head><body><div class="red"><p class="card">a</p></div><div class="blue"><p class="card">b</p></div></body></html>',
    }
    const other: Frame = {
      ...frame,
      id: 'other',
      html: '<!doctype html><html><head></head><body><b>y</b></body></html>',
    }
    useStore.getState().setCanvas({ id: 'c', name: 'Canvas', frames: [styled, other], createdAt: 0, updatedAt: 0 })
    expect(copyLayers(styled, ['.red > .card', '.blue > .card'])).toBe(true)
    expect(pasteLayer(other, null)).toBe(true)
    const html = useStore.getState().canvas!.frames.find((f) => f.id === 'other')!.html
    const scopes = [...html.matchAll(/<p class="card" data-doop-carried-scope="(\w+)">/g)].map((m) => m[1]!)
    expect(scopes).toHaveLength(2)
    expect(html).toContain(`[data-doop-carried-scope="${scopes[0]}"] {\n  --ink: red;`)
    expect(html).toContain(`[data-doop-carried-scope="${scopes[1]}"] {\n  --ink: blue;`)
  })

  it('keeps SVG paint references inside the pasted artwork', () => {
    const svg =
      '<svg id="art"><defs><linearGradient id="paint"></linearGradient></defs><rect fill="url(#paint)"></rect></svg>'
    const inserted = insertElement(svg, '#art', svg)!
    const doc = new DOMParser().parseFromString(inserted.html, 'text/html')
    expect(doc.querySelector('#art-copy rect')?.getAttribute('fill')).toBe('url(#paint-copy)')
  })

  it.each([
    ['tr', '<table><tbody><tr id="source"><td>First</td></tr><tr id="target"><td>Second</td></tr></tbody></table>'],
    ['td', '<table><tbody><tr><td id="source">First</td><td id="target">Second</td></tr></tbody></table>'],
    [
      'tbody',
      '<table><tbody id="source"><tr><td>First</td></tr></tbody><tbody id="target"><tr><td>Second</td></tr></tbody></table>',
    ],
  ])('copies and pastes a %s in its existing table', (tag, html) => {
    const table = { ...frame, html: html }
    useStore.getState().patchFrameLocal(frame.id, { html: table.html })
    expect(copyLayer(table, '#source')).toBe(true)
    expect(pasteLayer(table, '#target')).toBe(true)
    const doc = new DOMParser().parseFromString(useStore.getState().canvas!.frames[0]!.html, 'text/html')
    const copy = doc.querySelector('#source-copy')!
    expect(copy.localName).toBe(tag)
    expect(copy.textContent).toBe('First')
    expect(doc.querySelector('#target')?.nextElementSibling).toBe(copy)
  })

  it('rejects markup that would be lost or rearranged on serialization', () => {
    expect(insertElement('<p id="target"></p>', '#target', '<tr><td>cell</td></tr>')).toBeNull()
    expect(insertElement('<p id="target"></p>', '#target', '<div>A</div><div>B</div>')).toBeNull()
    expect(insertElement('<p id="target"></p>', '#target', 'lost text<div>A</div>')).toBeNull()
  })
})

describe('capture layer copies', () => {
  const reset = ':where([data-capture-style]){font-family:inherit;color:inherit}'
  const font = '@font-face{font-family:CaptureFont;src:url(https://example.test/font.woff2)}'
  const body = '<main data-capture-style="0"><p data-capture-style="1" id="label">Title</p></main>'
  const rules =
    '[data-capture-style="0"]{font-family:CaptureFont;color:rebeccapurple;width:800px}[data-capture-style="1"]{padding:7px}[data-capture-style="2"]{opacity:0.23}'
  const dest = { ...frame, id: 'dest', html: '<main id="destination"></main>' }
  function mount(head: string, markup = body) {
    const source = { ...frame, html: '<html><head>' + head + '</head><body>' + markup + '</body></html>' }
    useStore.getState().setCanvas({ id: 'c', name: 'Canvas', frames: [source, dest], createdAt: 0, updatedAt: 0 })
    return source
  }
  it('carries inherited inline colors and font faces, but leaves parent geometry behind', () => {
    const source = mount(
      '<style>' + reset + font + '</style>',
      body.replace('<main ', '<main style="width:800px;font-family:CaptureFont;color:rebeccapurple" '),
    )
    expect(copyLayer(source, '#label')).toBe(true)
    expect(pasteLayer(dest, '#destination')).toBe(true)
    const result = useStore.getState().canvas!.frames.find((f) => f.id === 'dest')!.html
    expect(result).toContain('rebeccapurple')
    expect(result).toContain('@font-face')
    expect(result).not.toContain('800px')
  })
  it('keeps a nested color override when copying a child out of an already transferred group', () => {
    const source = mount(
      '<style>' + reset + '.unused{}[data-capture-style="0"]{color:red}[data-capture-style="1"]{color:blue}</style>',
      '<main data-capture-style="0"><section id="group" data-capture-style=""><p data-capture-style="1"><span class="inner" data-capture-style="">Title</span></p></section></main>',
    )
    expect(copyLayer(source, '#group')).toBe(true)
    expect(pasteLayer(dest, '#destination')).toBe(true)
    const transferred = useStore.getState().canvas!.frames.find((f) => f.id === dest.id)!
    expect(copyLayer(transferred, '.inner')).toBe(true)
    const next = { ...dest, id: 'next' }
    useStore.getState().upsertFrame(next)
    expect(pasteLayer(next, '#destination')).toBe(true)
    const html = useStore.getState().canvas!.frames.find((f) => f.id === next.id)!.html
    expect(html).toMatch(/color:\s*blue/)
  })
  it('keeps the previous clipboard and skips the cut when its stylesheet fails to load', async () => {
    const { pendingCanvasCopy } = await import('../src/lib/canvasClipboard')
    const source = mount('<link rel="stylesheet" href="/a/cut-fails.css">')
    const remove = vi.fn()
    expect(copyLayer(frame, '#source')).toBe(true)
    const { ELEMENT_CLIP_KEY } = await import('../src/lib/clipboardKeys')
    const previous = localStorage.getItem(ELEMENT_CLIP_KEY)
    expect(previous).toContain('source')
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
    const data = new DataTransfer()
    writePickedClipboard(source, ['#label'], data, remove)
    expect(await pendingCanvasCopy(data.getData('text/plain'))).toBe(false)
    expect(remove).not.toHaveBeenCalled()
    expect(localStorage.getItem(ELEMENT_CLIP_KEY)).toBe(previous)
  })
  it('cancels a pending cut when navigation drops its stylesheet cache', async () => {
    const { pendingCanvasCopy } = await import('../src/lib/canvasClipboard')
    const { clearCaptureStyles } = await import('../src/lib/captureStyleAssets')
    const source = mount('<link rel="stylesheet" href="/a/navigating.css">')
    let resolveStyles!: (value: Response) => void
    const response = new Promise<Response>((resolve) => {
      resolveStyles = resolve
    })
    vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(response)
    const data = new DataTransfer()
    const remove = vi.fn()
    const previous = localStorage.getItem('doop:clipboard-token')
    writePickedClipboard(source, ['#label'], data, remove)
    const done = pendingCanvasCopy(data.getData('text/plain'))
    clearCaptureStyles()
    resolveStyles(new Response(rules, { headers: { 'Content-Type': 'text/css' } }))
    expect(await done).toBe(false)
    expect(remove).not.toHaveBeenCalled()
    expect(localStorage.getItem('doop:clipboard-token')).toBe(previous)
  })
  it('loads a cold stylesheet before committing the clipboard and carries only the selected rules', async () => {
    const { pendingCanvasCopy } = await import('../src/lib/canvasClipboard')
    const source = mount(
      '<meta http-equiv="Content-Security-Policy" content="style-src https://canonical.example/a/copy.css"><link rel="stylesheet" href="https://canonical.example/a/copy.css">',
    )
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(reset + font + rules, { headers: { 'Content-Type': 'text/css' } }))
    const data = new DataTransfer()
    expect(writePickedClipboard(source, ['#label'], data)).toBe(true)
    expect(await pendingCanvasCopy(data.getData('text/plain'))).toBe(true)
    expect(fetcher).toHaveBeenCalledWith(new URL('/a/copy.css', location.origin).href, {
      credentials: 'omit',
      redirect: 'error',
    })
    expect(pasteLayer(dest, '#destination')).toBe(true)
    const result = useStore.getState().canvas!.frames.find((f) => f.id === 'dest')!.html
    expect(result).toContain('rebeccapurple')
    expect(result).toContain('7px')
    expect(result).toContain('@font-face')
    expect(result).not.toMatch(/800px|0\.23|copy\.css/)
  })
})
