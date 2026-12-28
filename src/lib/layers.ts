import type { WireComponentDef } from '../../shared/components'
import { elementIdSelector, newElementId } from '../../shared/elementId'
import { childPaths, elementPath } from '../../shared/elementPath'
import { holdsPlaced } from './groupLayout'
import { markupOf, takeMarks } from './markup'
import { DOOP_ATTR } from '../../shared/doopAttrs'

/**
 * The Layers panel's view of a frame: the element tree of its HTML, parsed
 * on the parent side (the iframe is sandboxed, so the panel cannot walk the
 * live document). Every node carries the same selector the frame runtime
 * produces for it (shared/elementPath.ts), which is what lets a row in the
 * panel and an outline in the frame refer to the same element.
 */

export type LayerKind = 'box' | 'text' | 'image' | 'svg'

export interface LayerNode {
  selector: string
  tag: string
  /** what the row shows: a text element shows its text, anything else its tag */
  label: string
  /** the first class (".hero") or id ("#nav") shown faint after the tag */
  detail: string
  kind: LayerKind
  /** switched off through the Layers panel's eye (see setElementHidden) */
  hidden: boolean
  /** carries `data-doop-locked`: the stage neither picks nor edits it */
  locked: boolean
  /** a component's main, or an instance of one */
  component?: 'main' | 'instance'
  /** Nested inside a linked placement, including a nested instance root. */
  internal?: true
  /** which component, for the row to show its name */
  componentId?: string
  /** the label is a name given in the Layers panel, not one read off the element */
  named?: boolean
  /** on an instance root: the part keys its saved overrides name, which tells
   *  its own name from one inherited from its main */
  namedParts?: string[]
  children: LayerNode[]
}

/* markup that renders nothing of its own has no place in a layer list */
const HIDDEN_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'BR', 'WBR'])
const IMAGE_TAGS = new Set(['IMG', 'PICTURE', 'VIDEO', 'CANVAS'])
/* elements the rail never offers an "inside" drop on: void elements
   (serialization drops anything prepended into them), raw-text elements
   (their content is text by definition) and restricted containers whose
   children the parser rewrites — a <p> dropped into a <select> is discarded
   on the next parse, one dropped into a <table> is hoisted out of it */
const NO_INSIDE_DROP = new Set([
  'AREA',
  'BASE',
  'BR',
  'COL',
  'EMBED',
  'HR',
  'IMG',
  'INPUT',
  'LINK',
  'META',
  'SOURCE',
  'TRACK',
  'WBR',
  'TEXTAREA',
  'SCRIPT',
  'STYLE',
  'TITLE',
  'IFRAME',
  'SELECT',
  'OPTGROUP',
  'OPTION',
  'DATALIST',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'COLGROUP',
])

/** True when any layer element may be dropped into this one. The list is
 *  the rail's hint; `moveElement` re-parses its result and refuses any move
 *  the parser would not preserve, so a tag missing here still cannot lose
 *  content. */
export function holdsChildren(tag: string): boolean {
  return !NO_INSIDE_DROP.has(tag.toUpperCase())
}

/** The nodes above the one with `selector`, outermost first — the rows that
 *  must be open for its row to show. Walked on the tree rather than derived
 *  from the selector string: a path anchored on an #id says nothing about the
 *  elements above that id. Null when the selector is not in the tree. */
/** The node a selector names, anywhere in the tree. */
export function findLayer(nodes: LayerNode[], selector: string): LayerNode | null {
  for (const n of nodes) {
    if (n.selector === selector) return n
    const hit = findLayer(n.children, selector)
    if (hit) return hit
  }
  return null
}

/** The layer as an export names it: by the Layers panel's name for it. */
export function elementExportTarget(frame: { html: string }, selector: string): { selector: string; name: string } {
  const node = findLayer(buildLayerTree(frame.html), selector)
  return { selector, name: node ? layerName(node) : 'element' }
}

/** The name a node shows for itself: "aside.rail", "#nav", or its text. */
export function layerName(node: LayerNode): string {
  return node.detail ? `${node.tag}${node.detail}` : node.label
}

/** What a component's main or instance is called in the panel: the component's name, unless the instance has a name
 *  of its own. A name inherited from the main is not its own; `rootKey` is the component's `rootPartKey`. */
export function componentRowName(node: LayerNode, component: { name: string }, rootKey: string | undefined): string {
  const own = node.component === 'instance' && !!rootKey && !!node.namedParts?.includes(rootKey)
  return own ? node.label : component.name
}

export function ancestorsOf(nodes: LayerNode[], selector: string): LayerNode[] | null {
  for (const node of nodes) {
    if (node.selector === selector) return []
    const below = ancestorsOf(node.children, selector)
    if (below) return [node, ...below]
  }
  return null
}

function ownText(el: Element): string {
  let text = ''
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === Node.TEXT_NODE) text += n.nodeValue ?? ''
  }
  return text.replace(/\s+/g, ' ').trim()
}

function detailOf(el: Element): string {
  if (el.id) return '#' + el.id
  const cls = el.getAttribute('class')?.trim().split(/\s+/)[0]
  return cls ? '.' + cls : ''
}

function toNode(el: Element, selector: string, internal: boolean): LayerNode {
  const node = defaultNode(el, selector, internal)
  if (internal) node.internal = true
  const name = el.getAttribute(DOOP_ATTR.name)?.trim()
  if (!name) return node
  const namedParts = nameOverrides(el)
  return { ...node, label: name, detail: '', named: true, ...(namedParts.length ? { namedParts } : {}) }
}

/** The part keys an instance root's saved overrides give a name to. A name its
 *  main carries is rendered onto every instance too, so the attribute alone
 *  cannot tell an instance's own name from an inherited one. */
function nameOverrides(el: Element): string[] {
  if (!el.hasAttribute(DOOP_ATTR.instance)) return []
  try {
    const parts: unknown = JSON.parse(el.getAttribute(DOOP_ATTR.overrides) ?? '{}')
    if (!parts || typeof parts !== 'object') return []
    return Object.entries(parts as Record<string, { attrs?: Record<string, unknown> } | null>)
      .filter(([, part]) => typeof part?.attrs?.[DOOP_ATTR.name] === 'string')
      .map(([key]) => key)
  } catch {
    return []
  }
}

