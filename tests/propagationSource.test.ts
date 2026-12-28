import { describe, expect, it } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { withCanvasSupplies, type CanvasSupplies } from '../shared/frameCommands.ts'
import { restingMap } from '../shared/frameLift.ts'
import {
  blankComponent,
  prepareFrameDocument,
  prepareFrameHtml,
  type FrameWriteStore,
} from '../shared/framePipeline.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import {
  inFrameSnapshot,
  renderSnapshot,
  renderSource,
  type RenderInput,
} from '../server/canvas/frames/propagationRender.ts'

/* A component change reaches a large frame through its source where it can (renderSource): what
   that shows is what the whole pass shows, and what a page opened now does. */

const NAMES = { Icon: 'cicon00001', Badge: 'cbadge0001', Card: 'ccard00001' } as const
type Name = keyof typeof NAMES
const MAINS: Record<Name, string> = {
  Icon: '<svg class="icon" viewBox="0 0 24 24"><path d="M3 8h10"></path></svg>',
  Badge: '<em class="badge"><b data-doop-prop="label">New</b></em>',
  Card: '<article class="card" data-tone="plain"><h3 data-doop-prop="title">Title</h3><p class="copy">Copy <i>text</i></p><header data-doop-slot="top"><p>Top</p></header><div data-doop-slot="body"><p>Body</p></div><doop-use component="Badge" label="In"></doop-use><doop-use component="Icon"></doop-use></article>',
}
const PAGE = `<main><doop-use component="Card"></doop-use>
  <doop-use component="Card" title="Mine"><template slot="top"><b>Own top</b></template><template slot="body"><p>Own body</p><doop-use component="Badge" label="Slot"></doop-use></template></doop-use>
  <doop-use component="Card" title="Edited"></doop-use>
  <doop-use component="Badge" label="Alone"></doop-use><doop-use component="Icon"></doop-use><p>text</p></main>`
const supplies: CanvasSupplies = {
  tokens: [{ name: '--accent', value: '#0177d3', type: 'color', order: 0, updatedAt: 1, updatedBy: 'Ada' }],
  themes: [],
  fonts: [],
}
const document = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

function page() {
  const defs: ComponentDef[] = []
  const store: FrameWriteStore = {
    canvasId: 'canvas',
    components: () => defs,
    frameHtml: () => undefined,
    frameHoldsMain: () => false,
    saveComponent(def) {
      const at = defs.findIndex((each) => each.id === def.id)
      if (at === -1) defs.push(def)
      else defs[at] = def
    },
    leanFrames: true,
    compactFrames: true,
  }
  const mains: Partial<Record<Name, string>> = {}
  const write = (name: Name, html: string) => {
    mains[name] = prepareFrameHtml(store, `main-${name}`, html, 'Ada', mains[name]).html
  }
  for (const name of ['Icon', 'Badge', 'Card'] as const) {
    store.saveComponent(blankComponent(() => NAMES[name], { name, by: 'Ada', now: 1 }))
    write(name, document(MAINS[name].replace(/^<(\w+)/, `<$1 data-doop-component="${NAMES[name]}"`)))
  }
  const save = (html: string, prior = '') =>
    prepareFrameDocument(store, 'frame', html, 'Ada', prior, (composed) => withCanvasSupplies(composed, supplies)).html
  /* the third card edited by hand: a text, a style, the badge inside it */
  const nth = (html: string, find: RegExp, to: string) => {
    let seen = 0
    return html.replace(find, (match) => (++seen === 3 ? to : match))
  }
  const plain = save(document(PAGE))
  const view = save(
    nth(nth(nth(plain, /Copy /g, 'Edited '), /class="copy"/g, 'class="copy" style="color:red"'), />In</g, '>Inner<'),
    plain,
  )
  return {
    defs,
    view,
    map: restingMap(view, defs).map!,
    change: (name: Name, by: (main: string) => string) => {
      const html = by(mains[name]!)
      expect(html).not.toBe(mains[name])
      write(name, html)
    },
  }
}

