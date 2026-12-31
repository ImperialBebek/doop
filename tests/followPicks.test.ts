// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Frame, WireCanvas } from '../shared/types'
import { followPicks } from '../src/lib/followPicks'
import { getIdentity } from '../src/lib/identity'
import { beginLocalEdit, noteLocalHtml, resetLocalEdits } from '../src/lib/localEdits'
import { pickedSelectors, useStore } from '../src/lib/store'
import { upsertRoomFrame } from '../src/lib/ws'

/* What stays picked in a frame that somebody else has changed (src/lib/followPicks.ts), and that every way their
   version comes in asks it (src/lib/store.ts). */

const doc = (body: string, head = '') => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`
const BODY = 'body:nth-of-type(1)'
const p = (nth: number, inside = BODY) => `${inside} > p:nth-of-type(${nth})`
const section = (nth: number) => `${BODY} > section:nth-of-type(${nth})`

/** where the layer at this selector is after the change, null when nobody can say */
const after = (before: string, now: string, selector: string) =>
  followPicks(doc(before), doc(now), [selector])[0] ?? null

describe('a layer without an id', () => {
  const PRICE = '<p>Price 10</p>'

  it.each([
    ['another is added above it', `<p>Above</p><p>Headline</p>${PRICE}`],
    ['another is added below it', `<p>Headline</p>${PRICE}<p>Below</p>`],
    ['it is removed', PRICE],
    ['another says something else', '<p>Headline</p><p>Price 20</p>'],
    ['it is given another look', `<p style="color:red">Headline</p>${PRICE}`],
    ['the frame is emptied', ''],
  ])('is not known any more when %s', (_what, now) => {
    expect(after(`<p>Headline</p>${PRICE}`, now, p(1))).toBeNull()
  })

  it('is where it was when only the marks of the editor are others, or what is in the head', () => {
    const before = doc(`<p data-doop-name="Title">Headline</p>${PRICE}`)
    const now = doc(
      `<p data-doop-id="abc123">Headline</p><p data-doop-locked="true">Price 10</p>`,
      '<style>p{}</style>',
    )
    expect(followPicks(before, now, [p(1), p(2)])).toEqual([p(1), p(2)])
  })

  it('is where it was when only a layer with an id has changed inside', () => {
    const typed = (text: string) => `<p data-doop-id="abc123">${text}</p><p>Headline</p>`
    expect(after(typed('One'), typed('One <b>and</b> more'), p(2))).toBe(p(2))
  })

  it('is found in the layer around it that has an id, while that holds the same', () => {
    const card = '<section data-doop-id="card01"><p>Headline</p><p>Price 10</p></section>'
    expect(after(card, `<section>New</section>${card}`, p(2, section(1)))).toBe(p(2, section(2)))
    expect(after(card, card.replace('<p>Headline', '<p>Above</p><p>Headline'), p(2, section(1)))).toBeNull()
  })
})

describe('a layer with an id', () => {
  it.each([
    ['the editor gave it', 'data-doop-id="abc123"', p(1), p(2)],
    ['its author gave it', 'id="title"', '#title', '#title'],
  ])('is followed by the one %s, whatever it says now', (_whose, id, before, now) => {
    expect(after(`<p ${id}>Headline</p>`, `<p>Above</p><p ${id} class="big">Sale</p>`, before)).toBe(now)
  })

  it.each([
    ['is removed', '<p>Price 10</p>'],
    ['has a copy with the same id', '<p data-doop-id="abc123">Headline</p>'.repeat(2)],
  ])('is not known any more when it %s', (_what, now) => {
    expect(after('<p data-doop-id="abc123">Headline</p><p>Price 10</p>', now, p(1))).toBeNull()
  })

  it('is not taken for a copy that has the id its author gave it', () => {
    const headline = '<p id="title" data-doop-id="abc123">Headline</p>'
    expect(after(headline, `<p id="title">Copy</p>${headline}`, '#title')).toBeNull()
  })

  it.each([
    ['another one has', 'data-doop-id="bbbbbb"'],
    ['none has', ''],
    ['another one has with the same id of its author', 'id="title" data-doop-id="bbbbbb"'],
  ])('is not taken for what looks the same in its place, which %s', (_whose, id) => {
    const layer = (id: string) => `<p ${id}>Item</p><p>Price 10</p>`
    const mine = id.includes('title') ? 'id="title" data-doop-id="aaaaaa"' : 'data-doop-id="aaaaaa"'
    const selector = id.includes('title') ? '#title' : p(1)
    expect(after(layer(mine), layer(id), selector)).toBeNull()
    /* nor does what stands beside it say where it is */
    expect(after(layer(mine), layer(id), p(2))).toBeNull()
  })

  it('is not taken for another whose own id is known, when its author’s id has moved there', () => {
    const [one, two] = ['<p id="title">One</p>', '<p data-doop-id="bbbbbb">Two</p>']
    const now = '<p>One</p><p id="title" data-doop-id="bbbbbb">Two</p>'
    expect(after(one + two, now, '#title')).toBeNull()
    expect(after(one + two, now, p(2))).toBe('#title')
  })

  it('is followed when it trades places with one that looks the same', () => {
    const [one, two] = ['<p data-doop-id="aaaaaa">Item</p>', '<p data-doop-id="bbbbbb">Item</p>']
    expect(after(one + two, two + one, p(1))).toBe(p(2))
  })
})

describe('a component’s instance', () => {
  const instance = (inside: string, tag = 'section') =>
    `<${tag} data-doop-instance="btn" data-doop-id="use001" data-doop-rev="1">${inside}</${tag}>`

  it('is followed when its component is drawn another way, and so is what stands beside it', () => {
    const [before, now] = [instance('<p>Buy</p>'), instance('<b>Buy now</b>')]
    expect(after(`<p>Headline</p>${before}`, `<p>Headline</p>${now}`, section(1))).toBe(section(1))
    expect(after(`<p>Headline</p>${before}`, `<p>Headline</p>${now}`, p(1))).toBe(p(1))
    expect(after(before, instance('<p>Buy</p>', 'main'), section(1))).toBe(`${BODY} > main:nth-of-type(1)`)
  })

  it('has parts that are followed by their keys, in the same instance of the same component', () => {
    const part = (key: string, text: string) => `<p data-doop-part="${key}">${text}</p>`
    const before = instance(part('label', 'Buy') + part('hint', 'now'))
    const now = instance(part('new', 'Go') + part('label', 'Order') + part('hint', 'now'))
    expect(after(before, `<p>Above</p>${now}`, p(1, section(1)))).toBe(p(2, section(1)))
    expect(after(before, now.replace('"use001"', '"use002"'), p(1, section(1)))).toBeNull()
    expect(after(before, now.replace('"btn"', '"badge"'), p(1, section(1)))).toBeNull()
    expect(after(before, now.replace('"new"', '"label"'), p(1, section(1)))).toBeNull()
  })

  it('has other layers in it that are known only while it is drawn the same', () => {
    const before = instance('<p>Buy</p><p>now</p>')
    expect(after(before, `<p>Above</p>${before}`, p(2, section(1)))).toBe(p(2, section(1)))
    expect(after(before, instance('<p>Go</p><p>Buy</p><p>now</p>'), p(2, section(1)))).toBeNull()
  })
})

it('follows a shape on the canvas with its frame', () => {
  const shape = (body: string) => `<!doctype html><html><body data-doop-canvas-element="true">${body}</body></html>`
  const picked = [`${BODY} > div:nth-of-type(1)`]
  expect(followPicks(shape('<div>One</div>'), shape('<main>Two</main>'), picked)).toEqual([
    `${BODY} > main:nth-of-type(1)`,
  ])
  expect(followPicks(shape('<div>One</div>'), shape('<div>One</div><div>Two</div>'), picked)).toEqual([])
})

describe('the selection when somebody else’s version of its frame comes in', () => {
  const frame = (html: string, updatedAt = 1): Frame => ({
    id: 'f1',
    canvasId: 'c1',
    name: 'Card',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    html,
    createdAt: 1,
    updatedAt,
    updatedBy: 'Ada',
  })
  const canvas = (html: string, updatedAt?: number) =>
    ({ id: 'c1', name: 'Canvas', frames: [frame(html, updatedAt)] }) as unknown as WireCanvas
  const HTML = doc('<p data-doop-id="abc123">Headline</p><p>Price 10</p>')
  const THEIRS = doc('<p>Above</p><p data-doop-id="abc123">Headline</p><p>Price 10</p>')

  const pick = (...selectors: string[]) => useStore.getState().pickElements('f1', selectors)
  const selection = () => {
    const s = useStore.getState()
    return { frames: s.selectedIds, layers: pickedSelectors(s) }
  }

  beforeEach(() => {
    useStore.getState().setCanvas(null)
    useStore.getState().setCanvas(canvas(HTML))
    useStore.getState().select('f1')
  })
  afterEach(() => {
    resetLocalEdits()
    useStore.setState({ writingIn: null })
  })

  const pageId = () => useStore.getState().activePageId!
  const ways: [string, (html: string) => void][] = [
    ['from the room', (html) => useStore.getState().upsertFrame(frame(html, 2), { theirs: true })],
    ['from the canvas’s actor', (html) => useStore.getState().adoptActorFrames([frame(html, 2)])],
    ['with its page', (html) => useStore.getState().setPageFrames(pageId(), [frame(html, 2)])],
    ['when the canvas is joined again', (html) => useStore.getState().setCanvas(canvas(html, 2))],
  ]

  it.each(ways)('names the same layer when it comes %s', (_way, arrive) => {
    pick(p(1))
    arrive(THEIRS)
    expect(selection()).toEqual({ frames: ['f1'], layers: [p(2)] })
  })

  it.each(ways)('is empty, the frame too, when nobody can say which the layer is and it comes %s', (_way, arrive) => {
    pick(p(2))
    arrive(THEIRS)
    expect(selection()).toEqual({ frames: [], layers: [] })
  })

  it('names the same layer when another tab of this browser has changed the frame while this one saves', () => {
    pick(p(1))
    const answered = beginLocalEdit('f1')
    upsertRoomFrame(frame(THEIRS, 2), getIdentity().clientId)
    answered(3)
    expect(selection()).toEqual({ frames: ['f1'], layers: [p(2)] })
  })

  describe('and it is one of two saves made here in a row', () => {
    const order = (...texts: string[]) => doc(texts.map((text) => `<p>${text}</p>`).join(''))
    const [FIRST, SECOND] = [order('Two', 'One', 'Three'), order('Two', 'Three', 'One')]
    const echo = (html: string, updatedAt: number) => upsertRoomFrame(frame(html, updatedAt), getIdentity().clientId)
    const held = () => useStore.getState().canvas!.frames[0]!

    /** the first layer goes down twice, each time saved before the last save is answered */
    function moveTwice() {
      useStore.getState().setCanvas(canvas(order('One', 'Two', 'Three')))
      useStore.getState().select('f1')
      return [FIRST, SECOND].map((html, i) => {
        useStore.getState().patchFrameLocal('f1', { html })
        pick(p(i + 2))
        return beginLocalEdit('f1')
      }) as [(version: number) => void, (version: number) => void]
    }
    const expectSecond = () => {
      expect(selection()).toEqual({ frames: ['f1'], layers: [p(3)] })
      expect(held().html).toBe(SECOND)
    }

    it('stays on the layer when the room tells of each before its answer', () => {
      const [first, second] = moveTwice()
      echo(FIRST, 2)
      expectSecond()
      first(2)
      expectSecond()
      echo(SECOND, 3)
      second(3)
      expectSecond()
      expect(held().updatedAt).toBe(3)
    })

    it('stays on the layer when the room tells of the first after both answers', () => {
      const [first, second] = moveTwice()
      first(2)
      second(3)
      useStore.getState().upsertFrame(frame(SECOND, 3))
      echo(FIRST, 2)
      expectSecond()
    })

    it('is let go of when another tab has changed the frame after both', () => {
      const [first, second] = moveTwice()
      echo(order('Above', 'Two', 'Three', 'One'), 4)
      first(2)
      second(3)
      expect(selection()).toEqual({ frames: [], layers: [] })
      expect(held().updatedAt).toBe(4)
    })

    it.each([
      ['this tab', 2],
      ['another tab', 5],
    ])('does not lay what waited from %s over a newer version from somebody else', (_from, answered) => {
      const [first, second] = moveTwice()
      echo(FIRST, 2)
      upsertRoomFrame(frame(THEIRS, 6), 'somebody-else')
      first(answered)
      second(answered)
      expect(held()).toMatchObject({ html: THEIRS, updatedAt: 6 })
    })

    it('does not bring back a frame deleted before the answer', () => {
      const [first, second] = moveTwice()
      echo(FIRST, 2)
      useStore.getState().removeFrame('f1')
      first(2)
      second(3)
      expect(useStore.getState().canvas!.frames).toEqual([])
    })
  })

  it('keeps those of several layers that are known', () => {
    pick(p(1), p(2))
    ways[0]![1](THEIRS)
    expect(selection()).toEqual({ frames: ['f1'], layers: [p(2)] })
  })

  it('keeps the frame while something is written there', () => {
    pick(p(2))
    useStore.setState({ writingIn: 'f1' })
    ways[0]![1](THEIRS)
    expect(selection()).toEqual({ frames: ['f1'], layers: [] })
  })

  it('stays on a layer made here that their version has not got yet', () => {
    const made = HTML.replace('</body>', '<p id="copy">Headline</p></body>')
    useStore.getState().patchFrameLocal('f1', { html: made })
    pick('#copy')
    noteLocalHtml('f1')
    ways[0]![1](THEIRS)
    expect(selection()).toEqual({ frames: ['f1'], layers: ['#copy'] })
  })

  it('is left alone by an edit made here', () => {
    pick(p(2))
    useStore.getState().patchFrameLocal('f1', { html: THEIRS })
    useStore.getState().upsertFrame(frame(THEIRS, 2))
    expect(selection()).toEqual({ frames: ['f1'], layers: [p(2)] })
  })
})