function defaultNode(el: Element, selector: string, internal: boolean): LayerNode {
  const tag = el.tagName.toLowerCase()
  const drawingName = el.hasAttribute(DOOP_ATTR.drawing) ? el.getAttribute('data-name') : null
  const base = {
    selector,
    tag,
    detail: drawingName ? '' : detailOf(el),
    hidden: el.hasAttribute(DOOP_ATTR.hidden),
    locked: el.hasAttribute(DOOP_ATTR.locked),
    ...(el.hasAttribute(DOOP_ATTR.component)
      ? { component: 'main' as const, componentId: el.getAttribute(DOOP_ATTR.component) ?? '' }
      : el.hasAttribute(DOOP_ATTR.instance)
        ? { component: 'instance' as const, componentId: el.getAttribute(DOOP_ATTR.instance) ?? '' }
        : {}),
  }
  if (el.namespaceURI === 'http://www.w3.org/2000/svg')
    return { ...base, label: drawingName ?? 'svg', kind: 'svg', children: [] }
  if (IMAGE_TAGS.has(el.tagName)) return { ...base, label: drawingName ?? tag, kind: 'image', children: [] }
  const children = layerChildren(el, selector, internal || el.hasAttribute(DOOP_ATTR.instance))
  const text = ownText(el)
  if (children.length === 0 && text) {
    return { ...base, label: text.length > 60 ? text.slice(0, 57) + '…' : text, detail: '', kind: 'text', children }
  }
  return { ...base, label: drawingName ?? tag, kind: 'box', children }
}

function layerChildren(el: Element, path: string, internal = false): LayerNode[] {
  const out: LayerNode[] = []
  for (const [child, selector] of childPaths(el, path)) {
    /* an imported file's gradients and clips ride in a hidden defs host */
    if (HIDDEN_TAGS.has(child.tagName) || child.hasAttribute(DOOP_ATTR.defs)) continue
    out.push(toNode(child, selector, internal))
  }
  return out
}

/** The frame's layer tree: the body's children, in document order. */
export function buildLayerTree(html: string): LayerNode[] {
  if (!html) return []
  const { body } = readDocument(html)
  return layerChildren(body, elementPath(body))
}

/* Every view of one frame's layers (the Layers panel, the element panel, the
   composer's chip) reads the same tree, built once per change of the frame's
   HTML. One tree per frame, its current HTML's. The trees a view holds (the
   Layers panel: the frames its last walk read, open or searched) stay, since its
   rows keep them alive anyway; the others go, least recently read first, once
   the HTML they were built from passes the budget: a tree weighs about twice
   that HTML, so trees no view holds weigh some 8 MB at most however many frames
   a canvas has. A walk drops nothing until it ends, and a read drops only after
   building a tree: a hit costs no scan of the others. Nothing changes a tree
   once built. */
const TREE_HTML_BUDGET = 4 * 1024 * 1024
const trees = new Map<string, { html: string; tree: LayerNode[] }>()
const holds = new Map<string, Set<string>>()
let holding: Set<string> | null = null

/** `buildLayerTree` of the frame's HTML, shared with every other reader of it. */
export function layerTreeOf(frame: { id: string; html: string }): LayerNode[] {
  const hit = trees.get(frame.id)
  trees.delete(frame.id)
  holding?.add(frame.id)
  if (hit?.html === frame.html) {
    trees.set(frame.id, hit)
    return hit.tree
  }
  const tree = buildLayerTree(frame.html)
  trees.set(frame.id, { html: frame.html, tree })
  if (!holding) dropUnheldTrees(frame.id)
  return tree
}

/** Runs `read`, then holds the trees it read for `holder` in place of what it held before. */
export function holdingLayerTrees<T>(holder: string, read: () => T): T {
  const ids = new Set<string>()
  holding = ids
  try {
    return read()
  } finally {
    holding = null
    holds.set(holder, ids)
    dropUnheldTrees()
  }
}

export function releaseLayerTrees(holder: string) {
  holds.delete(holder)
  dropUnheldTrees()
}

/** Drops the least recently read trees no view holds until their HTML is within the budget. */
function dropUnheldTrees(justRead?: string) {
  const held = new Set<string>()
  for (const ids of holds.values()) for (const id of ids) held.add(id)
  const unheld = [...trees].filter(([id]) => !held.has(id))
  let over = unheld.reduce((sum, [, entry]) => sum + entry.html.length, -TREE_HTML_BUDGET)
  for (const [id, entry] of unheld) {
    if (over <= 0) break
    if (id === justRead) continue
    trees.delete(id)
    over -= entry.html.length
  }
}

/* The last document parsed for reading, so the questions a panel or a menu asks
   about one frame (hidden? locked? holds text?) and the tree built from it share
   one parse. One document only: it weighs about four times its HTML. */
let lastRead: { html: string; doc: Document } | null = null

/** A parsed document of `html` to read from, shared with every other reader:
 *  never change it. A change goes through `parse`, which gives its own. */
export function readDocument(html: string): Document {
  if (lastRead?.html === html) return lastRead.doc
  const doc = parse(html)
  lastRead = { html, doc }
  return doc
}

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

function serialize(doc: Document): string {
  return '<!doctype html>\n' + markupOf(doc.documentElement)
}

/** The element's own markup, for the clipboard. */
/* a selector from a stale tree may no longer parse or resolve — both are "gone" */
function find(doc: Document, selector: string): Element | null {
  try {
    return doc.querySelector(selector)
  } catch {
    return null
  }
}

export function elementHtml(html: string, selector: string): string | null {
  return find(readDocument(html), selector)?.outerHTML ?? null
}

export function elementName(html: string, selector: string): string | null {
  return find(readDocument(html), selector)?.getAttribute(DOOP_ATTR.name) ?? null
}

/** Compare a queued rename's document while allowing earlier renames to
 *  finish or roll back (a rename stamps the element's id too). Any other
 *  change can invalidate positional paths. */
export function htmlWithoutLayerNames(html: string): string {
  const doc = parse(html)
  for (const el of doc.querySelectorAll(`[${DOOP_ATTR.name}]`)) el.removeAttribute(DOOP_ATTR.name)
  for (const el of doc.querySelectorAll(`[${DOOP_ATTR.id}]`)) el.removeAttribute(DOOP_ATTR.id)
  return serialize(doc)
}

/** The `data-doop-id` the element at `selector` carries, or null. */
export function elementIdAt(html: string, selector: string): string | null {
  return find(readDocument(html), selector)?.getAttribute(DOOP_ATTR.id) ?? null
}

/** An element id no element in `html` carries yet. */
export function freshElementId(html: string): string {
  let id = newElementId()
  while (html.includes(`${DOOP_ATTR.id}="${id}"`)) id = newElementId()
  return id
}

/** The frame's HTML with the element's `data-doop-id` taken off again: a
 *  stamp rolled back with the write that made it. */
export function clearElementId(html: string, selector: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  el.removeAttribute(DOOP_ATTR.id)
  return serialize(doc)
}

