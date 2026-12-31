import type { WireComponentDef } from '../../shared/components'
import { elementIdSelector, newElementId } from '../../shared/elementId'
import { childPaths, elementPath } from '../../shared/elementPath'
import { isCanvasElementHtml } from '../../shared/canvasPreview'
import { holdsPlaced } from './groupLayout'
import { markupOf, takeMarks } from './markup'
import { DOOP_ATTR } from '../../shared/doopAttrs'

export type LayerKind = 'box' | 'text' | 'image' | 'svg'

export interface LayerNode {
  selector: string
  tag: string
  label: string
  detail: string
  kind: LayerKind
  hidden: boolean
  locked: boolean
  component?: 'main' | 'instance'
  /** Nested inside a linked placement, including a nested instance root. */
  internal?: true
  componentId?: string
  /** Explicit layer names override labels inferred from content. */
  named?: boolean
  /** Instance overrides distinguish local names from names inherited from the main. */
  namedParts?: string[]
  children: LayerNode[]
}

const HIDDEN_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'BR', 'WBR'])
const IMAGE_TAGS = new Set(['IMG', 'PICTURE', 'VIDEO', 'CANVAS'])
/* Drops into void, raw-text or restricted containers can lose children when the browser reparses them. */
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

/** This is a UI hint. The move must still survive a round trip through the parser. */
export function holdsChildren(tag: string): boolean {
  return !NO_INSIDE_DROP.has(tag.toUpperCase())
}

export function findLayer(nodes: LayerNode[], selector: string): LayerNode | null {
  for (const n of nodes) {
    if (n.selector === selector) return n
    const hit = findLayer(n.children, selector)
    if (hit) return hit
  }
  return null
}

export function elementExportTarget(frame: { html: string }, selector: string): { selector: string; name: string } {
  const node = findLayer(buildLayerTree(frame.html), selector)
  return { selector, name: node ? layerName(node) : 'element' }
}

export function layerName(node: LayerNode): string {
  return node.detail ? `${node.tag}${node.detail}` : node.label
}

/** A local name on an instance takes precedence over its component name. */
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

/** Count only name overrides so unrelated changes cannot hide a rename of the main. */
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
    /* Ignore hidden SVG definitions used by imported artwork. */
    if (HIDDEN_TAGS.has(child.tagName) || child.hasAttribute(DOOP_ATTR.defs)) continue
    out.push(toNode(child, selector, internal))
  }
  return out
}

export function buildLayerTree(html: string): LayerNode[] {
  if (!html) return []
  const { body } = readDocument(html)
  return layerChildren(body, elementPath(body))
}

/** A standalone element is a frame holding one top-level layer with the
 *  canvas-element marker: the Layers rail shows it as that layer, at the
 *  root. Its selector, when the frame is one. */
export function standaloneSelector(frame: { html: string }): string | null {
  if (!isCanvasElementHtml(frame.html)) return null
  const [only, ...more] = buildLayerTree(frame.html)
  return only && !more.length ? only.selector : null
}

/* Share immutable trees across views. Apply the HTML budget only to trees no view holds. */
const TREE_HTML_BUDGET = 4 * 1024 * 1024
const trees = new Map<string, { html: string; tree: LayerNode[] }>()
const holds = new Map<string, Set<string>>()
let holding: Set<string> | null = null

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

/** Delay eviction until the whole walk finishes so later reads can reuse earlier trees. */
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

let lastRead: { html: string; doc: Document } | null = null

/** Shared across readers. Parse a fresh document for edits. */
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

/* a selector from a stale tree may no longer parse or resolve — both are "gone" */
export function find(doc: Document, selector: string): Element | null {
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

export function elementIdAt(html: string, selector: string): string | null {
  return find(readDocument(html), selector)?.getAttribute(DOOP_ATTR.id) ?? null
}

export function freshElementId(html: string): string {
  let id = newElementId()
  while (html.includes(`${DOOP_ATTR.id}="${id}"`)) id = newElementId()
  return id
}

/** Undo must also remove the ID assigned by the reverted edit. */
export function clearElementId(html: string, selector: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  el.removeAttribute(DOOP_ATTR.id)
  return serialize(doc)
}

export function stampElement(html: string, selector: string, id: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el || el.hasAttribute(DOOP_ATTR.id)) return null
  el.setAttribute(DOOP_ATTR.id, id)
  return serialize(doc)
}

export function sameBody(a: string, b: string): boolean {
  return a === b || readDocument(a).body.outerHTML === readDocument(b).body.outerHTML
}

export function sameDocument(a: string, b: string): boolean {
  return a === b || readDocument(a).documentElement.isEqualNode(readDocument(b).documentElement)
}

export function sameText(a: string, b: string): boolean {
  if (a === b) return true
  const [one, other] = [document.createElement('template'), document.createElement('template')]
  one.innerHTML = a
  other.innerHTML = b
  const [text, layer] = [one.content.firstElementChild, other.content.firstElementChild]
  if (text && layer) takeMarks(text, layer)
  return one.content.isEqualNode(other.content)
}

