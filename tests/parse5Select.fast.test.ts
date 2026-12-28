import { describe, expect, it } from 'vitest'
import { parse } from 'parse5'
import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { elementIs } from '../shared/parse5Select.ts'
import { extractComponentCss } from '../server/canvas/components/componentCss.ts'

/*
 * What css-select answers for the selector kinds its 7.0 release reads differently from 5.1
 * (the move is in the dependency's own notes: `:enabled`, `:lang()`, `of` in `:nth-child()`,
 * `:read-only`, white space under `:empty`), and for the kinds it still cannot read. A frame is
 * what a browser shows, so each answer here is the browser's.
 */
const FRAME = `<!doctype html><html lang="en-US"><head></head><body>
<main lang="pt-BR">
  <section class="hero"><p class="blank"> </p><p class="bare"></p><p class="noted"><!-- note --></p></section>
  <ul><li class="a">1</li><li class="b">2</li><li class="a" data-second>3</li></ul>
  <form><fieldset><input type="text" readonly data-locked><input type="text" data-free><button disabled>Go</button></fieldset></form>
  <div class="wrap"><button class="btn" data-main>Start</button></div>
</main></body></html>`

function find(marker: string): Tree.Element {
  const stack: Tree.Node[] = [parse(FRAME)]
  for (let node = stack.pop(); node; node = stack.pop()) {
    if ('tagName' in node) {
      const [name, value] = marker.split('=')
      const attr = node.attrs.find((candidate) => candidate.name === name)
      if (node.tagName === marker || (attr && (value === undefined || attr.value.split(' ').includes(value)))) {
        return node
      }
    }
    if ('childNodes' in node) stack.push(...node.childNodes)
  }
  throw new Error(`no ${marker}`)
}

describe('an element asked whether it meets a selector', () => {
  it('is :empty only with no text at all, white space included, as browsers have it', () => {
    expect(elementIs(find('class=bare'), 'p:empty')).toBe(true)
    expect(elementIs(find('class=noted'), 'p:empty')).toBe(true)
    expect(elementIs(find('class=blank'), 'p:empty')).toBe(false)
    expect(elementIs(find('class=blank'), 'p:not(:empty)')).toBe(true)
    /* the same reading inside :has() and before a sibling combinator, where an ancestor meets it */
    expect(elementIs(find('class=hero'), 'section:has(> .blank:empty)')).toBe(false)
    expect(elementIs(find('class=hero'), 'section:has(> .bare:empty)')).toBe(true)
    expect(elementIs(find('class=bare'), '.blank:empty + p')).toBe(false)
  })

  it('is :enabled only as a form control that is not disabled', () => {
    expect(elementIs(find('data-free'), ':enabled')).toBe(true)
    expect(elementIs(find('fieldset'), ':enabled')).toBe(true)
    expect(elementIs(find('data-main'), 'button:enabled')).toBe(true)
    expect(elementIs(find('disabled'), 'button:enabled')).toBe(false)
    expect(elementIs(find('main'), ':enabled')).toBe(false)
    expect(elementIs(find('class=wrap'), 'div:enabled')).toBe(false)
    expect(elementIs(find('class=wrap'), 'div:not(:enabled)')).toBe(true)
  })

  it('reads :lang() from the nearest lang attribute', () => {
    expect(elementIs(find('class=wrap'), ':lang(pt)')).toBe(true)
    expect(elementIs(find('class=wrap'), ':lang(pt-BR)')).toBe(true)
    expect(elementIs(find('class=wrap'), ':lang(en)')).toBe(false)
    expect(elementIs(find('html'), ':lang(en)')).toBe(true)
  })

  it('counts :nth-child() among the siblings its `of` names', () => {
    expect(elementIs(find('data-second'), 'li:nth-child(2 of .a)')).toBe(true)
    expect(elementIs(find('data-second'), 'li:nth-child(2)')).toBe(false)
    expect(elementIs(find('data-second'), 'li:nth-last-child(1 of .a)')).toBe(true)
    expect(elementIs(find('class=b'), 'li:nth-child(1 of .a)')).toBe(false)
  })

  it('reads :read-only and :read-write of text controls', () => {
    expect(elementIs(find('data-locked'), 'input:read-only')).toBe(true)
    expect(elementIs(find('data-free'), 'input:read-only')).toBe(false)
    expect(elementIs(find('data-free'), 'input:read-write')).toBe(true)
  })

  it('answers no for what css-select cannot read', () => {
    for (const selector of ['.btn::before', '.btn:before', '.btn:first-line', '.btn:unknown', '.btn:dir(ltr)']) {
      expect(elementIs(find('data-main'), selector), selector).toBe(false)
    }
    for (const selector of ['@media', '.btn >', '[class', 'svg|button', ':nth-child(two)', ':is(.btn, :unknown)']) {
      expect(elementIs(find('data-main'), selector), selector).toBe(false)
    }
  })

  it('holds whatever interaction state the page is in', () => {
    expect(elementIs(find('data-main'), '.btn:hover')).toBe(true)
    expect(elementIs(find('data-main'), '.wrap:not(:hover) > .btn:focus-visible')).toBe(true)
    expect(elementIs(find('data-main'), ':hover')).toBe(true)
  })
})

describe('a main taking rules through ancestors named by those selectors', () => {
  const SHEET = `
main:lang(pt) .btn { color: green }
main:lang(en) .btn { color: red }
main:enabled .btn { outline: 1px solid red }
.hero:has(> .blank:empty) ~ .wrap .btn { margin: 1px }
.hero:has(> .bare:empty) ~ .wrap .btn { margin: 2px }
ul:has(li:nth-child(2 of .a)) ~ .wrap .btn { padding: 3px }
ul:has(li:nth-child(3 of .a)) ~ .wrap .btn { padding: 4px }
`
  const { rawCss } = extractComponentCss(SHEET, find('data-main'), 'cmp')

  it('keeps the rules whose ancestors hold and leaves the rest', () => {
    expect(rawCss).toContain('color: green')
    expect(rawCss).not.toContain('color: red')
    expect(rawCss).not.toContain('outline')
    expect(rawCss).toContain('margin: 2px')
    expect(rawCss).not.toContain('margin: 1px')
    expect(rawCss).toContain('padding: 3px')
    expect(rawCss).not.toContain('padding: 4px')
  })
})