/** The frame's HTML with the element at `selector` given this `data-doop-id`; null when none is there, or it has one. */
export function stampElement(html: string, selector: string, id: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el || el.hasAttribute(DOOP_ATTR.id)) return null
  el.setAttribute(DOOP_ATTR.id, id)
  return serialize(doc)
}

/** Whether both documents have the same body: a selector then names the same element in one as in the other. */
export function sameBody(a: string, b: string): boolean {
  return a === b || readDocument(a).body.outerHTML === readDocument(b).body.outerHTML
}

/** Whether both read as the same document, however each is written: a save is read back in the server's hand. */
export function sameDocument(a: string, b: string): boolean {
  return a === b || readDocument(a).documentElement.isEqualNode(readDocument(b).documentElement)
}

/** Whether both read as the same text, however each is written and whatever marks its layer had (shared/layerMarks.ts). */
export function sameText(a: string, b: string): boolean {
  if (a === b) return true
  const [one, other] = [document.createElement('template'), document.createElement('template')]
  one.innerHTML = a
  other.innerHTML = b
  const [text, layer] = [one.content.firstElementChild, other.content.firstElementChild]
  if (text && layer) takeMarks(text, layer)
  return one.content.isEqualNode(other.content)
}

/** The frame's HTML with the element that carries this `data-doop-id` written as `markup`, its own tag included but for
 *  the marks of its layer, and what it said `before` and says `after` (shared/elementEdit.ts is the server's side).
 *  Otherwise why it could not be: no element carries the id, or several do; the markup does not read as that one element
 *  there. */
export function rewriteElement(
  html: string,
  id: string,
  markup: string,
): { html: string; before: string; after: string } | 'gone' | 'malformed' {
  const doc = parse(html)
  const [el, another] = doc.querySelectorAll(elementIdSelector(id))
  if (!el?.parentElement || another) return 'gone'
  const holder = el.parentElement.cloneNode() as Element
  holder.innerHTML = markup
  const written = holder.firstElementChild
  if (!written || holder.childNodes.length > 1 || written.querySelector(elementIdSelector(id))) return 'malformed'
  written.setAttribute(DOOP_ATTR.id, id)
  takeMarks(written, el)
  const [before, after] = [markupOf(el), markupOf(written)]
  el.replaceWith(written)
  const now = serialize(doc)
  /* a list in a <p> ends the paragraph once the document is read again, and what held the list is left empty */
  const read = readDocument(now).querySelector(elementIdSelector(id))
  return read && markupOf(read) === after ? { html: now, before, after } : 'malformed'
}

/** Store a layer caption without changing its text, alt text, id or styles.
 *  `stamp` is the `data-doop-id` the element gets if it has none yet, so a
 *  later undo or redo finds it by identity rather than by position. */
export function setElementName(html: string, selector: string, name: string | null, stamp?: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  if (name === null) el.removeAttribute(DOOP_ATTR.name)
  else el.setAttribute(DOOP_ATTR.name, name)
  if (stamp && !el.hasAttribute(DOOP_ATTR.id)) el.setAttribute(DOOP_ATTR.id, stamp)
  return serialize(doc)
}

/** True when the element, or anything above it, carries the lock — a lock
 *  on a box covers everything inside it, as in Figma. `own` asks about the
 *  element's own attribute only (what a toggle flips). A selector that no
 *  longer resolves is not locked (there is nothing to protect). */
export function isElementLocked(html: string, selector: string, own = false): boolean {
  const el = find(readDocument(html), selector)
  if (!el) return false
  return own ? el.hasAttribute(DOOP_ATTR.locked) : !!el.closest(`[${DOOP_ATTR.locked}]`)
}

/** The frame's HTML with the element's own lock set or cleared, or null when
 *  the selector no longer resolves. Clearing never touches a lock above it. */
export function setElementLocked(html: string, selector: string, locked: boolean): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  if (locked) el.setAttribute(DOOP_ATTR.locked, 'true')
  else el.removeAttribute(DOOP_ATTR.locked)
  return serialize(doc)
}

/* Every selector resolved against one document before anything changes: the
   paths are positional, so removing or inserting one element would shift the
   nth-of-type steps of the others. Null when any of them is gone. */
function findAll(doc: Document, selectors: string[]): Element[] | null {
  const found: Element[] = []
  for (const selector of selectors) {
    const el = find(doc, selector)
    if (!el) return null
    if (!found.includes(el)) found.push(el)
  }
  return found
}

/* the picked elements that are not inside another picked one — a box that
   goes (or is copied) takes its children with it */
function outermost(els: Element[]): Element[] {
  return els.filter((el) => !els.some((other) => other !== el && other.contains(el)))
}

/** The elements in document order, outermost only. */
function inDocumentOrder(els: Element[]): Element[] {
  return outermost(els).sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
}

/** The selectors in document order, outermost only: a picked element
 *  inside another picked one folds into it. Null when any selector does
 *  not resolve. */
export function outermostSelectors(html: string, selectors: string[]): string[] | null {
  const doc = parse(html)
  const selectorOf = new Map<Element, string>()
  for (const sel of selectors) {
    const el = find(doc, sel)
    if (!el) return null
    if (!selectorOf.has(el)) selectorOf.set(el, sel)
  }
  return inDocumentOrder([...selectorOf.keys()]).map((el) => selectorOf.get(el)!)
}

/** What became of the element `selector` names in `before` in `after`, a
 *  later save of the same frame: `kept` or `gone` when that can be shown,
 *  `unsure` when it cannot. Its markup missing proves nothing (an edit to its
 *  text, style or attributes changes that too), so the element is followed
 *  by its `data-doop-id` when it has one. Without one, fewer elements of its
 *  shape (its tag tree, which such an edit keeps) mean it went; the same
 *  number or more could be either, since another edit may have added one. */
export function elementFate(before: string, after: string, selector: string): 'kept' | 'gone' | 'unsure' {
  const el = find(parse(before), selector)
  if (!el) return 'unsure'
  if (after.includes(el.outerHTML)) return 'kept'
  const doc = parse(after)
  const id = el.getAttribute(DOOP_ATTR.id)
  if (id)
    return [...doc.querySelectorAll(`[${DOOP_ATTR.id}]`)].some((e) => e.getAttribute(DOOP_ATTR.id) === id)
      ? 'kept'
      : 'gone'
  const shape = shapeOf(el)
  const count = (d: Document) => [...d.getElementsByTagName(el.tagName)].filter((e) => shapeOf(e) === shape).length
  return count(doc) < count(el.ownerDocument) ? 'gone' : 'unsure'
}

function shapeOf(el: Element): string {
  return `${el.tagName}(${[...el.children].map(shapeOf).join(',')})`
}