/** Require a unique ID and a replacement that parses as one element in context. */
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
  /* A list inside a paragraph closes it on reparse. */
  const read = readDocument(now).querySelector(elementIdSelector(id))
  return read && markupOf(read) === after ? { html: now, before, after } : 'malformed'
}

/** Stamp an ID so undo can find the renamed layer after its position changes. */
export function setElementName(html: string, selector: string, name: string | null, stamp?: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  if (name === null) el.removeAttribute(DOOP_ATTR.name)
  else el.setAttribute(DOOP_ATTR.name, name)
  if (stamp && !el.hasAttribute(DOOP_ATTR.id)) el.setAttribute(DOOP_ATTR.id, stamp)
  return serialize(doc)
}

/** Locks apply to descendants too. */
export function isElementLocked(html: string, selector: string, own = false): boolean {
  const el = find(readDocument(html), selector)
  if (!el) return false
  return own ? el.hasAttribute(DOOP_ATTR.locked) : !!el.closest(`[${DOOP_ATTR.locked}]`)
}

export function setElementLocked(html: string, selector: string, locked: boolean): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  if (locked) el.setAttribute(DOOP_ATTR.locked, 'true')
  else el.removeAttribute(DOOP_ATTR.locked)
  return serialize(doc)
}

/* Resolve every selector before mutation. Changing siblings can shift positional paths. */
function findAll(doc: Document, selectors: string[]): Element[] | null {
  const found: Element[] = []
  for (const selector of selectors) {
    const el = find(doc, selector)
    if (!el) return null
    if (!found.includes(el)) found.push(el)
  }
  return found
}

/* A selected ancestor already includes its selected descendants. */
function outermost(els: Element[]): Element[] {
  return els.filter((el) => !els.some((other) => other !== el && other.contains(el)))
}

function inDocumentOrder(els: Element[]): Element[] {
  return outermost(els).sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
}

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

/** Changed markup alone cannot establish removal. Without an ID, a shape count can only suggest a deletion. */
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

export function removeElements(html: string, selectors: string[]): string | null {
  const doc = parse(html)
  const els = findAll(doc, selectors)
  if (!els?.length) return null
  for (const el of outermost(els)) el.remove()
  return serialize(doc)
}

export function elementsHtml(html: string, selectors: string[]): string | null {
  const els = findAll(parse(html), selectors)
  if (!els?.length) return null
  return inDocumentOrder(els)
    .map((el) => el.outerHTML)
    .join('')
}

export function replaceElement(html: string, selector: string, outerHtml: string): string | null {
  const doc = parse(html)
  const el = find(doc, selector)
  if (!el) return null
  el.outerHTML = outerHtml
  return serialize(doc)
}

/*
 * Preserve the prior inline display so showing a layer restores its layout. Inline hiding also applies to
 * exports.
 */

export function isElementHidden(html: string, selector: string): boolean | null {
  const el = find(readDocument(html), selector)
  return el ? el.hasAttribute(DOOP_ATTR.hidden) : null
}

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

/** Rename IDs across the entire selection so a copied label still targets the copied input. */
export function duplicateElements(
  html: string,
  selectors: string[],
  /** Mark only the copies, for example to scope their CSS. */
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

/** Remap conflicting IDs and their local references together. */
export function uniqueIdsIn(doc: Document, el: Element): Record<string, string> {
  return renameIds(doc, [el], true)
}

export type DropPlace = 'before' | 'after' | 'inside'

export interface DropTarget {
  selector: string
  place: DropPlace
}

/** Match the drop slot's CSS order while preserving rotation and scale. */
export interface FlowPlacement {
  order: string
  orderChanged?: boolean
  transform?: string
  /** the element was in flow already: only its drag offset goes */
  fromFlow?: boolean
  flexItem?: boolean
  /** Position absolutely when dropping onto a manually arranged surface. */
  absolute?: { left: number; top: number }
}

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
    /* Remove inline placement first so the layer can rejoin normal flow. */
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
  selector: string
  /** ids the destination already used, by their new names */
  renamed?: Record<string, string>
}

export function insertElement(html: string, selector: string | null, outerHtml: string): MovedElement | null {
  const inserted = insertElements(html, selector, outerHtml)
  const [only, ...more] = inserted?.selectors ?? []
  return inserted && only && !more.length ? { html: inserted.html, selector: only } : null
}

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

