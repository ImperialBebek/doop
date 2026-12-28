import type { Page } from 'puppeteer-core'
import { beforeEach, describe, expect, it } from 'vitest'
import { findBrowserPath } from '../server/render/screenshot'
import type { selectedIn } from '../src/frame-runtime/caret'
import { fixtureUrl, pagePerTest } from './browser'

declare global {
  interface Window {
    selectedIn: typeof selectedIn
  }
}

const LONG = 'word '.repeat(2500)
const LIST = 'Tea<br>Milk<br>'.repeat(600)

/* Somebody else changes a text that is open for typing: what is typed next has to go where the person had the caret.
   It is written | here, and what is selected stands in [ ]. */
describe.skipIf(!findBrowserPath())('the caret in a text that somebody else changes', () => {
  const pages = pagePerTest()
  let page: Page
  beforeEach(async () => {
    page = await pages.open()
    await page.goto(fixtureUrl('layers.html'))
    await page.waitForFunction(() => !!window.selectedIn)
  })

  const after = (was: string, now: string) =>
    page.evaluate(
      (was, now) => {
        const text = document.body.appendChild(document.createElement('p'))
        text.innerHTML = was
        /* takes a sign out of the text, and says where it stood */
        const take = (sign: string): [Node, number] | undefined => {
          const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT)
          for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
            const offset = node.data.indexOf(sign)
            if (offset < 0) continue
            node.deleteData(offset, 1)
            if (node.data) return [node, offset]
            const place: [Node, number] = [node.parentNode!, [...node.parentNode!.childNodes].indexOf(node)]
            node.remove()
            return place
          }
        }
        const [start, end] = was.includes('|') ? Array(2).fill(take('|')) : [take('['), take(']')]
        const selection = getSelection()!
        selection.setBaseAndExtent(...(start as [Node, number]), ...(end as [Node, number]))
        const select = window.selectedIn(text)
        text.innerHTML = now
        select(text)
        const { isCollapsed } = selection
        const [first, last] = [selection.getRangeAt(0).cloneRange(), selection.getRangeAt(0).cloneRange()]
        last.collapse(false)
        if (!isCollapsed) last.insertNode(new Text(']'))
        first.collapse(true)
        first.insertNode(new Text(isCollapsed ? '|' : '['))
        return text.innerHTML
      },
      was,
      now,
    )

  it.each([
    ['at the end', 'Head|', 'Our new headline', 'Our new headline|'],
    ['at the start', '|Head', 'Our head', '|Our head'],
    ['behind the change', 'Price 10 to|day', 'Price 200 today', 'Price 200 to|day'],
    ['in front of the change', 'Pri|ce 10', 'Price 200', 'Pri|ce 200'],
    ['where something is put in', 'Price| now', 'Price 20 now', 'Price| 20 now'],
    ['behind a word put in place of its own', 'Big sa|le now', 'Big offer now', 'Big offer| now'],
    ['in a text with nothing left of what it was', 'A long |headline', 'New', 'New|'],
    ['in a bold word', 'Big <b>sa|le</b> now', 'Very big <b>sale</b> now', 'Very big <b>sa|le</b> now'],
    ['in a word made bold', 'Big sa|le now', 'Big <b>sale</b> now', 'Big <b>sa|le</b> now'],
    [
      'in an empty line below the change',
      'One<div>|<br></div>',
      'Number one<div><br></div>',
      'Number one<div>|<br></div>',
    ],
    ['at the start of a line', 'One<br>|Two', 'Number one<br>Two', 'Number one<br>|Two'],
    [
      'at the end of a line',
      '<div>One|</div><div>Two</div>',
      '<div>One</div><div>2</div>',
      '<div>One|</div><div>2</div>',
    ],
    [
      'in a line between two that change',
      'One<div>Tw|o</div><div>Three</div>',
      'Number one<div>Two</div><div>3</div>',
      'Number one<div>Tw|o</div><div>3</div>',
    ],
    ['in a line that gets one more above it', 'One<br>Tw|o', 'Zero<br>One<br>Two', 'Zero<br>One<br>Tw|o'],
    ['at the end of a line that gets one more below it', 'Head|', 'Headline<br>And more', 'Headline|<br>And more'],
    [
      'in its line, whatever another one ends with',
      'Headline|',
      'Our headline<br>And more',
      'Our headline|<br>And more',
    ],
    [
      'in its line, with one more above it and itself changed',
      'One<br>Two|',
      'One<br>More<br>Two!',
      'One<br>More<br>Two!|',
    ],
    [
      'in an empty line that gets others around it',
      'One<br><br>|<br>Two',
      'Zero<br>One<br><br><br>Two',
      'Zero<br>One<br><br>|<br>Two',
    ],
    [
      'in a new line that gets one more above it and one below',
      'One<div>|<br></div>',
      'Zero<div>One</div><div><br></div><div>Three</div>',
      'Zero<div>One</div><div>|<br></div><div>Three</div>',
    ],
    ['at the start of a line that gets one more above it', '|One<br>Two', 'Zero<br>One<br>Two', 'Zero<br>|One<br>Two'],
    ['in a line that is moved', 'Milk<br>Bread|', 'Bread<br>Milk', 'Bread|<br>Milk'],
    [
      'in its line when all of them change and there is one more',
      'Coffee 10<br>Tea 20|',
      'Espresso 30<br>Coffee 15<br>Tea 25',
      'Espresso 30<br>Coffee 15<br>Tea 25|',
    ],
    ['in the one that changes of two that said the same', 'Tea<br>Tea|', 'Tea<br>Green tea', 'Tea<br>Green tea|'],
    ['in a very long list', `${LIST}Te|a<br>${LIST}`, `New<br>${LIST}Tea<br>${LIST}`, `New<br>${LIST}Te|a<br>${LIST}`],
    ['in a very long line', `${LONG}|${LONG}`, `${LONG}${LONG}!`, `${LONG}|${LONG}!`],
    [
      'in a very long line that changes on both sides',
      `One ${LONG}he|re ${LONG}now`,
      `Two ${LONG}here ${LONG}then`,
      `Two ${LONG}he|re ${LONG}then`,
    ],
    [
      'in a line that gets an element of its own',
      'On|e<div>Two</div>',
      'Zero<div>One</div><div>Two</div>',
      'Zero<div>On|e</div><div>Two</div>',
    ],
    ['in the line that is left', 'Zero<br>On|e<br>Two', 'One<br>Two', 'On|e<br>Two'],
    ['in a line between others that change', 'One<br>Tw|o<br>Three', 'Zero<br>1<br>Two<br>3', 'Zero<br>1<br>Tw|o<br>3'],
    ['in a line that is split', 'Hello wo|rld', 'Hello<br>big world', 'Hello<br>big wo|rld'],
    ['at the end of a line that is split', 'Hello world|', 'Hello<br>big world', 'Hello<br>big world|'],
    ['at the end of a line joined to the next', 'Hello|<br>world', 'Hello big world', 'Hello| big world'],
    ['at the start of a line joined to the one before', 'Hello<br>|world', 'Hello big world', 'Hello big |world'],
    [
      'in lines that are spans',
      '<span style="display:block">One</span><span style="display:block">|Two</span>',
      '<span style="display:block">First</span><span style="display:block">Two</span>',
      '<span style="display:block">First</span><span style="display:block">|Two</span>',
    ],
    [
      'in a list',
      '<ul><li>One</li><li>|<br></li></ul>',
      '<ul><li>1</li><li><br></li></ul>',
      '<ul><li>1</li><li>|<br></li></ul>',
    ],
    ['behind an image', 'One <img>|two', 'Number one <img>two', 'Number one <img>|two'],
    ['in its line when the source has more', 'One<br>Tw|o', 'Uno<br>\n  Twice', 'Uno<br>\n  Tw|ice'],
    [
      'in a line that the source goes on in',
      'Our price is lo|w.',
      '\n  Our price is\n  very low.\n',
      '\n  Our price is\n  very lo|w.\n',
    ],
  ])('stays %s', async (_where, was, now, then) => {
    expect(await after(was, now)).toBe(then)
  })

  it.each([
    ['all of a text', '[Head]', 'Headline for the launch', '[Headline for the launch]'],
    ['all of its lines', '[One<br>Two]', 'Number one<br>Two and more', '[Number one<br>Two and more]'],
    ['all of a text that gets another line', '[Head]', 'Zero<br>Head<br>And more', '[Zero<br>Head<br>And more]'],
    ['two of its lines', '[One<br>Two]<br>Three', 'Zero<br>One<br>Two<br>Three', 'Zero<br>[One<br>Two]<br>Three'],
    ['lines up to an empty one', 'One<br>T[wo<br>]<br>Three', 'One Two<br><br>Three', 'One T[wo<br>]<br>Three'],
    ['a word', 'Big [sale] now', 'A big sale now', 'A big [sale] now'],
    ['a word, and nothing put beside it', 'Big [sale] now', 'Big new sale now', 'Big new [sale] now'],
    ['a word up to the next', 'Big [sale] now', 'Big sale only now', 'Big [sale] only now'],
    ['a word of a very long line', `${LONG}[sale] ${LONG}`, `${LONG}new sale ${LONG}`, `${LONG}new [sale] ${LONG}`],
    ['the last word of a very long line', `${LONG}[sale]`, `${LONG}new sale`, `${LONG}new [sale]`],
    ['a word in a line that is split', 'Hello [wor]ld', 'Hello<br>big world', 'Hello<br>big [wor]ld'],
    ['what is there instead of a word', 'Big [sale] now', 'Big offer now', 'Big [offer] now'],
    ['nothing, when a word is gone with what was beside it', 'Big [sale] now', 'Big offer', 'Big offer|'],
    ['nothing in a line that nothing tells from others', 'One<br>[Two]', 'First<br>1<br>2', 'First<br>1|<br>2'],
  ])('leaves selected %s', async (_what, was, now, then) => {
    expect(await after(was, now)).toBe(then)
  })
})