function rendered(name: Name, by: (main: string) => string) {
  const { defs, view, map, change } = page()
  expect(map.exact).toBe(true)
  change(name, by)
  const changed = map.defs.filter((def) => !defs.includes(def))
  expect(changed.length).toBeGreaterThan(0)
  const input: RenderInput & { html: string } = {
    canvasId: 'canvas',
    frameId: 'frame',
    html: view,
    by: 'Ada',
    defs,
    supplies,
  }
  const held = { source: map.source, exact: true, length: map.view.length, defs: map.defs }
  return {
    whole: renderSnapshot(structuredClone(input))!,
    quick: renderSnapshot(structuredClone({ ...input, held }))!,
    /* as a frame held as its references is sent */
    unsent: renderSnapshot(structuredClone({ ...input, html: undefined, held }))!,
    direct: inFrameSnapshot(input, (snapshot) => renderSource(snapshot, { ...input, held })),
    reopened: wakingHtml(map.source, defs, 'frame'),
    source: map.source,
  }
}

const element = (tag: string) => new RegExp(`<${tag}(?=[ >])[^>]*>[^]*?</${tag}>`)
const last = (tag: string) => (html: string) => {
  const [found] = element(tag).exec(html)!
  return html.replace(found, '').replace('</article>', `${found}</article>`)
}
const bodyOf = (html: string) => html.slice(html.indexOf('<body'))
const visible = (html: string) => html.replace(/ data-doop-[\w-]+="[^"]*"/g, '')

describe('a component change rendered from the source of a frame', () => {
  it.each<[string, Name, (main: string) => string]>([
    ['a text', 'Card', (html) => html.replace('Copy ', 'Other ')],
    ['a class on the root', 'Card', (html) => html.replace('class="card"', 'class="card wide"')],
    ['the root tag', 'Card', (html) => html.replace('<article', '<section').replace('</article>', '</section>')],
    ['a part added', 'Card', (html) => html.replace('<p class="copy"', '<hr><span>x</span><p class="copy"')],
    ['a part moved', 'Card', last('p')],
    ['the default of a prop', 'Card', (html) => html.replace('>Title<', '>Heading<')],
    ['the default of a slot', 'Card', (html) => html.replace('>Body<', '>Nothing yet<')],
    ['a nested instance moved', 'Card', last('em')],
    ['a nested instance edited', 'Card', (html) => html.replace('>In<', '>Within<')],
    ['a nested component', 'Icon', (html) => html.replace('M3', 'M4')],
    ['a part of a nested component', 'Badge', (html) => html.replace('</em>', '<i>!</i></em>')],
    [
      'the root tag of a nested component',
      'Badge',
      (html) => html.replace('<em', '<strong').replace('</em>', '</strong>'),
    ],
    ['a token', 'Icon', (html) => html.replace('<svg', '<svg style="color:var(--accent)"')],
  ])('is what the whole pass makes of it: %s', (_what, name, by) => {
    const { whole, quick, unsent, direct, reopened, source } = rendered(name, by)
    expect(unsent).toEqual(quick)
    expect(direct?.kind).toBe('rerender')
    expect(quick.result).toEqual(whole.result)
    expect(quick.map).toEqual(whole.map)
    expect(quick.map?.source).toBe(source)
    expect(quick.changed).toEqual(whole.changed)
    /* the head aside, which has what the canvas supplies */
    if (quick.result.kind !== 'unchanged') expect(bodyOf(quick.result.html)).toBe(bodyOf(reopened))
  })

  it.each<[string, Name, (main: string) => string]>([
    ['a slot renamed', 'Card', (html) => html.replace('data-doop-slot="top"', 'data-doop-slot="head"')],
    ['a slot removed', 'Card', (html) => html.replace(element('header'), '')],
    ['a slot unmarked', 'Card', (html) => html.replace(' data-doop-slot="body"', '')],
    ['a prop removed', 'Card', (html) => html.replace(' data-doop-prop="title"', '')],
    ['a prop renamed', 'Card', (html) => html.replace('data-doop-prop="title"', 'data-doop-prop="heading"')],
    ['a prop of a nested component removed', 'Badge', (html) => html.replace(' data-doop-prop="label"', '')],
  ])('is left to the whole pass where instances may assign what it drops: %s', (_what, name, by) => {
    const { whole, quick, unsent, direct } = rendered(name, by)
    expect(unsent).toEqual(whole)
    expect(direct).toBeUndefined()
    expect(quick).toEqual(whole)
    expect(quick.result.kind).toBe('write')
  })

  it('keeps an override of a nested instance the component no longer has, which shows nowhere', () => {
    const { whole, quick, source } = rendered('Card', (html) => html.replace(element('em'), ''))
    expect(quick.result.kind).toBe('rerender')
    expect(quick.map?.source).toBe(source)
    if (quick.result.kind === 'unchanged' || whole.result.kind === 'unchanged') throw new Error('expected a change')
    expect(visible(quick.result.html)).toBe(visible(whole.result.html))
  })
})