/** Preserve IDs unless they collide in the destination. */
export function placeElement(html: string, target: DropTarget, outerHtml: string): MovedElement | null {
  const doc = parse(html)
  const at = find(doc, target.selector)
  if (!at || !doc.body.contains(at)) return null
  const parent = target.place === 'inside' ? at : at.parentElement
  if (!parent || parent === doc.documentElement || parent.closest(`[${DOOP_ATTR.locked}]`)) return null
  if (target.place === 'inside' && !holdsChildren(at.tagName)) return null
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
  /* Check the entire body. A block inside a paragraph can force later siblings outside it. */
  if (parse(next).body.outerHTML !== doc.body.outerHTML) return null
  return { html: next, selector, renamed }
}

function visibleSibling(el: Element, dir: -1 | 1): Element | null {
  let cur = dir === -1 ? el.previousElementSibling : el.nextElementSibling
  while (cur && HIDDEN_TAGS.has(cur.tagName)) cur = dir === -1 ? cur.previousElementSibling : cur.nextElementSibling
  return cur
}

function alreadyAt(el: Element, at: Element, where: DropPlace): boolean {
  if (where === 'before') return visibleSibling(el, 1) === at
  if (where === 'after') return visibleSibling(el, -1) === at
  const first = at.firstElementChild
  return el === (first && HIDDEN_TAGS.has(first.tagName) ? visibleSibling(first, 1) : first)
}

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

/* Reject moves the parser would discard or relocate on reload. */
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

/** Move in document order but return selectors in input order. */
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

export function shiftElement(html: string, selector: string, dir: -1 | 1): MovedElement | null {
  const doc = parse(html)
  const el = find(doc, selector)
  const sibling = el && visibleSibling(el, dir)
  if (!el || !sibling) return null
  return move(doc, el, sibling, dir === -1 ? 'before' : 'after')
}

/** Restack within each parent so layers never leave their container. */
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
  /* Process forward moves in reverse order so adjacent selected layers move together. */
  const ordered = [...set].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  const toFront = move === 'forward' || move === 'front'
  let changed = false
  if (move === 'front' || move === 'back') {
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

const ID_REF_ATTRS = new Set([
  'for',
  'form',
  'list',
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
])
const URL_REF = /url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g

/** Remap references between copies while leaving references to external targets alone. */
function renameIds(doc: Document, copies: Element[], clashesOnly = false): Record<string, string> {
  /* New copies must leave comments and links on the original. */
  for (const copy of copies) {
    for (const node of [copy, ...copy.querySelectorAll(`[${DOOP_ATTR.id}]`)]) {
      /* A duplicated source frame can share IDs with the destination. */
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

/* A generic wrapper would violate the container's permitted child structure. */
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
  name: string
  style?: string
  /** Apply layout changes to each child when wrapping. */
  childStyle?: StyleChanges | ((index: number) => StyleChanges)
  /** Flex order may differ from document order. */
  inGivenOrder?: boolean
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

/** Group siblings only. A static wrapper preserves the containing block for absolute children. */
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

/** Refuse to unwrap loose text because it would lose the styles of its container. */
export function ungroupElements(
  html: string,
  selectors: string[],
  /** Use paths from before unwrapping because removing a wrapper shifts them. */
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

const LINK_WRAPPED = new Set(['IMG', 'PICTURE', 'VIDEO', 'CANVAS', 'IFRAME', 'INPUT', 'HR', 'BR', 'EMBED', 'OBJECT'])

function linkOf(el: Element): Element | null {
  if (el.tagName === 'A') return el
  if (el.childNodes.length === 1 && el.firstElementChild?.tagName === 'A') return el.firstElementChild
  const parent = el.parentElement
  if (parent?.tagName === 'A' && parent.childNodes.length === 1) return parent
  return null
}

export function elementLink(html: string, selector: string): string | null {
  const el = find(parse(html), selector)
  return el ? (linkOf(el)?.getAttribute('href') ?? null) : null
}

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

/** Replace SVG links with a group because the HTML parser would move a span out of the SVG. */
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
      el.removeAttribute('href')
      el.removeAttribute('target')
    } else link.replaceWith(...link.childNodes)
    return true
  }
  if (link) {
    link.setAttribute('href', href)
    return true
  }
  /* Retarget the enclosing link to avoid nesting anchors. */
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
    /* Preserve child content and styling when removing links inside the new anchor. */
    for (const inner of [...el.querySelectorAll('a')]) swaps.set(inner, demoteLink(doc, inner))
    a.append(...el.childNodes)
    el.append(a)
  }
  return true
}

/** Null removes links from the selection. */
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

export function setElementLink(
  html: string,
  selector: string,
  href: string | null,
): { html: string; selector: string } | null {
  const linked = setElementsLink(html, [selector], href)
  return linked ? { html: linked.html, selector: linked.selectors[0]! } : null
}

/** Reject a replacement that the parser would restructure. */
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

/** A nested instance carries its parent's part key. Look up its own root key in the component. */
export function rootPartKey(def: WireComponentDef): string | undefined {
  const holder = document.createElement('template')
  holder.innerHTML = def.template
  return holder.content.firstElementChild?.getAttribute(DOOP_ATTR.part) ?? undefined
}
