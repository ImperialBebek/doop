// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  createTextIndex,
  findInCanvas,
  isResult,
  narrow,
  typeOf,
  type FindRequest,
  type FindRow,
} from '../src/lib/find'
import { blankComponent } from '../shared/framePipeline'
import type { Frame } from '../shared/types'

const doc = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

function frame(id: string, name: string, pageId: string | undefined, body = '', x = 0): Frame {
  return { id, name, pageId, x, y: 0, width: 100, height: 100, html: body && doc(body) } as Frame
}

const pages = [
  { id: 'p1', name: 'Onboarding' },
  { id: 'p2', name: 'Checkout' },
  { id: 'p3', name: 'Settings' },
]
const frames = [
  frame('a', 'Sign in', 'p1'),
  frame('b', 'Checkout — cart', 'p2', '', 400),
  frame('c', 'Checkout — payment', 'p2'),
  frame('d', 'Profile', 'p3'),
]

function search(
  query: string,
  {
    all = frames,
    open = 'p1',
    matchCase = false,
    wholeWords = false,
    components,
  }: FindRequest['options'] & {
    all?: Frame[]
    open?: string
    components?: FindRequest['canvas']['components']
  } = {},
) {
  return findInCanvas({
    canvas: { id: 'c1', pages, components },
    frames: all,
    activePageId: open,
    pageFrames: all.filter((f) => (f.pageId ?? 'p1') === open),
    query,
    options: { matchCase, wholeWords },
    index: createTextIndex(),
  })
}

/** Everything found, the open page's before the others'. */
function find(...args: Parameters<typeof search>): FindRow[] {
  const { here, elsewhere } = search(...args)
  return [...here, ...elsewhere]
}

/** Each row as a short line: its kind and what it says, a heading (not a result itself) in brackets. */
function lines(rows: FindRow[]): string[] {
  return rows.map((row) => {
    const text =
      row.kind === 'page'
        ? row.page.name
        : row.kind === 'frame'
          ? row.frame.name
          : row.kind === 'layer'
            ? row.name
            : row.match.before + row.match.text + row.match.after
    return isResult(row) ? `${row.kind} ${text}` : `[${row.kind} ${text}]`
  })
}

describe('names across the pages', () => {
  it('finds nothing for an empty or blank query', () => {
    expect(find('')).toEqual([])
    expect(find('   ')).toEqual([])
  })

  it('lists frames under their page in reading order, ignoring case', () => {
    expect(lines(find('CHECKOUT'))).toEqual(['page Checkout', 'frame Checkout — payment', 'frame Checkout — cart'])
  })

  it('heads frames with a page that did not match itself, and lists a page that did without frames', () => {
    expect(lines(find('in', { open: 'p2' }))).toEqual(['page Onboarding', 'frame Sign in', 'page Settings'])
    expect(lines(find('profile'))).toEqual(['[page Settings]', 'frame Profile'])
  })

  it('keeps the open page apart, with no heading unless its own name matched', () => {
    const all = [frame('a', 'Card A', 'p1'), frame('b', 'Card B', 'p3')]
    const { here, elsewhere } = search('card', { all, open: 'p3' })
    expect(lines(here)).toEqual(['frame Card B'])
    expect(lines(elsewhere)).toEqual(['[page Onboarding]', 'frame Card A'])
    expect(lines(search('settings', { all, open: 'p3' }).here)).toEqual(['page Settings'])
  })

  it('puts a frame without a page on the first page', () => {
    expect(lines(find('loose', { all: [frame('e', 'Loose', undefined)], open: 'p2' }))).toEqual([
      '[page Onboarding]',
      'frame Loose',
    ])
  })

  it('marks the name’s own letters when lowercasing would change its length', () => {
    const rows = find('dea', { all: [frame('i', 'İdea board', 'p1')] })
    expect(rows.at(-1)).toMatchObject({ kind: 'frame', match: { start: 1, end: 4 } })
  })

  it('takes the query literally, and matches case when asked', () => {
    const all = [frame('r', 'Cart (v2)', 'p1')]
    expect(lines(find('(v2', { all }))).toContain('frame Cart (v2)')
    expect(find('.*', { all })).toEqual([])
    expect(find('cart', { all, matchCase: true })).toEqual([])
  })
})