/** The frame's HTML with every element removed, or null when any selector no longer resolves. */
export function removeElements(html: string, selectors: string[]): string | null {
  const doc = parse(html)
  const els = findAll(doc, selectors)
  if (!els?.length) return null
  for (const el of outermost(els)) el.remove()
  return serialize(doc)
}

/** The elements' markup in document order, outermost only, for the clipboard. */
export function elementsHtml(html: string, selectors: string[]): string | null {
  const els = findAll(parse(html), selectors)
  if (!els?.length) return null
  return inDocumentOrder(els)
    .map((el) => el.outerHTML)
    .join('')
}

/** The frame's HTML with the element's markup swapped for `outerHtml`. */
export function replaceElement(html: string, selector: string, outerHtml: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  el.outerHTML = outerHtml
  return serialize(doc)
}

/* The Layers panel's eye on an element. The element stays in the markup,
   marked and switched off with an inline display — so the live frame, every
   export and an agent's screenshot agree it is not there, with no runtime
   rule to carry around (DOOP_ATTR.hidden), and the inline display it had
   before is kept beside it (DOOP_ATTR.display) to put exactly that back. */

/** Whether the element is hidden; null when the selector no longer resolves. */
export function isElementHidden(html: string, selector: string): boolean | null {
  const el = find(readDocument(html), selector)
  return el ? el.hasAttribute(DOOP_ATTR.hidden) : null
}

/** The frame's HTML with the element hidden or shown — the input itself
 *  when it already is, null when the selector no longer resolves. Hiding
 *  sets `display: none !important` inline (author CSS cannot put it back)
 *  and remembers any inline display the element had; showing restores it. */
export function setElementHidden(html: string, selector: string, hidden: boolean): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  if (el.hasAttribute(DOOP_ATTR.hidden) === hidden) return html
  const { style } = el as HTMLElement
  if (hidden) {
    if (style.display) {
      const priority = style.getPropertyPriority('display')
      el.setAttribute(DOOP_ATTR.display, priority ? `${style.display} !${priority}` : style.display)
    }
    el.setAttribute(DOOP_ATTR.hidden, 'true')
    style.setProperty('display', 'none', 'important')
  } else {
    const prior = el.getAttribute(DOOP_ATTR.display)
    el.removeAttribute(DOOP_ATTR.hidden)
    el.removeAttribute(DOOP_ATTR.display)
    if (prior) {
      const [value = '', priority = ''] = prior.split(' !')
      style.setProperty('display', value, priority)
    } else style.removeProperty('display')
    if (!el.getAttribute('style')) el.removeAttribute('style')
  }
  return serialize(doc)
}

/** The frame's HTML with every element hidden or shown, null when any
 *  selector no longer resolves. */
export function setElementsHidden(html: string, selectors: string[], hidden: boolean): string | null {
  let next = html
  // Hiding marks attributes only, so the positional paths hold between steps.
  for (const selector of selectors) {
    const step = setElementHidden(next, selector, hidden)
    if (step === null) return null
    next = step
  }
  return next
}

/** The frame's HTML with a copy of each element inserted right after it,
 *  and the copies' paths in document order; a picked element inside another
 *  picked one is copied with its box. The copies share one id renaming, so
 *  a label copied with its input points at the copied input. */
export function duplicateElements(
  html: string,
  selectors: string[],
  /** an attribute set on every copy's root, such as a carried-style scope:
   *  one value for all, or one per copy in document order */
  mark?: { name: string; value: string | readonly string[] },
): { html: string; selectors: string[]; renamed: Record<string, string> } | null {
  const doc = parse(html)
  const els = findAll(doc, selectors)
  if (!els?.length) return null
  const originals = inDocumentOrder(els)
  const copies = originals.map((el) => el.cloneNode(true) as Element)
  const renamed = renameIds(doc, copies)
  if (mark)
    copies.forEach((copy, i) => {
      const value = typeof mark.value === 'string' ? mark.value : mark.value[i]
      if (value !== undefined) copy.setAttribute(mark.name, value)
    })
  originals.forEach((el, i) => el.after(copies[i]!))
  return { html: serialize(doc), selectors: copies.map(elementPath), renamed }
}

/** Rename, in `el` and its descendants, every id `doc` already uses, and
 *  the references among them — for an element about to enter `doc` from
 *  another document. Returns the renaming, old id to new. */
export function uniqueIdsIn(doc: Document, el: Element): Record<string, string> {
  return renameIds(doc, [el], true)
}

/** Where a moved element lands relative to its target: as its previous or
 *  next sibling, or as its first child. */
export type DropPlace = 'before' | 'after' | 'inside'

export interface DropTarget {
  selector: string
  place: DropPlace
}

/** Computed in the live document: match the slot's CSS order and remove
 * transform translation without discarding its rotation or scale. */
export interface FlowPlacement {
  order: string
  orderChanged?: boolean
  transform?: string
  /** the element was in flow already: only its drag offset goes */
  fromFlow?: boolean
  /** the slot is in a flex box, whose items keep their size */
  flexItem?: boolean
  /** a box that places its layers by hand: the element goes absolute here,
   *  in design px from the box's containing block */
  absolute?: { left: number; top: number }
}

/* what pins an element in place, which a slot in a flow replaces */
const PLACEMENT_PROPS = ['position', 'inset', 'left', 'top', 'right', 'bottom', 'translate', 'float', 'z-index']

function placeInFlow(style: CSSStyleDeclaration, flow: FlowPlacement, el?: Element) {
  if (flow.absolute) {
    for (const name of ['inset', 'right', 'bottom', 'translate', 'order', 'flex-shrink', 'float'])
      style.removeProperty(name)
    style.setProperty('position', 'absolute')
    style.setProperty('left', `${flow.absolute.left}px`)
    style.setProperty('top', `${flow.absolute.top}px`)
    return
  }
  const order = () => {
    if (flow.order === '0') style.removeProperty('order')
    else style.setProperty('order', flow.order)
  }
  if (flow.fromFlow) {
    style.removeProperty('translate')
    if (flow.orderChanged) order()
    return
  }
  if (style.getPropertyValue('position')) {
    /* placed by its own inline styles: dropping them puts it in the flow,
       positioned still when it holds layers placed absolute in it */
    for (const name of PLACEMENT_PROPS) style.removeProperty(name)
    if (el && holdsPlaced(el)) style.setProperty('position', 'relative')
    order()
    if (flow.flexItem) style.setProperty('flex-shrink', '0')
    return
  }
  // Placed by a stylesheet: override it. Relative positioning also preserves
  // the containing block for positioned descendants.
  for (const [name, value] of Object.entries({
    position: 'relative',
    inset: 'auto',
    'inset-block': 'auto',
    'inset-inline': 'auto',
    translate: 'none',
    float: 'none',
    order: flow.order,
    'grid-area': 'auto',
  }))
    style.setProperty(name, value, 'important')
}

