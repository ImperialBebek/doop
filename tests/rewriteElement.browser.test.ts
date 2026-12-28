import type { Page } from 'puppeteer-core'
import { beforeEach, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import { editElement } from '../shared/elementEdit'
import type { rewriteElement } from '../src/lib/layers'
import { fixtureUrl, pagePerTest } from './browser'

declare global {
  interface Window {
    rewriteElement: typeof rewriteElement
  }
}

const inBody = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

/* A typed text changes the frame here at once and on the server a moment later (shared/elementEdit.ts). Both have to
   come to the same document, or the frame would seem to have been changed by somebody else. */
describe.skipIf(!findBrowserPath())('one element rewritten in the browser', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    await page.goto(fixtureUrl('layers.html'))
    await page.waitForFunction(() => !!window.rewriteElement)
  })

  const inBrowser = (html: string, markup: string) =>
    page.evaluate((html, markup) => window.rewriteElement(html, 'text01', markup), html, markup)
  const bodyOf = (html: string) =>
    page.evaluate((html) => new DOMParser().parseFromString(html, 'text/html').body.outerHTML, html)

  it.each([
    ['a text', '<h1 data-doop-id="text01">Sale</h1><p>10</p>', '<h1>Summer <b>sale</b> &amp; more</h1>'],
    ['another tag', '<p data-doop-id="text01">Sale</p>', '<div style="margin: 0"><ul><li>Sale</li></ul></div>'],
    ['another id', '<p data-doop-id="text01">Sale</p>', '<p data-doop-id="other1" title="a > b">Sale</p>'],
    ['a cell', '<table><tr><td data-doop-id="text01">1</td><td>2</td></tr></table>', '<td>10</td>'],
    ['a list', '<ul><li data-doop-id="text01">One</ul>', '<li>One<br></li>'],
    ['a label in a drawing', '<svg><text data-doop-id="text01" textLength="4">A</text></svg>', '<text>B</text>'],
    ['spaces and line ends', '<pre data-doop-id="text01">a</pre>', '<pre>\n\n b\u00a0 </pre>'],
    ['a blank line at its start', '<pre data-doop-id="text01">\n\none</pre><p>10</p>', '<pre>\n\ntwo</pre>'],
    ['no blank line any more', '<textarea data-doop-id="text01">\n\none</textarea>', '<textarea>one</textarea>'],
    ['a lock somebody has set meanwhile', '<p data-doop-locked="true" data-doop-id="text01">10</p>', '<p>20</p>'],
    [
      'a name somebody has changed meanwhile',
      '<p data-doop-id="text01" data-doop-name="A">10</p>',
      '<p data-doop-name="B">20</p>',
    ],
    ['a lock somebody has taken off meanwhile', '<p data-doop-id="text01">10</p>', '<p data-doop-locked="true">20</p>'],
    [
      'a layer somebody has hidden meanwhile',
      '<p data-doop-id="text01" style="color: red; display: none !important;" data-doop-hidden="true">10</p>',
      '<p style="color: blue;">20</p>',
    ],
    ['what an open tag reaches past it', '<p data-doop-id="text01"><b>Sale</p><p>10</p>', '<p>Off</p>'],
    [
      'what a browser moves out of a table',
      '<table><div data-doop-id="text01">x</div><tr><td>1</table>',
      '<div>y</div>',
    ],
  ])('comes to the document the server comes to: %s', async (_what, body, markup) => {
    const html = inBody(body)
    const here = await inBrowser(html, markup)
    const there = editElement(html, { element: 'text01', html: markup })
    if (typeof here === 'string' || !there.ok) throw new Error(`${JSON.stringify(here)} and ${JSON.stringify(there)}`)
    expect(await bodyOf(here.html)).toBe(await bodyOf(there.html))
    /* and an undo leads back to where it came from, in both */
    const back = editElement(there.html, { element: 'text01', html: here.before, was: here.after })
    if (!back.ok) throw new Error(back.left)
    expect(await bodyOf(back.html)).toBe(await bodyOf(html))
    expect(await inBrowser(here.html, here.before)).toMatchObject({ before: here.after, after: here.before })
  })

  it.each([
    ['no element with the id', '<p>Sale</p>', '<p>Off</p>', 'gone'],
    ['two with the id', '<p data-doop-id="text01">a</p><p data-doop-id="text01">b</p>', '<p>Off</p>', 'gone'],
    ['markup of two elements', '<p data-doop-id="text01">Sale</p>', '<p>a</p><p>b</p>', 'malformed'],
    ['no element at all', '<p data-doop-id="text01">Sale</p>', 'Sale', 'malformed'],
    ['a block that closes the paragraph', '<p data-doop-id="text01">Sale</p>', '<p>a<div>b</div></p>', 'malformed'],
    [
      'a list in a button in a paragraph',
      '<p>Go: <a style="display: inline-block" data-doop-id="text01">Buy</a></p>',
      '<a style="display: inline-block"><ul><li>Buy</li></ul></a>',
      'malformed',
    ],
    [
      'the id once more inside',
      '<p data-doop-id="text01">Sale</p>',
      '<p><b data-doop-id="text01">a</b></p>',
      'malformed',
    ],
  ])('refuses what the server refuses: %s', async (_what, body, markup, why) => {
    expect(await inBrowser(inBody(body), markup)).toBe(why)
    expect(editElement(inBody(body), { element: 'text01', html: markup })).toEqual({ ok: false, left: why })
  })
})