describe('inside the open page', () => {
  const body =
    '<header class="price-bar"><h1>Prices</h1></header>' +
    '<p>All <b>price</b> plans, by price</p>' +
    '<section data-doop-name="Price table"><button>Buy</button></section>'
  const all = [frame('f', 'Landing', 'p1', body), frame('g', 'Price list', 'p2', '<p>price</p>')]

  it('lists layers and text in document order under their frame, and only names on other pages', () => {
    expect(lines(find('price', { all }))).toEqual([
      '[frame Landing]',
      'layer header.price-bar',
      'text Prices',
      'text price',
      'text plans, by price',
      'layer Price table',
      '[page Checkout]',
      'frame Price list',
    ])
  })

  it('narrows to one kind, keeping the headings of what is left, unmarked', () => {
    const kinds = [
      frame(
        'f',
        'Card page',
        'p1',
        '<section class="card"><h2>Card</h2><img class="card-photo"><svg data-doop-drawing="1" data-name="Card icon"></svg></section>',
      ),
      frame('g', 'Card list', 'p2'),
    ]
    const { here, elsewhere } = search('card', { all: kinds })
    const only = (type: string) => lines(narrow(here, (row) => typeOf(row) === type))
    expect(only('text')).toEqual(['[frame Card page]', 'text Card'])
    expect(only('image')).toEqual(['[frame Card page]', 'layer img.card-photo'])
    expect(only('shape')).toEqual(['[frame Card page]', 'layer Card icon'])
    expect(only('frame')).toEqual(['frame Card page', 'layer section.card'])
    expect(only('component')).toEqual([])
    expect(lines(narrow(elsewhere, (row) => typeOf(row) === 'frame'))).toEqual(['[page Checkout]', 'frame Card list'])
    expect(narrow(elsewhere, (row) => typeOf(row) === 'text')).toEqual([])
  })

  it('matches whole words when asked, in names and in text', () => {
    expect(lines(find('price', { all, wholeWords: true }))).toEqual([
      '[frame Landing]',
      'layer header.price-bar',
      'text price',
      'text plans, by price',
      'layer Price table',
      '[page Checkout]',
      'frame Price list',
    ])
  })

  it('finds an unnamed text layer by its tag, with its text beside it, and lists its words once', () => {
    expect(find('h1', { all }).at(-1)).toMatchObject({ kind: 'layer', name: 'h1', context: 'Prices' })
    expect(lines(find('prices', { all })).filter((line) => line.endsWith('Prices'))).toEqual(['text Prices'])
    expect(find('button', { all }).at(-1)).toMatchObject({ kind: 'layer', name: 'button', context: 'Buy' })
  })

  it('says which layer another sits in', () => {
    const nested = [frame('f', 'Landing', 'p1', '<nav id="top"><div class="logo"><i></i></div></nav>')]
    expect(find('logo', { all: nested }).at(-1)).toMatchObject({ name: 'div.logo', context: 'nav#top' })
  })

  it('calls an instance by its component’s name', () => {
    const instance = [frame('f', 'Landing', 'p1', '<div data-doop-instance="k1"><span>Go</span></div>')]
    const button = blankComponent(() => 'k1', { name: 'Primary button', by: 'Ada' })
    const components = [{ ...button, template: '<div data-doop-part="r"></div>' }]
    expect(find('primary', { all: instance, components }).at(-1)).toMatchObject({
      kind: 'layer',
      name: 'Primary button',
      node: { component: 'instance' },
    })
    expect(typeOf(find('primary', { all: instance, components }).at(-1)!)).toBe('instance')
  })

  it('lists a shape on the canvas once, as its frame', () => {
    const shape = frame('s', 'Box', 'p1')
    shape.html =
      '<!doctype html><html><head></head><body data-doop-canvas-element="true"><div data-doop-name="Box"></div></body></html>'
    const rows = find('box', { all: [shape] }).filter(isResult)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'frame', shape: { label: 'Box' } })
    expect(typeOf(rows[0]!)).toBe('shape')
  })

  it('looks through a canvas that has no page list yet', () => {
    const only = frame('f', 'Landing', undefined, '<p>hello</p>')
    const { here } = findInCanvas({
      canvas: { id: 'c1', pages: undefined },
      frames: [only],
      activePageId: null,
      pageFrames: [only],
      query: 'hello',
      options: {},
      index: createTextIndex(),
    })
    expect(lines(here)).toEqual(['[frame Landing]', 'text hello'])
  })
})

describe('the text index', () => {
  it('reads a frame’s HTML once per change, and lets go of a frame no longer searched', () => {
    const index = createTextIndex()
    const before = frame('f', 'Landing', 'p1', '<p>one</p>')
    const runs = index.runs(before)
    expect(index.runs({ ...before, x: 50 })).toBe(runs)
    expect(index.runs({ ...before, html: doc('<p>two</p>') })[0]!.text).toBe('two')
    index.retain([])
    expect(index.runs(before)).not.toBe(runs)
  })
})
