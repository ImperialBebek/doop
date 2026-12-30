import { defaultTreeAdapter, html as parse5Html, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { parseHtmlFragment } from './parsers.ts'
import { type Element, childContainer } from './tree.ts'

export function setChildrenFromHtml(el: Element, markup: string) {
  const parent = childContainer(el)
  parent.childNodes = fragmentIn(markup, el.tagName).childNodes
  for (const child of parent.childNodes) child.parentNode = parent
}

/* Without the right parent, the HTML parser can drop table parts such as a lone <td>. */
const TABLE_PARENT: Record<string, string> = {
  td: 'tr',
  th: 'tr',
  tr: 'tbody',
  tbody: 'table',
  thead: 'table',
  tfoot: 'table',
  caption: 'table',
  colgroup: 'table',
  col: 'colgroup',
}

const contextElements = new Map<string, Element>()

function contextElement(tag: string): Element {
  let el = contextElements.get(tag)
  if (!el) {
    el = defaultTreeAdapter.createElement(tag, parse5Html.NS.HTML, []) as Element
    contextElements.set(tag, el)
  }
  return el
}

export function fragmentIn(markup: string, parentTag: string | undefined): Tree.DocumentFragment {
  const parent = parentTag?.toLowerCase()
  return parent && TABLE_CONTEXTS.has(parent)
    ? parseInContext(contextElement(parent), markup)
    : parseHtmlFragment(markup)
}

const parseInContext = (context: Element, markup: string): Tree.DocumentFragment =>
  (parseHtmlFragment as unknown as (context: Element, markup: string) => Tree.DocumentFragment)(context, markup)

const TABLE_CONTEXTS = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr', 'colgroup'])

function leadingTag(markup: string): string | undefined {
  return /^(?:\s|<!--[\s\S]*?-->)*<([a-z][\w-]*)/i.exec(markup)?.[1]?.toLowerCase()
}

export function fitsIn(markup: string, parentTag: string): boolean {
  const tag = leadingTag(markup)
  const parent = parentTag.toLowerCase()
  if (tag && TABLE_PARENT[tag]) return ALLOWED_PARENTS[tag]?.has(parent) ?? false
  return !TABLE_CONTEXTS.has(parent)
}

const ALLOWED_PARENTS: Record<string, Set<string>> = {
  td: new Set(['tr']),
  th: new Set(['tr']),
  tr: new Set(['tbody', 'thead', 'tfoot', 'table']),
  tbody: new Set(['table']),
  thead: new Set(['table']),
  tfoot: new Set(['table']),
  caption: new Set(['table']),
  colgroup: new Set(['table']),
  col: new Set(['colgroup', 'table']),
}

export function isTableContext(tag: string): boolean {
  return TABLE_CONTEXTS.has(tag.toLowerCase())
}

export function isTablePart(markup: string): boolean {
  const tag = leadingTag(markup)
  return !!tag && !!TABLE_PARENT[tag]
}

export function rootFragment(markup: string): Tree.DocumentFragment {
  const tag = leadingTag(markup)
  return fragmentIn(markup, tag ? TABLE_PARENT[tag] : undefined)
}

export function tableScaffold(markup: string): (inner: string) => string {
  const tag = leadingTag(markup)
  const chain: string[] = []
  for (let parent = tag && TABLE_PARENT[tag]; parent; parent = TABLE_PARENT[parent]) chain.unshift(parent)
  if (!tag || !TABLE_PARENT[tag]) return (inner) => inner
  if (chain[0] !== 'table') chain.unshift('table')
  return (inner) =>
    chain.map((t) => `<${t}>`).join('') +
    inner +
    [...chain]
      .reverse()
      .map((t) => `</${t}>`)
      .join('')
}