export interface MovedElement {
  html: string
  /** the element's selector after the move — its path changes with its position */
  selector: string
  /** ids the destination already used, by their new names */
  renamed?: Record<string, string>
}

/** Insert a clipboard layer as a sibling, keeping ids and SVG references unique. */
export function insertElement(html: string, selector: string | null, outerHtml: string): MovedElement | null {
  const inserted = insertElements(html, selector, outerHtml)
  const [only, ...more] = inserted?.selectors ?? []
  return inserted && only && !more.length ? { html: inserted.html, selector: only } : null
}

/** Insert the clipboard's layers, in order, as siblings after `selector` (or
 *  at the end of the body); null when the markup holds loose text, does not
 *  survive a round trip, or the target is gone. */
export function insertElements(
  html: string,
  selector: string | null,
  outerHtml: string,
): { html: string; selectors: string[]; renamed: Record<string, string> } | null {
  const doc = parse(html)
  const at = selector ? find(doc, selector) : null
  if (selector && (!at || !doc.body.contains(at) || at === doc.body)) return null
  // A row needs a tbody context, a cell needs a tr, and SVG children need
  // their namespace. Parsing a standalone document discards those wrappers.
  const source = (at?.parentElement ?? doc.body).cloneNode(false) as Element
  source.innerHTML = outerHtml
  if (!source.children.length) return null
  if ([...source.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) return null
  const copies = [...source.children]
  const renamed = renameIds(doc, copies)
  let after = at
  for (const copy of copies) {
    if (after) after.after(copy)
    else doc.body.append(copy)
    after = copy
  }
  const next = serialize(doc)
  const selectors = copies.map(elementPath)
  const reparsed = parse(next)
  if (copies.some((copy, i) => find(reparsed, selectors[i]!)?.outerHTML !== copy.outerHTML)) return null
  return { html: next, selectors, renamed }
}

/** Put a layer from another frame next to, or into, the target: the markup
 *  arrives as it left, keeping its own ids unless the destination already
 *  uses one (then that id, and the references to it, take a fresh name).
 *  Null when the target is gone, cannot hold the element, sits under a lock,
 *  or the saved markup would not keep the move. */
export function placeElement(html: string, target: DropTarget, outerHtml: string): MovedElement | null {
  const doc = parse(html)
  const at = find(doc, target.selector)
  if (!at || !doc.body.contains(at)) return null
  const parent = target.place === 'inside' ? at : at.parentElement
  if (!parent || parent === doc.documentElement || parent.closest(`[${DOOP_ATTR.locked}]`)) return null
  if (target.place === 'inside' && !holdsChildren(at.tagName)) return null
  // Parse in the slot's own context, as insertElements does, so rows, cells
  // and SVG children keep their wrappers and namespace.
  const source = parent.cloneNode(false) as Element
  source.innerHTML = outerHtml
  const [el, ...more] = [...source.children]
  if (!el || more.length) return null
  if ([...source.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) return null
  const renamed = renameIds(doc, [el], true)
  if (target.place === 'inside') at.prepend(el)
  else if (target.place === 'before') at.before(el)
  else at.after(el)
  const next = serialize(doc)
  const selector = elementPath(el)
  /* the saved markup is what everyone re-parses: a drop the parser would
     restructure — a block into a <p> closes the paragraph and spills its
     later siblings out — is no drop, so the whole body has to come back as
     it stands */
  if (parse(next).body.outerHTML !== doc.body.outerHTML) return null
  return { html: next, selector, renamed }
}

/* the neighbouring layer the rail shows: markup that draws nothing is stepped over */
function visibleSibling(el: Element, dir: -1 | 1): Element | null {
  let cur = dir === -1 ? el.previousElementSibling : el.nextElementSibling
  while (cur && HIDDEN_TAGS.has(cur.tagName)) cur = dir === -1 ? cur.previousElementSibling : cur.nextElementSibling
  return cur
}

/** True when the element already sits where the drop would put it, as the
 *  rail shows it — hopping over a hidden <script> is not a move. */
function alreadyAt(el: Element, at: Element, where: DropPlace): boolean {
  if (where === 'before') return visibleSibling(el, 1) === at
  if (where === 'after') return visibleSibling(el, -1) === at
  const first = at.firstElementChild
  return el === (first && HIDDEN_TAGS.has(first.tagName) ? visibleSibling(first, 1) : first)
}

/* a canvas group whose last layer left goes with it, as in a design tool */
function dropEmptyCanvasGroup(left: Element | null, parent: Element) {
  if (left && left !== parent && left.getAttribute(DOOP_ATTR.drawing) === 'group' && !left.children.length)
    left.remove()
}

// Keep size, rotation and scale, but let DOM order (or the box's own
// placement) determine where it lands.
function placeMoved(el: Element, flow: FlowPlacement) {
  const style = (el as HTMLElement | SVGElement).style
  placeInFlow(style, flow, el)
  if (flow.transform !== undefined) style.setProperty('transform', flow.transform, 'important')
  if (!el.getAttribute('style')) el.removeAttribute('style')
}

/* the saved markup is what everyone re-parses: a move the parser would
   drop or hoist (into a void element, a <select>, a <table>) is no move */
function keptByParse(html: string, els: Element[]): boolean {
  const reparsed = parse(html)
  return els.every((el) => find(reparsed, elementPath(el))?.outerHTML === el.outerHTML)
}

function move(doc: Document, el: Element, at: Element, where: DropPlace, flow?: FlowPlacement): MovedElement | null {
  if (el === at || el.contains(at)) return null
  if (alreadyAt(el, at, where) && !flow?.orderChanged && flow?.transform === undefined && !flow?.absolute) return null
  if (where === 'inside' && !holdsChildren(at.tagName)) return null
  const parent = where === 'inside' ? at : at.parentElement
  if (!parent || parent.closest(`[${DOOP_ATTR.locked}]`) || !doc.body.contains(parent)) return null
  const left = el.parentElement
  if (where === 'inside') at.prepend(el)
  else if (where === 'before') at.before(el)
  else at.after(el)
  dropEmptyCanvasGroup(left, parent)
  if (flow) placeMoved(el, flow)
  const html = serialize(doc)
  const selector = elementPath(el)
  if (!keptByParse(html, [el])) return null
  return { html, selector }
}

/** The frame's HTML with the element moved next to, or into, the target.
 *  Null when either selector no longer resolves, the target sits inside the
 *  element (a node cannot hold itself), the target cannot hold it (an
 *  <input>, a <select>), or the element is already there. */
export function moveElement(
  html: string,
  selector: string,
  target: DropTarget,
  flow?: FlowPlacement,
): MovedElement | null {
  const doc = parse(html)
  const el = find(doc, selector)
  const at = find(doc, target.selector)
  if (!el || !at) return null
  return move(doc, el, at, target.place, flow)
}

/** The frame's HTML with the elements moved together, as one run in
 *  document order, next to or into the target — what a group drag in the
 *  rail does. A member inside another member rides along with it. `flows`
 *  carries each member's slot placement, keyed by its selector. Null when
 *  a selector or the target no longer resolves, the target is a member or
 *  sits inside one, the target cannot hold them, their destination is
 *  locked or outside the body, or nothing would change. Returns their
 *  selectors after the move, in the order given. */
export function moveElements(
  html: string,
  selectors: string[],
  target: DropTarget,
  flows?: ReadonlyMap<string, FlowPlacement | undefined>,
): { html: string; selectors: string[] } | null {
  const doc = parse(html)
  const els: Element[] = []
  const selectorOf = new Map<Element, string>()
  for (const sel of selectors) {
    const el = find(doc, sel)
    if (!el) return null
    els.push(el)
    if (!selectorOf.has(el)) selectorOf.set(el, sel)
  }
  const at = find(doc, target.selector)
  if (!at || !els.length) return null
  /* a picked element inside another picked one goes with it, not on its own */
  const members = inDocumentOrder(els)
  if (members.some((el) => el === at || el.contains(at))) return null
  if (target.place === 'inside' && !holdsChildren(at.tagName)) return null
  const parent = target.place === 'inside' ? at : at.parentElement
  if (!parent || parent.closest(`[${DOOP_ATTR.locked}]`) || !doc.body.contains(parent)) return null
  const before = serialize(doc)
  const left = members.map((el) => el.parentElement)
  if (target.place === 'inside') at.prepend(...members)
  else if (target.place === 'before') at.before(...members)
  else {
    let prev: Element = at
    for (const el of members) {
      prev.after(el)
      prev = el
    }
  }
  members.forEach((el, i) => dropEmptyCanvasGroup(left[i] ?? null, parent))
  for (const el of members) {
    const flow = flows?.get(selectorOf.get(el) ?? '')
    if (flow) placeMoved(el, flow)
  }
  const next = serialize(doc)
  if (next === before) return null
  if (!keptByParse(next, members)) return null
  return { html: next, selectors: els.map(elementPath) }
}

/** The frame's HTML with the element swapped past the layer above (-1) or
 *  below (1) it. Null at either end of the list. */
export function shiftElement(html: string, selector: string, dir: -1 | 1): MovedElement | null {
  const doc = parse(html)
  const el = find(doc, selector)
  const sibling = el && visibleSibling(el, dir)
  if (!el || !sibling) return null
  return move(doc, el, sibling, dir === -1 ? 'before' : 'after')
}

/** Restack the elements among their siblings, as Figma does for a set:
 *  forward and backward step each over the next or previous sibling outside
 *  the set (so the set stays together and a member already at the end
 *  stays), front and back put each at its parent's end, keeping their
 *  order. Elements in several parents move within their own. Null when
 *  nothing changed or a parent is locked. Returns the elements' selectors
 *  after the move, in the order given. */
export function reorderElements(
  html: string,
  selectors: string[],
  move: 'forward' | 'backward' | 'front' | 'back',
): { html: string; selectors: string[] } | null {
  const doc = parse(html)
  const els = selectors.map((sel) => find(doc, sel))
  if (els.some((el) => !el)) return null
  const set = new Set(els as Element[])
  for (const el of set) if (!el.parentElement || el.parentElement.closest(`[${DOOP_ATTR.locked}]`)) return null
  /* document order; a step forward is applied from the last member back, so
     a member never leaps over another */
  const ordered = [...set].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  const toFront = move === 'forward' || move === 'front'
  let changed = false
  if (move === 'front' || move === 'back') {
    /* each parent's members go to its edge as one group, keeping their
       order; a group that already fills that edge stays */
    const groups = new Map<Element, Element[]>()
    for (const el of ordered) {
      const parent = el.parentElement!
      groups.set(parent, [...(groups.get(parent) ?? []), el])
    }
    for (const [parent, members] of groups) {
      const visible = [...parent.children].filter((c) => !HIDDEN_TAGS.has(c.tagName))
      const edge = toFront ? visible.slice(-members.length) : visible.slice(0, members.length)
      if (edge.every((c) => set.has(c))) continue
      if (toFront) parent.append(...members)
      else parent.prepend(...members)
      changed = true
    }
  } else {
    if (toFront) ordered.reverse()
    for (const el of ordered) {
      const over = visibleSibling(el, toFront ? 1 : -1)
      if (!over || set.has(over)) continue
      if (toFront) over.after(el)
      else over.before(el)
      changed = true
    }
  }
  if (!changed) return null
  return { html: serialize(doc), selectors: (els as Element[]).map(elementPath) }
}

/* attributes whose value is an id, or a space-separated list of ids */
const ID_REF_ATTRS = new Set([
  'for',
  'form',
  'list',
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
])
/* SVG paint servers, clips, masks, filters and markers: url(#id), in any attribute or inline style */
const URL_REF = /url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g

/** Give every id inside `copies` a fresh name and point the copies' own
 *  references at the new names: label for, #fragment links, aria relations,
 *  SVG use/href and url(#…) paints. Ids must stay unique — a copied id makes
 *  selectors resolve to the original subtree — and a reference left on the
 *  old name would keep wiring the copy to the original. Copies made together
 *  share one renaming, so references between them follow along; references
 *  to ids outside the copies are left alone. `clashesOnly` renames only the
 *  ids the document already holds, for markup that is moving rather than
 *  copied; the ids it keeps are reserved first, so a renamed one cannot
 *  land on a kept one. Returns the renaming, old id to new. */
function renameIds(doc: Document, copies: Element[], clashesOnly = false): Record<string, string> {
  /* a copy is a new element: the comments and links on the original stay
     the original's (a layer moving in from another frame keeps its id) */
  for (const copy of copies) {
    for (const node of [copy, ...copy.querySelectorAll(`[${DOOP_ATTR.id}]`)]) {
      /* a layer moving in from a duplicated frame can bring an id this
         document already holds: the element here keeps its comments */
      const taken = doc.querySelector(`[${DOOP_ATTR.id}="${CSS.escape(node.getAttribute(DOOP_ATTR.id) ?? '')}"]`)
      if (!clashesOnly || taken) node.removeAttribute(DOOP_ATTR.id)
    }
  }
  const renamed = new Map<string, string>()
  const taken = new Set<string>()
  const withId = copies.flatMap((copy) => [copy, ...copy.querySelectorAll('[id]')]).filter((n) => n.id)
  /* a layer moving in from another frame keeps its id while it is free here */
  const kept = (node: Element) => clashesOnly && !doc.getElementById(node.id)
  for (const node of withId) if (kept(node)) taken.add(node.id)
  for (const node of withId) {
    if (kept(node)) continue
    let next = `${node.id}-copy`
    for (let n = 2; doc.getElementById(next) || taken.has(next); n++) next = `${node.id}-copy-${n}`
    renamed.set(node.id, next)
    taken.add(next)
    node.id = next
  }
  if (renamed.size === 0) return {}
  const rename = (id: string) => renamed.get(id) ?? id
  for (const node of copies.flatMap((copy) => [copy, ...copy.querySelectorAll('*')])) {
    for (const { name, value } of [...node.attributes]) {
      let next = value
      if (name === 'href' || name === 'xlink:href') {
        if (value.startsWith('#')) next = `#${rename(value.slice(1))}`
      } else if (ID_REF_ATTRS.has(name)) {
        next = value.replace(/\S+/g, rename)
      }
      next = next.replace(URL_REF, (_, quote: string, id: string) => `url(${quote}#${rename(id)}${quote})`)
      if (next !== value) node.setAttribute(name, next)
    }
    /* a <style> carried inside the copy can name its own defs too */
    if (node.tagName === 'STYLE' && node.textContent) {
      const css = node.textContent.replace(
        URL_REF,
        (_, quote: string, id: string) => `url(${quote}#${rename(id)}${quote})`,
      )
      if (css !== node.textContent) node.textContent = css
    }
  }
  return Object.fromEntries(renamed)
}

/* ---- grouping: ⌘G, ⌥⌘G and ⇧⌘G as markup ---- */

/* containers a wrapper may not go inside, nor be: their children are rows,
   cells or options the parser keeps only directly under them */
const UNWRAPPABLE_PARENTS = new Set([
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'SELECT',
  'OPTGROUP',
  'DATALIST',
  'UL',
  'OL',
])

export interface GroupOptions {
  /** the wrapper's layer name, as the Layers panel shows it */
  name: string
  /** inline styles for the wrapper (auto layout's flex), none for a plain group */
  style?: string
  /** inline styles each wrapped element takes on (auto layout drops their
   *  margins), or per element, by its index in `selectors`; null removes one */
  childStyle?: StyleChanges | ((index: number) => StyleChanges)
  /** wrap the elements in the order `selectors` lists them (a flex group's
   *  flow order) rather than the order the document holds them */
  inGivenOrder?: boolean
  /** mark the wrapper a canvas group, which a click picks as a whole */
  drawing?: boolean
}

type StyleChanges = Record<string, string | null>

function restyle(el: Element, styles: StyleChanges) {
  const style = (el as HTMLElement).style
  for (const [prop, value] of Object.entries(styles)) {
    if (value === null) style.removeProperty(prop)
    else if (value.endsWith(' !important')) style.setProperty(prop, value.slice(0, -' !important'.length), 'important')
    else style.setProperty(prop, value)
  }
  if (!el.getAttribute('style')) el.removeAttribute('style')
}

/** The frame's HTML with the elements wrapped in one new `div`, placed where
 *  the first of them was, and the wrapper's path. The elements must share a
 *  parent (a group holds siblings); a wrapper in normal flow is static, so
 *  absolutely positioned children keep the box they were placed in. Null when
 *  they do not share one, sit in a table or list, or are locked. */
export function groupElements(
  html: string,
  selectors: string[],
  { name, style, childStyle, inGivenOrder, drawing }: GroupOptions,
): { html: string; selector: string } | null {
  const doc = parse(html)
  const found = findAll(doc, selectors)
  if (!found?.length) return null
  const els = inDocumentOrder(found)
  if (inGivenOrder && els.length !== found.length) return null
  const parent = els[0]!.parentElement
  if (!parent || els.some((el) => el.parentElement !== parent)) return null
  if (UNWRAPPABLE_PARENTS.has(parent.tagName) || parent.closest(`[${DOOP_ATTR.locked}]`)) return null
  if (els.some((el) => el.hasAttribute(DOOP_ATTR.locked))) return null
  const svg = parent.namespaceURI === 'http://www.w3.org/2000/svg'
  const wrapper = svg ? doc.createElementNS(parent.namespaceURI, 'g') : doc.createElement('div')
  wrapper.setAttribute(DOOP_ATTR.name, name)
  if (drawing && !svg) wrapper.setAttribute(DOOP_ATTR.drawing, 'group')
  if (style && !svg) wrapper.setAttribute('style', style)
  els[0]!.before(wrapper)
  for (const el of inGivenOrder ? found : els) {
    wrapper.append(el)
    if (!childStyle || svg) continue
    restyle(el, typeof childStyle === 'function' ? childStyle(found.indexOf(el)) : childStyle)
  }
  const next = serialize(doc)
  const selector = elementPath(wrapper)
  if (find(parse(next), selector)?.outerHTML !== wrapper.outerHTML) return null
  return { html: next, selector }
}

/** The frame's HTML with each element swapped for its children, and the
 *  children's paths: the group goes, what it held stays where it was. Only
 *  boxes holding elements unwrap (text would lose the box that styled it);
 *  null when none of them can. */
export function ungroupElements(
  html: string,
  selectors: string[],
  /** inline styles for freed children, by their path before the unwrap (a
   *  positioned group's layers are placed where they were) */
  childStyles: Record<string, StyleChanges> = {},
): { html: string; selectors: string[] } | null {
  const doc = parse(html)
  const found = findAll(doc, selectors)
  if (!found?.length) return null
  const groups = outermost(found).filter(
    (el) =>
      el !== doc.body &&
      el.children.length > 0 &&
      !ownText(el) &&
      !IMAGE_TAGS.has(el.tagName) &&
      !el.closest(`[${DOOP_ATTR.locked}]`) &&
      (!el.hasAttribute(DOOP_ATTR.drawing) || el.getAttribute(DOOP_ATTR.drawing) === 'group') &&
      !(el.parentElement && UNWRAPPABLE_PARENTS.has(el.parentElement.tagName)),
  )
  if (!groups.length) return null
  const freed: Element[] = []
  /* paths read before any unwrap, which shifts them */
  for (const [path, styles] of Object.entries(childStyles)) {
    const child = find(doc, path)
    if (child && groups.includes(child.parentElement!)) restyle(child, styles)
  }
  for (const group of groups) {
    const children = [...group.children]
    group.replaceWith(...group.childNodes)
    freed.push(...children)
  }
  const next = serialize(doc)
  return { html: next, selectors: freed.map(elementPath) }
}

/* elements that hold no content of their own: a link goes around them, not inside */
const LINK_WRAPPED = new Set(['IMG', 'PICTURE', 'VIDEO', 'CANVAS', 'IFRAME', 'INPUT', 'HR', 'BR', 'EMBED', 'OBJECT'])

/** The link an element is, holds alone, or sits alone inside. */
function linkOf(el: Element): Element | null {
  if (el.tagName === 'A') return el
  if (el.childNodes.length === 1 && el.firstElementChild?.tagName === 'A') return el.firstElementChild
  const parent = el.parentElement
  if (parent?.tagName === 'A' && parent.childNodes.length === 1) return parent
  return null
}

/** The element's link target, or null when it has none. */
export function elementLink(html: string, selector: string): string | null {
  const el = find(parse(html), selector)
  return el ? (linkOf(el)?.getAttribute('href') ?? null) : null
}

/** Link `el` to `href` (null unlinks) in its document; false when there is
 *  nothing to unlink or the element cannot take a link. */
/* what makes an element a link; everything else an inner link wears stays */
const LINK_ONLY_ATTRS = [
  'href',
  'xlink:href',
  'target',
  'rel',
  'download',
  'hreflang',
  'ping',
  'referrerpolicy',
  'type',
]
const SVG_NS = 'http://www.w3.org/2000/svg'

/** A plain box in the link's place: a span (a `g` for a link inside SVG,
 *  which an HTML span would be thrown out of on load), with its content and
 *  every attribute but the ones that make it a link (class, style, id stay). */
function demoteLink(doc: Document, link: Element): Element {
  const box = link.namespaceURI === SVG_NS ? doc.createElementNS(SVG_NS, 'g') : doc.createElement('span')
  for (const { name, value } of [...link.attributes]) {
    if (!LINK_ONLY_ATTRS.includes(name)) box.setAttribute(name, value)
  }
  box.append(...link.childNodes)
  link.replaceWith(box)
  return box
}

function linkElement(doc: Document, el: Element, href: string | null, swaps: Map<Element, Element>): boolean {
  const link = linkOf(el)
  if (href === null) {
    if (!link) return false
    if (link === el) {
      /* the link itself picked: keep the element, drop what made it a link */
      el.removeAttribute('href')
      el.removeAttribute('target')
    } else link.replaceWith(...link.childNodes)
    return true
  }
  if (link) {
    link.setAttribute('href', href)
    return true
  }
  /* already inside a link (a picked parent linked a moment ago): retarget
     that one, since a link inside a link is split apart on load */
  const around = el.parentElement?.closest('a')
  if (around) {
    around.setAttribute('href', href)
    return true
  }
  const a = doc.createElement('a')
  a.setAttribute('href', href)
  if (LINK_WRAPPED.has(el.tagName) || el.namespaceURI === 'http://www.w3.org/2000/svg') {
    if (el.parentElement?.namespaceURI === 'http://www.w3.org/2000/svg') return false
    el.replaceWith(a)
    a.append(el)
  } else {
    /* the links inside become plain spans under the one around them (a link
       inside a link is split apart on load), keeping their looks and ids */
    for (const inner of [...el.querySelectorAll('a')]) swaps.set(inner, demoteLink(doc, inner))
    a.append(...el.childNodes)
    el.append(a)
  }
  return true
}

/** The frame's HTML with each element linked to `href`, and every element's
 *  path afterwards, in the order given: a link gets the new target, an image
 *  (or any element with no content of its own, and SVG) is wrapped in one,
 *  anything else has its content wrapped. Null `href` takes links off (the
 *  link element, or the one link wrapping the element or its content, gives
 *  way to its content). Every element is found before any changes, since
 *  wrapping one shifts its siblings' positions. Null when an element no
 *  longer resolves or none of them changed. */
export function setElementsLink(
  html: string,
  selectors: string[],
  href: string | null,
): { html: string; selectors: string[] } | null {
  const doc = parse(html)
  const els = selectors.map((selector) => find(doc, selector))
  if (els.some((el) => !el || el === doc.body)) return null
  /* outermost first, so a picked child finds its picked parent's new link */
  const order = [...els].sort((a, b) => (a!.compareDocumentPosition(b!) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  /* inner links a wrap turned into spans: a picked one is followed there */
  const swaps = new Map<Element, Element>()
  const current = (el: Element) => swaps.get(el) ?? el
  const changed = order.map((el) => linkElement(doc, current(el!), href, swaps))
  if (!changed.includes(true)) return null
  return { html: serialize(doc), selectors: els.map((el) => elementPath(current(el!))) }
}

/** One element's `setElementsLink`. */
export function setElementLink(
  html: string,
  selector: string,
  href: string | null,
): { html: string; selector: string } | null {
  const linked = setElementsLink(html, [selector], href)
  return linked ? { html: linked.html, selector: linked.selectors[0]! } : null
}

/** The frame's HTML with the elements swapped for the clipboard's layers,
 *  which land where the first of them was (paste to replace), and
 *  the pasted layers' paths. Null when an element is gone or locked, or the
 *  markup does not survive a round trip. */
export function replaceElementsWith(
  html: string,
  selectors: string[],
  outerHtml: string,
): { html: string; selectors: string[]; renamed: Record<string, string> } | null {
  const doc = parse(html)
  const found = findAll(doc, selectors)
  if (!found?.length) return null
  const els = inDocumentOrder(found)
  const first = els[0]!
  if (els.some((el) => el === doc.body || el.closest(`[${DOOP_ATTR.locked}]`))) return null
  const source = (first.parentElement ?? doc.body).cloneNode(false) as Element
  source.innerHTML = outerHtml
  if (!source.children.length) return null
  if ([...source.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) return null
  const copies = [...source.children]
  const renamed = renameIds(doc, copies)
  first.before(...copies)
  for (const el of els) el.remove()
  const next = serialize(doc)
  const paths = copies.map(elementPath)
  const reparsed = parse(next)
  if (copies.some((copy, i) => find(reparsed, paths[i]!)?.outerHTML !== copy.outerHTML)) return null
  return { html: next, selectors: paths, renamed }
}

/** The part key of a component's root. Its instances' overrides of the root sit
 *  under it, even on a nested instance, whose own part attribute names its
 *  place in the outer component instead. */
export function rootPartKey(def: WireComponentDef): string | undefined {
  const holder = document.createElement('template')
  holder.innerHTML = def.template
  return holder.content.firstElementChild?.getAttribute(DOOP_ATTR.part) ?? undefined
}
