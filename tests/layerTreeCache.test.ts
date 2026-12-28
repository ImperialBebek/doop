// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { componentContextOf } from '../src/lib/components'
import {
  elementHtml,
  holdingLayerTrees,
  isElementHidden,
  isElementLocked,
  layerTreeOf,
  readDocument,
  releaseLayerTrees,
  setElementHidden,
  type LayerNode,
} from '../src/lib/layers'
import { elementPath } from '../shared/elementPath'

const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`
const P = 'p:nth-of-type(1)'

describe('one parse per frame HTML', () => {
  let parses: MockInstance
  beforeEach(() => {
    parses = vi.spyOn(DOMParser.prototype, 'parseFromString')
  })
  afterEach(() => parses.mockRestore())

  it('hands every reader of a frame the same tree until its HTML changes', () => {
    const frame = { id: 'one', html: page('<p>hello</p>') }
    const tree = layerTreeOf(frame)
    expect(layerTreeOf({ ...frame })).toBe(tree)
    expect(parses).toHaveBeenCalledTimes(1)

    const edited = { ...frame, html: page('<p>hello</p><p>again</p>') }
    expect(layerTreeOf(edited)).toHaveLength(2)
    expect(layerTreeOf(edited)).toBe(layerTreeOf(edited))
    expect(parses).toHaveBeenCalledTimes(2)
  })

  it('answers a menu’s questions about the tree’s HTML without parsing it again', () => {
    const html = page('<div data-doop-locked=""><p data-doop-instance="card">hello</p></div>')
    layerTreeOf({ id: 'menu', html })
    parses.mockClear()
    expect(isElementHidden(html, `div > ${P}`)).toBe(false)
    expect(isElementLocked(html, `div > ${P}`)).toBe(true)
    expect(isElementLocked(html, `div > ${P}`, true)).toBe(false)
    expect(elementHtml(html, `div > ${P}`)).toContain('hello')
    const card = { id: 'card', name: 'Card', template: '<p></p>', css: '', head: [], props: [] }
    expect(componentContextOf(html, `div > ${P}`, [card] as never)?.kind).toBe('instance')
    expect(parses).not.toHaveBeenCalled()
  })

  it('keeps the shared document out of a write’s way', () => {
    const html = page('<p>hello</p>')
    const shared = readDocument(html)
    const hidden = setElementHidden(html, P, true)!
    expect(readDocument(html)).toBe(shared)
    expect(isElementHidden(html, P)).toBe(false)
    expect(isElementHidden(hidden, P)).toBe(true)
  })
})

describe('the paths of a tree', () => {
  const paths = (nodes: LayerNode[]): string[] => nodes.flatMap((node) => [node.selector, ...paths(node.children)])

  it('are the ones elementPath gives each element', () => {
    const html = page(
      '<style></style><p class="layer">a</p><div data-doop-defs=""></div><div class="layer" id="b.c"><script></script>' +
        '<p class="layer">b</p><section class="layer"><x:y class="layer">c</x:y></section><p class="layer">d</p></div>' +
        '<div class="layer"><p class="layer">e</p></div>',
    )
    const layers = [...readDocument(html).querySelectorAll('.layer')]
    expect(layers).toHaveLength(8)
    expect(paths(layerTreeOf({ id: 'paths', html }))).toEqual(layers.map(elementPath))
  })

  it('are made without walking the elements side by side for each of them', () => {
    const walked = vi.spyOn(Element.prototype, 'previousElementSibling', 'get')
    expect(layerTreeOf({ id: 'long', html: page('<div><p>row</p></div>'.repeat(300)) })).toHaveLength(300)
    expect(walked.mock.calls.length).toBeLessThan(10)
    walked.mockRestore()
  })
})

describe('the trees kept', () => {
  /* a tree weighs about twice its HTML; the trees no view holds are bounded by 4 MB of it */
  const big = (id: string, mb: number) => ({ id, html: page(`<p>${'x'.repeat(mb * 1024 * 1024)}</p>`) })

  it('keeps the trees a view holds past 4 MB, whatever else is read between its walks', () => {
    const frames = [big('w1', 1.5), big('w2', 1.5), big('w3', 1.5), big('w4', 1.5)]
    const trees = holdingLayerTrees('walk', () => frames.map(layerTreeOf))
    layerTreeOf(big('elsewhere', 1.5))
    const parses = vi.spyOn(DOMParser.prototype, 'parseFromString')
    const edited = { ...frames[1]!, html: page('<p>edited</p>') }
    const again = holdingLayerTrees('walk', () => [frames[0]!, edited, frames[2]!, frames[3]!].map(layerTreeOf))
    expect(parses).toHaveBeenCalledTimes(1)
    parses.mockRestore()
    for (const i of [0, 2, 3]) expect(again[i]).toBe(trees[i])
    releaseLayerTrees('walk')
  })

  it('walks a thousand held frames past 4 MB without scanning the others on every read', () => {
    const frames = Array.from({ length: 1000 }, (_, i) => ({
      id: `many${i}`,
      html: page(`<p>${i}</p><!--${'x'.repeat(4500)}-->`),
    }))
    const walk = () => holdingLayerTrees('many', () => frames.map(layerTreeOf))
    const trees = walk()
    const started = performance.now()
    for (let i = 0; i < 50; i++) expect(walk()[999]).toBe(trees[999])
    /* some 10 ms here; a scan of the cache on every read took seconds */
    expect(performance.now() - started).toBeLessThan(500)
    releaseLayerTrees('many')
  })

  it('drops the least recently read trees no view holds once their HTML passes 4 MB', () => {
    const [a, b, c] = [big('a', 1.5), big('b', 1.5), big('c', 1.5)]
    const trees = [a, b, c].map(layerTreeOf)
    expect(layerTreeOf(b)).toBe(trees[1])
    expect(layerTreeOf(c)).toBe(trees[2])
    expect(layerTreeOf(a)).not.toBe(trees[0])

    const huge = big('huge', 5)
    const tree = layerTreeOf(huge)
    expect(layerTreeOf(huge)).toBe(tree)
  })

  it('lets a view’s trees go once it releases them', () => {
    const [x, y, z] = [big('x', 1.5), big('y', 1.5), big('z', 1.5)]
    const trees = holdingLayerTrees('panel', () => [x, y, z].map(layerTreeOf))
    expect(layerTreeOf(x)).toBe(trees[0])
    releaseLayerTrees('panel')
    expect(layerTreeOf(z)).toBe(trees[2])
    expect(layerTreeOf(y)).not.toBe(trees[1])
  })
})
