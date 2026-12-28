import { keptMarks } from '../../shared/layerMarks'

/* The markup of one element as the editor and the frame runtime write it (shared/elementEdit.ts is the server's side). */

const DROPS_BREAK = 'pre, textarea, listing'

function losesBreak(el: Element): boolean {
  return el.matches(DROPS_BREAK) && el.firstChild?.nodeType === 3 && el.firstChild.nodeValue!.startsWith('\n')
}

/** An element's markup, its own tag included, written so that it reads back the same. A parser drops a line break that a
 *  <pre> begins with, and `outerHTML` writes one that belongs to the text as any other, so that it is gone once read
 *  again: it is written twice. */
export function markupOf(el: Element): string {
  const losing = (root: Element) => [root, ...root.querySelectorAll(DROPS_BREAK)].filter(losesBreak)
  if (!losing(el).length) return el.outerHTML
  const copy = el.cloneNode(true) as Element
  for (const { firstChild } of losing(copy)) firstChild!.nodeValue = `\n${firstChild!.nodeValue}`
  return copy.outerHTML
}

/** Give a text, as it was typed, the marks that its layer has in the frame. */
export function takeMarks(text: Element, layer: Element): void {
  const attributes = (el: Element) => new Map(Array.from(el.attributes, ({ name, value }) => [name, value]))
  for (const [name, value] of keptMarks(attributes(text), attributes(layer))) {
    if (value === null) text.removeAttribute(name)
    else text.setAttribute(name, value)
  }
}
