import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { pushAll } from '../pushAll.ts'
import { parseHtml } from './parsers.ts'
import { type Element, type ChildNode, isElement, attrOf } from './tree.ts'

export interface Located {
  el: Element
  start: number
  end: number
}

/** Stop at the first marker on each branch so replacement ranges cannot overlap. */
export function findMarked(html: string | Tree.Document, attribute: string): Located[] {
  const doc = typeof html === 'string' ? parseHtml(html, { sourceCodeLocationInfo: true }) : html
  const found: Located[] = []
  const stack: ChildNode[] = [...doc.childNodes].reverse()
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (!isElement(node)) continue
    const location = node.sourceCodeLocation
    if (attrOf(node, attribute) !== undefined && location) {
      found.push({ el: node, start: location.startOffset, end: location.endOffset })
      continue
    }
    for (const child of [...node.childNodes].reverse()) stack.push(child)
  }
  return found.sort((a, b) => a.start - b.start)
}

/** Includes nested markers, so the returned ranges can overlap. */
export function findAllMarked(html: string, attribute: string): Located[] {
  const doc = parseHtml(html, { sourceCodeLocationInfo: true })
  const found: Located[] = []
  const stack: ChildNode[] = [...doc.childNodes]
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (!isElement(node)) continue
    const location = node.sourceCodeLocation
    if (attrOf(node, attribute) !== undefined && location)
      found.push({ el: node, start: location.startOffset, end: location.endOffset })
    pushAll(stack, node.childNodes)
  }
  return found
}

export function innermost(found: Located[]): Located[] {
  return found.filter((el) => !found.some((other) => other !== el && other.start >= el.start && other.end <= el.end))
}

/** Edit ranges must be disjoint. */
export function splice(html: string, edits: { start: number; end: number; text: string }[]): string {
  const parts: string[] = []
  let end = html.length
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    parts.push(html.slice(edit.end, end), edit.text)
    end = edit.start
  }
  parts.push(html.slice(0, end))
  return parts.reverse().join('')
}
