import { sha256 } from '@noble/hashes/sha2.js'
import { indexOfAscii } from './asciiSearch.ts'
import { comparableMarkup, sameMarkup } from './attrAngles.ts'
import { opaqueRanges, tagEndAt } from './htmlTokens.ts'
import {
  defaultTreeAdapter,
  html as parse5Html,
  parse as parseDocument,
  parseFragment as parseDocumentFragment,
  serialize,
  serializeOuter,
  type DefaultTreeAdapterTypes as Tree,
} from 'parse5'
import { insertIntoHead, stripComponentHead, syncComponentHead, usedComponentIds } from './frameCompose.ts'
import {
  MAX_INSTANCE_DEPTH,
  MAX_NESTING_DEPTH,
  USE_TAG,
  conditionHolds,
  findComponent,
  isDeleted,
  isHollow,
  isPropName,
  inheritedNames,
  renderRevOf,
  stateAtRev,
  parseBindings,
  parseCondition,
  parseStyle,
  serializeStyle,
  stableJson,
  toPropName,
  type ComponentDef,
  type ComponentIssue,
  type ComponentProp,
  type ComponentSlot,
  type InstanceOverrides,
  type PartOverride,
} from './components.ts'
import { isElementId, newElementId, randomId, randomBytes } from './elementId.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { withoutSlotKeys } from './slotKeys.ts'
import { pushAll } from './pushAll.ts'

/* Every parse the engine makes goes through these two. The server puts its work budget in
   front of them (server/canvas/components/componentEngine.ts, server/canvas/workBudget.ts) and a canvas actor its own
   (actors/actor.ts, shared/parseBudget.ts); with no host they are parse5's own. */
let parse: typeof parseDocument = parseDocument
let parseFragment: typeof parseDocumentFragment = parseDocumentFragment

export interface EngineParsers {
  parse: typeof parseDocument
  parseFragment: typeof parseDocumentFragment
}

let host: EngineParsers | undefined

/**
 * Run the engine's parses through these: a host's own accounting of the work. One process
 * has one host. A second, different registration throws rather than quietly taking the
 * first one's accounting away: the engine is one module, so a server that came to load a
 * canvas actor's code (or the reverse) would otherwise run with the wrong budget and say
 * nothing. The same parsers again are accepted.
 */
export function setEngineParsers(parsers: EngineParsers) {
  if (host && (host.parse !== parsers.parse || host.parseFragment !== parsers.parseFragment))
    throw new Error(
      'The component engine already parses through another host’s parsers: two hosts (the server and a canvas actor) were loaded into one process',
    )
  host = parsers
  parse = parsers.parse
  parseFragment = parsers.parseFragment
}

/** A document parsed by the host's parser: for what works beside the engine on the same
 *  budget (shared/componentCss.ts). Read on each call, as the engine's own parses are. */
export const parseHtml: typeof parseDocument = ((html: string, options?: never) =>
  parse(html, options)) as typeof parseDocument

/** A fragment parsed by the host's parser, as `parseHtml` is. */
export const parseHtmlFragment: typeof parseDocumentFragment = ((...args: unknown[]) =>
  (parseFragment as (...forwarded: unknown[]) => unknown)(...args)) as typeof parseDocumentFragment

/** Both host parsers, for code that takes its parsers (shared/elementIds.ts). */
export const hostParsers = { parse: parseHtml, parseFragment: parseHtmlFragment }

/**
 * The component engine: pure string-and-tree work with no store behind it.
 * - render: a component's template plus an instance's state → full markup
 * - read: an instance's full markup → its state
 * - reconcile: markup somebody edited → the state that explains the edit, by
 *   diffing it against what the instance's own revision would have rendered,
 *   so a save from a client holding an older main is merged, not mistaken for
 *   overrides
 * - compact / expand: full markup ↔ `<doop-use>`
 */

type Element = Tree.Element
type ChildNode = Tree.ChildNode
type ParentNode = Tree.ParentNode

/** `rev` with `renderRev`: the revision its instances are marked with (`renderRevOf`). */
export type Revision = Pick<ComponentDef, 'id' | 'name' | 'template' | 'props' | 'rev' | 'renderRev'>

export interface EngineContext {
  /** a component by id or name */
  find(ref: string): ComponentDef | undefined
  /** a component as it was at a revision, when that revision is still kept */
  atRev(id: string, rev: number): Revision | undefined
  issues: ComponentIssue[]
  /** Reading stored HTML back (server/canvas/frames/frameRest.ts): what stands where a `<doop-use>`
   *  cannot be rendered, in place of leaving it out. With it set, a reference is never
   *  dropped: a deleted component still renders (the frame was stored before the
   *  delete), and one that cannot render at all, or holds a component that cannot,
   *  becomes what this returns for its source text. */
  lost?(use: string, ref: string, why: string): string
}

/** A context over a list of definitions as it stands when asked: an id is exact, deleted
 *  or not, since markup already on the canvas points at it; a name means the component
 *  in use, and a deleted one answers to its name only when nothing else has it, so that
 *  asking for it says "deleted" rather than "unknown". */
export function contextOfDefs(defs: () => readonly ComponentDef[]): EngineContext {
  return {
    find(ref) {
      return findComponent(defs(), ref)
    },
    atRev(id, rev) {
      const def = defs().find((candidate) => candidate.id === id)
      const state = def && stateAtRev(def, rev)
      if (!def || !state) return undefined
      return state === def ? def : { id, name: def.name, ...state }
    },
    issues: [],
  }
}

/** Thrown while rendering for a context with `lost`: a component nested in the template
 *  being rendered is missing or renders nothing, so the reference that led here is kept
 *  whole (as its placeholder, or as the markup it already was) rather than rendered short. */
export class UnrenderableUse extends Error {
  readonly ref: string
  readonly why: string

  constructor(ref: string, why: string) {
    super(`component “${ref}” cannot be rendered: ${why}`)
    this.ref = ref
    this.why = why

    this.name = 'UnrenderableUse'
  }
}

// The engine runs in a browser worker as well as on both storage owners.
// Use the same UTF-8 bytes everywhere, including a leading byte order mark.
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

function keepSource(use: string): string {
  const bytes = encoder.encode(use)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function restoreSource(source: string): string {
  // LOST_USE only accepts the URL-safe alphabet. As with the historical
  // decoder, ignore a trailing single sextet that cannot encode a byte.
  const whole = source.length % 4 === 1 ? source.slice(0, -1) : source
  const binary = atob(whole.replaceAll('-', '+').replaceAll('_', '/'))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return decoder.decode(bytes)
}

const LOST_USE_STYLE =
  'display:inline-block;box-sizing:border-box;padding:6px 10px;border:1px dashed #d92d20;border-radius:6px;background:#fff5f4;color:#b42318;font:12px/1.4 system-ui,sans-serif'

export function lostUsePlaceholder(use: string, name: string): string {
  const source = keepSource(use)
  const label = name.replace(/[&<>]/g, ' ')
  return `<div ${DOOP_ATTR.lostUse}="${source}" style="${LOST_USE_STYLE}">Missing component: ${label}</div>`
}

/* wherever the attribute stands among the others: an editor may add its own (an element id) */
const LOST_USE = new RegExp(`<div\\b[^>]*?\\s${DOOP_ATTR.lostUse}="([A-Za-z0-9_-]*)"[^>]*>[^<]*</div>`, 'g')

/** The component a `<doop-use>`'s source text names. */
function useRef(use: string): string {
  return /\bcomponent\s*=\s*["']([^"']*)["']/i.exec(use)?.[1] ?? ''
}

/** Placeholders turned back into the references they keep; `wanted` picks which (by the
 *  component each names), all of them without it. */
export function reviveLostUses(html: string, wanted?: (ref: string, use: string) => boolean): string {
  if (!html.includes(DOOP_ATTR.lostUse)) return html
  return html.replace(LOST_USE, (placeholder, source: string) => {
    const use = restoreSource(source)
    return !wanted || wanted(useRef(use), use) ? use : placeholder
  })
}

export interface InstanceState {
  instanceId: string
  componentId: string
  rev: number
  overrides: InstanceOverrides
}

export const isElement = (node: ChildNode | ParentNode): node is Element => 'tagName' in node

export const attrOf = (el: Element, name: string): string | undefined =>
  el.attrs.find((attr) => attr.name === name)?.value

export function setAttr(el: Element, name: string, value: string | null) {
  const at = el.attrs.findIndex((attr) => attr.name === name)
  if (value === null) {
    if (at !== -1) el.attrs.splice(at, 1)
  } else if (at === -1) el.attrs.push({ name, value })
  else el.attrs[at]!.value = value
}

const elementKids = (node: ParentNode): Element[] => node.childNodes.filter(isElement)

function setText(el: Element, value: string) {
  el.childNodes = [{ nodeName: '#text', value, parentNode: el } as Tree.TextNode]
}

export function directText(el: Element): string {
  return el.childNodes
    .map((child) => (child.nodeName === '#text' ? (child as Tree.TextNode).value : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
}

/* parse5 serializes an HTML template from its separate content fragment.
   Read and replace a slot in the same container, leaving nested templates inert. */
function childContainer(el: Element | Tree.Template) {
  return el.tagName === 'template' && 'content' in el ? el.content : el
}

function setChildrenFromHtml(el: Element, markup: string) {
  const parent = childContainer(el)
  parent.childNodes = fragmentIn(markup, el.tagName).childNodes
  for (const child of parent.childNodes) child.parentNode = parent
}

/* A template is parsed once and kept: rendering an instance clones the kept tree, and
   reading one (its part keys, its bindings) looks at it without changing it. A page of
   thousands of instances of a few components then costs a few parses, not thousands,
   which is what makes expanding stored `<doop-use>` references on every page load
   affordable (server/canvas/frames/frameRest.ts). Bounded by count and by the markup held. */
const MAX_KEPT_TEMPLATES = 1000
const MAX_KEPT_TEMPLATE_CHARS = 16_000_000
const keptTemplates = new Map<string, { root: Element | undefined; parts?: Map<string, PartInfo> }>()
let keptTemplateChars = 0

function keptTemplate(template: string) {
  const kept = keptTemplates.get(template)
  if (kept) {
    /* most recently used last */
    keptTemplates.delete(template)
    keptTemplates.set(template, kept)
    return kept
  }
  const entry: { root: Element | undefined; parts?: Map<string, PartInfo> } = {
    root: elementKids(rootFragment(template))[0],
  }
  if (template.length > MAX_KEPT_TEMPLATE_CHARS) return entry
  keptTemplates.set(template, entry)
  keptTemplateChars += template.length
  for (const oldest of keptTemplates.keys()) {
    if (keptTemplates.size <= MAX_KEPT_TEMPLATES && keptTemplateChars <= MAX_KEPT_TEMPLATE_CHARS) break
    keptTemplates.delete(oldest)
    keptTemplateChars -= oldest.length
  }
  return entry
}

/** For a test that counts parses. */
export function forgetKeptTemplates() {
  keptTemplates.clear()
  keptTemplateChars = 0
}

function cloneNode<N extends ChildNode>(node: N, parent: ParentNode): N {
  if (!isElement(node)) return { ...node, parentNode: parent }
  const copy = { ...node, attrs: node.attrs.map((attr) => ({ ...attr })), parentNode: parent } as Element
  copy.childNodes = node.childNodes.map((child) => cloneNode(child, copy))
  const content = (node as Tree.Template).content as Tree.DocumentFragment | undefined
  if (content) {
    const fragment = { ...content } as Tree.DocumentFragment
    fragment.childNodes = content.childNodes.map((child) => cloneNode(child, fragment))
    ;(copy as Tree.Template).content = fragment
  }
  return copy as N
}

/** A template's root element, the caller's own to change. */
export function parseTemplateRoot(template: string): Element | undefined {
  const root = keptTemplate(template).root
  if (!root) return undefined
  const holder = { nodeName: '#document-fragment', childNodes: [] } as unknown as Tree.DocumentFragment
  const copy = cloneNode(root, holder)
  holder.childNodes.push(copy)
  return copy
}

/** The kept root itself: to be read, never changed. */
function templateRootShared(template: string): Element | undefined {
  return keptTemplate(template).root
}

/* where a table part can stand: the HTML parser drops a <td> anywhere but in a row */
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

/** Markup parsed as the content of a `parentTag`: a row's cells stay cells. */
export function fragmentIn(markup: string, parentTag: string | undefined): Tree.DocumentFragment {
  const parent = parentTag?.toLowerCase()
  return parent && TABLE_CONTEXTS.has(parent) ? parseInContext(contextElement(parent), markup) : parseFragment(markup)
}

/* parse5's other form of parseFragment: the markup read as the content of `context` */
/* read on each call, never kept: a host may set its own parser after this module loads */
const parseInContext = (context: Element, markup: string): Tree.DocumentFragment =>
  (parseFragment as unknown as (context: Element, markup: string) => Tree.DocumentFragment)(context, markup)

const TABLE_CONTEXTS = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr', 'colgroup'])

/** The first element's tag, past any leading whitespace and comments. */
function leadingTag(markup: string): string | undefined {
  return /^(?:\s|<!--[\s\S]*?-->)*<([a-z][\w-]*)/i.exec(markup)?.[1]?.toLowerCase()
}

/** Can this markup's root stand where `parentTag` holds it? A table part only in its own table
 *  context; anything else nowhere a table part must be (the parser moves it out of a row). */
export function fitsIn(markup: string, parentTag: string): boolean {
  const tag = leadingTag(markup)
  const parent = parentTag.toLowerCase()
  if (tag && TABLE_PARENT[tag]) return ALLOWED_PARENTS[tag]?.has(parent) ?? false
  return !TABLE_CONTEXTS.has(parent)
}

/* every parent a table part may stand in: a row in any section of a table, or straight in one */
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

/** Is `tag` an element whose children the parser keeps to table parts? */
export function isTableContext(tag: string): boolean {
  return TABLE_CONTEXTS.has(tag.toLowerCase())
}

/** Is this markup's root a table part (a cell, a row, a section of a table)? */
export function isTablePart(markup: string): boolean {
  const tag = leadingTag(markup)
  return !!tag && !!TABLE_PARENT[tag]
}

/** One element's markup parsed where it can stand: a table part inside what holds it. */
export function rootFragment(markup: string): Tree.DocumentFragment {
  const tag = leadingTag(markup)
  return fragmentIn(markup, tag ? TABLE_PARENT[tag] : undefined)
}

/** What a table part needs around it to be a page's markup at all, for a main of its own. */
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

const JSON_OBJECT = (value: string | undefined): Record<string, unknown> => {
  if (!value) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function asStringRecord(value: Record<string, unknown>): Record<string, string> {
  const record: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) if (typeof entry === 'string') record[key] = entry
  return record
}

/** Part overrides from untrusted JSON: a part that is not an object (`null`, written to mean
 *  "remove it") is no override at all, rather than something to trip over later. */
function asPartRecord(value: Record<string, unknown>): Record<string, PartOverride> {
  const record: Record<string, PartOverride> = {}
  for (const [key, entry] of Object.entries(value))
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) record[key] = entry as PartOverride
  return record
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

interface RenderOptions {
  ctx: EngineContext
  /** template ids on the way down: a component inside itself renders nothing below that point.
   *  Slot and override content start a stack of their own: that is instance data, not template. */
  stack: string[]
  /** instances on the way down, whatever put them there: the one bound slot content has */
  depth?: number
  /** diff base: nested instances stay stubs and slots stay empty, each read from the DOM on its own */
  shallow?: boolean
  /** the instance being rendered: what a nested instance's id is derived from */
  ownerId?: string
  /** the nested instances of `ownerId` with no part key met so far, in template order: where
   *  a keyless one sits, for its id (a main saved before nested uses were keyed) */
  keyless?: { count: number }
}

/** A nested instance has no place of its own to keep an id: the template owns its markup, and the
 *  short form leaves it out. So the id follows from where it sits, and every render agrees on it:
 *  its part key in its owner, or, for one with no key, its place among its owner's keyless ones.
 *  Never drawn: a render must not move a command's id stream (shared/elementId.ts). */
export function nestedInstanceId(ownerId: string, place: string): string {
  const digest = sha256(encoder.encode(`${ownerId}:${place}`))
  return Array.from(digest.subarray(0, 6), (byte) => ELEMENT_ID_CHARS[byte % ELEMENT_ID_CHARS.length]).join('')
}

const ELEMENT_ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

function propValue(def: Revision, overrides: InstanceOverrides, name: string): string | undefined {
  return overrides.props?.[name] ?? def.props.find((prop) => prop.name === name)?.default
}

function applyBindings(el: Element, def: Revision, overrides: InstanceOverrides) {
  const raw = attrOf(el, DOOP_ATTR.prop)
  if (raw === undefined) return
  setAttr(el, DOOP_ATTR.prop, null)
  for (const { target, prop } of parseBindings(raw, el.tagName)) {
    const value = overrides.props?.[prop]
    if (value === undefined) continue
    if (target === null) setText(el, value)
    else if (target.startsWith('style.') || target.startsWith('--')) {
      const styles = parseStyle(attrOf(el, 'style'))
      styles.set(target.startsWith('--') ? target : target.slice('style.'.length), value)
      setAttr(el, 'style', serializeStyle(styles))
    } else setAttr(el, target, value)
  }
  void def
}

const TAG_NAME = /^[a-z][a-z0-9-]*$/

function applyPartOverride(el: Element, part: PartOverride) {
  if (part.tag && TAG_NAME.test(part.tag)) {
    el.tagName = part.tag
    el.nodeName = part.tag
  }
  for (const [name, value] of Object.entries(part.attrs ?? {})) setAttr(el, name, value)
  if (part.style && Object.keys(part.style).length) {
    const styles = parseStyle(attrOf(el, 'style'))
    for (const [name, value] of Object.entries(part.style)) {
      if (value === null) styles.delete(name)
      else styles.set(name, value)
    }
    setAttr(el, 'style', styles.size ? serializeStyle(styles) : null)
  }
  if (part.text !== undefined) setText(el, part.text)
}

function renderNode(el: Element, def: Revision, overrides: InstanceOverrides, options: RenderOptions) {
  const kept: ChildNode[] = []
  for (const child of el.childNodes) {
    if (!isElement(child)) {
      kept.push(child)
      continue
    }
    const key = attrOf(child, DOOP_ATTR.part)
    const part = key ? overrides.parts?.[key] : undefined
    const condition = attrOf(child, DOOP_ATTR.if)
    if (condition !== undefined) {
      const parsed = parseCondition(condition)
      if (parsed && !conditionHolds(parsed, propValue(def, overrides, parsed.prop))) continue
      setAttr(child, DOOP_ATTR.if, null)
    }
    if (part?.hidden) continue
    if (child.tagName === USE_TAG) {
      if (options.shallow) {
        kept.push(child)
        continue
      }
      const rendered = renderUseElement(child, part, options, key)
      if (rendered) {
        rendered.parentNode = el
        kept.push(rendered)
      }
      continue
    }
    renderPart(child, def, overrides, part, options)
    kept.push(child)
  }
  el.childNodes = kept
}

function renderPart(
  el: Element,
  def: Revision,
  overrides: InstanceOverrides,
  part: PartOverride | undefined,
  options: RenderOptions,
) {
  applyBindings(el, def, overrides)
  setAttr(el, DOOP_ATTR.slotSuggest, null)
  if (part) applyPartOverride(el, part)
  const isSlot = attrOf(el, DOOP_ATTR.slot) !== undefined
  const content = (html: string) => expandOverride(html, options.ctx, options.depth)
  if (part?.html !== undefined) {
    setChildrenFromHtml(el, options.shallow ? part.html : content(part.html))
    return
  }
  if (isSlot) {
    if (options.shallow) childContainer(el).childNodes = []
    else if (part?.slot !== undefined) setChildrenFromHtml(el, content(part.slot))
    else renderNode(el, def, overrides, options)
    return
  }
  if (part?.text !== undefined) return
  renderNode(el, def, overrides, options)
}

function renderUseElement(
  use: Element,
  part: PartOverride | undefined,
  options: RenderOptions,
  outerKey: string | undefined,
): Element | undefined {
  /* a swapped instance renders its own component, from its own state: the template's
     attributes are the template component's */
  const swapped = part?.swap ? options.ctx.find(part.swap) : undefined
  const ref = attrOf(use, 'component') ?? ''
  const nested = swapped ?? options.ctx.find(ref)
  if (!nested) {
    options.ctx.issues.push({ code: 'unknown_component', message: `no component “${ref}” on this canvas` })
    if (options.ctx.lost) throw new UnrenderableUse(ref, 'a component its template is built from is missing')
    return undefined
  }
  // A local edit of a configured child owns only its explicit fields. Legacy
  // assignments and swaps still replace the whole use, including absent props.
  let state = part?.use ?? (swapped ? {} : overridesFromUseAttrs(use, nested, options.ctx))
  let inherited: string[] | undefined
  if (part?.inheritProps === true && part.use && !swapped) {
    const defaults = overridesFromUseAttrs(use, nested, options.ctx)
    const local = part.use.props ?? {}
    inherited = Object.keys(defaults.props ?? {}).filter((key) => !Object.hasOwn(local, key))
    state = { ...part.use, props: { ...defaults.props, ...local } }
    // A pin on a label or style must not replace the icon supplied by the
    // parent. Keep explicit local content authoritative.
    if (defaults.parts) {
      const parts = { ...state.parts }
      for (const [key, { slot }] of Object.entries(defaults.parts)) {
        if (slot !== undefined) parts[key] = { slot, ...parts[key] }
      }
      state.parts = parts
    }
  }
  const id = attrOf(use, DOOP_ATTR.id) ?? nestedIdOf(options, outerKey)
  const rendered = renderInstance(nested, nested, state, id, options)
  if (!rendered && options.ctx.lost)
    throw new UnrenderableUse(nested.name, 'a component its template is built from renders nothing')
  if (rendered && outerKey) setAttr(rendered, DOOP_ATTR.part, outerKey)
  if (rendered && inherited) {
    // Preserve equal-valued pins. Even an empty list distinguishes a local
    // assignment from an older replacement when the parent changes later.
    setAttr(rendered, DOOP_ATTR.inherited, stableJson(inherited.sort()))
  }
  return rendered
}

/** A nested instance's id, from its owner's (`nestedInstanceId`); '' outside any owner, where
 *  `renderInstance` mints one, as for an instance of the frame's own. */
function nestedIdOf(options: RenderOptions, outerKey: string | undefined): string {
  if (!options.ownerId) return ''
  if (outerKey) return nestedInstanceId(options.ownerId, outerKey)
  const keyless = options.keyless ?? { count: 0 }
  return nestedInstanceId(options.ownerId, `#${keyless.count++}`)
}

function markRoot(root: Element, def: Revision, instanceId: string, overrides: InstanceOverrides) {
  setAttr(root, DOOP_ATTR.instance, def.id)
  /* where its markup last changed: a revision of the component's rules alone leaves it */
  setAttr(root, DOOP_ATTR.rev, String(renderRevOf(def)))
  setAttr(root, DOOP_ATTR.id, instanceId)
  for (const prop of def.props) {
    if (prop.type !== 'enum') continue
    const value = propValue(def, overrides, prop.name)
    if (value !== undefined) setAttr(root, `data-${prop.name}`, value)
  }
  const props = overrides.props ?? {}
  setAttr(root, DOOP_ATTR.props, Object.keys(props).length ? stableJson(props) : null)
  const persisted = persistedParts(overrides.parts)
  setAttr(root, DOOP_ATTR.overrides, Object.keys(persisted).length ? stableJson(persisted) : null)
}

/** Slot content and nested state live in the DOM below the instance; repeating them in the marker would double it. */
function persistedParts(parts: InstanceOverrides['parts']): Record<string, PartOverride> {
  const kept: Record<string, PartOverride> = {}
  for (const [key, part] of Object.entries(parts ?? {})) {
    /* A hidden nested part has no DOM to read back until it is shown again. */
    if (!part) continue
    const { slot: _slot, ...saved } = part
    if (saved.hidden && saved.use) {
      kept[key] = saved
      continue
    }
    const { use: _use, inheritProps: _inheritProps, ...rest } = saved
    if (Object.keys(rest).length) kept[key] = rest
  }
  return kept
}

/** `def` is the component whose props and id mark the root; `revision` supplies the markup. */
export function renderInstance(
  def: Pick<ComponentDef, 'id'> & Partial<ComponentDef>,
  revision: Revision,
  overrides: InstanceOverrides,
  instanceId: string,
  options: RenderOptions,
): Element | undefined {
  if (options.stack.includes(revision.id) || options.stack.length >= MAX_NESTING_DEPTH) {
    options.ctx.issues.push({
      code: 'nesting_cycle',
      message: `component “${revision.name}” cannot contain itself; that nested copy was skipped`,
    })
    return undefined
  }
  const depth = options.depth ?? 0
  if (depth >= MAX_INSTANCE_DEPTH) {
    options.ctx.issues.push({
      code: 'too_deep',
      message: `instances are nested more than ${MAX_INSTANCE_DEPTH} deep; the copy of “${revision.name}” below that was skipped`,
    })
    return undefined
  }
  const root = parseTemplateRoot(revision.template)
  if (!root) {
    options.ctx.issues.push({
      code: 'empty_template',
      message: `component “${revision.name}” has no markup in its main, so its instance rendered nothing. Give it markup with update_component html.`,
    })
    return undefined
  }
  const id = instanceId || newElementId()
  const inner: RenderOptions = {
    ...options,
    stack: [...options.stack, revision.id],
    depth: depth + 1,
    ownerId: id,
    keyless: { count: 0 },
  }
  const state = foldNestedParts(overrides, revision, options.ctx)
  const key = attrOf(root, DOOP_ATTR.part)
  renderPart(root, revision, state, key ? state.parts?.[key] : undefined, inner)
  markRoot(root, revision, id, state)
  return root
}

/* ------------------------------------------------------------------ */
/* Overrides on a part that is a nested instance                       */
/* ------------------------------------------------------------------ */

const hasRootKinds = (part: PartOverride) => !!part.attrs || !!part.style || part.tag !== undefined

/** The component a template's `<doop-use>` part renders (its swap, if the instance has one), and
 *  the key of that component's root: where an override of the part as an element lands. */
function nestedTarget(
  use: Element,
  part: PartOverride,
  ctx: EngineContext,
): { def: Revision; rootKey: string | undefined } | undefined {
  const def = part.swap ? ctx.find(part.swap) : ctx.find(attrOf(use, 'component') ?? '')
  if (!def) return undefined
  const root = templateRootShared(def.template)
  return { def, rootKey: root ? attrOf(root, DOOP_ATTR.part) : undefined }
}

/** Normalize a new structural assignment with the same rules as opening
 * and resting the instance. A literal prop equal to its default stays pinned. */
export function normalizedAssignments(overrides: InstanceOverrides, def: Revision, ctx: EngineContext) {
  const folded = foldNestedParts(overrides, def, ctx)
  return pruneOverrides(folded, partsOfShared(def.template), def, overrides.props)
}

/**
 * A part that is a nested instance is rendered as that instance's root element, so an `attrs`,
 * `style` or `tag` override on it is an override of that root, the same as the attribute written on
 * the template's `<doop-use>`: it is moved into the nested instance's own state (`use`), merged over
 * what that state already sets on its root, attribute by attribute. From there it reaches the
 * rendered markup and the nested marker, every later read keeps it, and it follows the nested
 * component through a change to its main, as any override of that root does. A root with no key
 * (a main saved before roots were keyed) has nowhere to hold it; `update_instances` refuses one
 * (`nestedPartRefusal`).
 */
function foldNestedParts(overrides: InstanceOverrides, revision: Revision, ctx: EngineContext): InstanceOverrides {
  const entries = Object.entries(overrides.parts ?? {}).filter(([, part]) => part && hasRootKinds(part))
  if (!entries.length) return overrides
  const templateParts = partsOfShared(revision.template)
  let parts: Record<string, PartOverride> | undefined
  for (const [key, part] of entries) {
    const info = templateParts.get(key)
    if (!info?.isUse) continue
    const target = nestedTarget(info.el, part, ctx)
    if (!target?.rootKey) continue
    const { attrs, style, tag, ...rest } = part
    const base = part.use ?? (part.swap ? {} : overridesFromUseAttrs(info.el, target.def, ctx))
    const root = base.parts?.[target.rootKey] ?? {}
    const merged: PartOverride = {
      ...root,
      ...(attrs ? { attrs: { ...root.attrs, ...attrs } } : {}),
      ...(style ? { style: { ...root.style, ...style } } : {}),
      ...(tag !== undefined ? { tag } : {}),
    }
    parts ??= { ...overrides.parts }
    parts[key] = { ...rest, use: { ...base, parts: { ...base.parts, [target.rootKey]: merged } } }
  }
  return parts ? { ...overrides, parts } : overrides
}

/** Why these part overrides cannot be applied to `def`'s template, or undefined when they can. A
 *  part that is a nested instance takes `attrs`, `style` and `tag` (on its root), `hidden`, `swap`
 *  and `use`; its content is the nested component's, so `text`, `html` and `slot` have nowhere to
 *  go. Checked down through `use`, part by part, at every depth. */
export function nestedPartRefusal(
  def: Revision,
  parts: Record<string, PartOverride> | undefined,
  ctx: EngineContext,
  stack: string[] = [],
): string | undefined {
  if (!parts || stack.includes(def.id) || stack.length >= MAX_NESTING_DEPTH) return undefined
  const templateParts = partsOfShared(def.template)
  for (const [key, part] of Object.entries(parts)) {
    const info = templateParts.get(key)
    if (!info?.isUse || !part || typeof part !== 'object') continue
    const target = nestedTarget(info.el, part, ctx)
    if (!target) continue
    const name = target.def.name
    const content = (['text', 'html', 'slot'] as const).filter((kind) => part[kind] !== undefined)
    if (content.length)
      return `part “${key}” of ${def.name} is a nested “${name}” instance, whose content is ${name}’s own, so ${content.join(', ')} cannot be set on it. Override an element inside it through "use": { "parts": { "<part key from get_component ${name}>": { … } } } or set its props through "use": { "props": { … } }; attrs, style and tag on “${key}” itself land on ${name}’s root element.`
    if (hasRootKinds(part) && !target.rootKey)
      return `part “${key}” of ${def.name} is a nested “${name}” instance whose root element has no part key, so attrs, style and tag cannot be set on it. Save ${name} again with update_component, which keys it, then retry.`
    const inner = nestedPartRefusal(target.def, part.use?.parts, ctx, [...stack, def.id])
    if (inner) return inner
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Reading state back from markup                                      */
/* ------------------------------------------------------------------ */

function readMarker(el: Element): InstanceState | undefined {
  const componentId = attrOf(el, DOOP_ATTR.instance)
  if (!componentId) return undefined
  const props = asStringRecord(JSON_OBJECT(attrOf(el, DOOP_ATTR.props)))
  const parts = asPartRecord(JSON_OBJECT(attrOf(el, DOOP_ATTR.overrides)))
  const id = attrOf(el, DOOP_ATTR.id)
  return {
    instanceId: isElementId(id) ? id : newElementId(),
    componentId,
    rev: Number(attrOf(el, DOOP_ATTR.rev)) || 0,
    overrides: clean({ props, parts }),
  }
}

function clean(overrides: InstanceOverrides): InstanceOverrides {
  const out: InstanceOverrides = {}
  if (overrides.props && Object.keys(overrides.props).length) out.props = overrides.props
  if (overrides.parts && Object.keys(overrides.parts).length) out.parts = overrides.parts
  return out
}

/** The compact markup of a node list: instances collapse to `<doop-use>`, the rest serializes as it stands. */
function compactChildren(el: ParentNode, ctx: EngineContext): string {
  const clone = fragmentIn(serialize(el), isElement(el) ? el.tagName : undefined)
  compactInTree(clone, ctx)
  return serialize(clone)
}

function compactInTree(node: ParentNode, ctx: EngineContext, onUse?: (child: Element, use: Element) => void) {
  node.childNodes = node.childNodes.map((child) => {
    if (!isElement(child)) return child
    if (attrOf(child, DOOP_ATTR.instance)) {
      const use = useElementFor(child, ctx, node, false)
      if (isElement(use)) onUse?.(child, use)
      return use
    }
    compactInTree(child, ctx, onUse)
    return child
  })
}

/* stored markup (a template, a slot, an html override) names components by id, so a rename cannot break it */
function useElementFor(
  el: Element,
  ctx: EngineContext,
  parent: ParentNode,
  inTemplate: boolean,
  reconcile = false,
): ChildNode {
  const html = useTagFor(el, ctx, inTemplate, true, reconcile)
  const use = elementKids(parseFragment(html))[0]
  if (!use) return el
  use.parentNode = parent
  return use
}

/** A template's element keys, with the bindings each one carries. */
export interface PartInfo {
  el: Element
  textProp?: string
  attrProps: Map<string, string>
  styleProps: Map<string, string>
  isSlot: boolean
  isUse: boolean
}

export function partsOf(template: string): Map<string, PartInfo> {
  return partsBelow(parseTemplateRoot(template))
}

/** The same, over the kept tree: for reading only (its elements are shared). */
export function partsOfShared(template: string): Map<string, PartInfo> {
  const kept = keptTemplate(template)
  return (kept.parts ??= partsBelow(kept.root))
}

/** A template's slots in order, each by its part key and its name. */
export function slotsOf(template: string): [key: string, name: string][] {
  return [...partsOfShared(template)].flatMap(([key, { el, isSlot }]) =>
    isSlot ? [[key, attrOf(el, DOOP_ATTR.slot) ?? '']] : [],
  )
}

function partsBelow(root: Element | undefined): Map<string, PartInfo> {
  const parts = new Map<string, PartInfo>()
  if (!root) return parts
  const stack: Element[] = [root]
  for (let el = stack.pop(); el; el = stack.pop()) {
    const key = attrOf(el, DOOP_ATTR.part)
    if (key) {
      const info: PartInfo = {
        el,
        attrProps: new Map(),
        styleProps: new Map(),
        isSlot: attrOf(el, DOOP_ATTR.slot) !== undefined,
        isUse: el.tagName === USE_TAG,
      }
      for (const { target, prop } of parseBindings(attrOf(el, DOOP_ATTR.prop) ?? '', el.tagName)) {
        if (target === null) info.textProp = prop
        else if (target.startsWith('style.')) info.styleProps.set(target.slice('style.'.length), prop)
        else if (target.startsWith('--')) info.styleProps.set(target, prop)
        else info.attrProps.set(target, prop)
      }
      parts.set(key, info)
    }
    pushAll(stack, elementKids(el))
  }
  return parts
}

/** A copy of what an element holds, in a fragment of its own. */
function cloneContent(el: Element): Tree.DocumentFragment {
  const fragment = defaultTreeAdapter.createDocumentFragment()
  fragment.childNodes = childContainer(el).childNodes.map((child) => cloneNode(child, fragment))
  return fragment
}

/** Read an instance's whole state from its markup: the marker's props and overrides,
 *  plus slot content and nested instances found in place. Nothing is diffed here, except that a
 *  nested instance matching the template's own `<doop-use>` is no override. */
export function readInstance(el: Element, def: Revision | undefined, ctx: EngineContext): InstanceState | undefined {
  const state = readMarker(el)
  if (!state) return undefined
  if (!def) return state
  const parts = partsOfShared(def.template)
  const merged: Record<string, PartOverride> = { ...state.overrides.parts }
  /* by the template's key: a nested root wears the outer component's on it */
  const rootKey = attrOf(templateRootShared(def.template) ?? el, DOOP_ATTR.part)
  const readSlot = (key: string, slot: Element, fallback: Element) => {
    /* copied, never written out and parsed again: a slot holds the slots nested in it, so a parse
       here is one more parse of the same markup for every level of nesting */
    const clone = cloneContent(slot)
    const inherited = new Map<Element, string>()
    compactInTree(clone, ctx, (child, use) => {
      const part = attrOf(child, DOOP_ATTR.part)
      if (part && attrOf(child, DOOP_ATTR.id) === nestedInstanceId(state.instanceId, part)) inherited.set(use, part)
    })
    const inner = serialize(clone)
    // Compare generated children in template form. Explicit fills keep
    // their own IDs even when they have the same props as the default.
    if (inherited.size) {
      for (const [use, part] of inherited) {
        const id = use.attrs.find((a) => a.name === 'id')
        if (id) Object.assign(id, { name: DOOP_ATTR.part, value: part })
      }
      if (serialize(clone) === serialize(fallback)) return
    }
    merged[key] = { ...merged[key], slot: inner }
  }
  const root = rootKey ? parts.get(rootKey) : undefined
  if (rootKey && root?.isSlot) {
    readSlot(rootKey, el, root.el)
    return { ...state, overrides: clean({ ...state.overrides, parts: merged }) }
  }
  const stack = elementKids(el)
  for (let child = stack.pop(); child; child = stack.pop()) {
    const key = attrOf(child, DOOP_ATTR.part)
    const info = key ? parts.get(key) : undefined
    if (key && info?.isUse && attrOf(child, DOOP_ATTR.instance)) {
      const nestedDef = ctx.atRev(attrOf(child, DOOP_ATTR.instance)!, Number(attrOf(child, DOOP_ATTR.rev)) || 0)
      const nested = readInstance(child, nestedDef, ctx)
      if (nested) {
        /* the template's own <doop-use> is the main's value, not this instance's override:
           recorded, it would pin every instance and the main's next change would stop here */
        const { use: _template, swap: _swap, inheritProps: _inheritProps, ...rest } = merged[key] ?? {}
        const swap = swappedFrom(info.el, nested, ctx)
        const assignment = nestedAssignment(child, info.el, nested, swap, { ...ctx, issues: [] })
        if (assignment) merged[key] = { ...rest, ...(swap ? { swap } : {}), ...assignment }
        else if (Object.keys(rest).length) merged[key] = rest
        else delete merged[key]
      }
      continue
    }
    if (attrOf(child, DOOP_ATTR.instance)) continue
    if (key && info?.isSlot) {
      readSlot(key, child, info.el)
      continue
    }
    pushAll(stack, elementKids(child))
  }
  return { ...state, overrides: clean({ ...state.overrides, parts: merged }) }
}

/* ------------------------------------------------------------------ */
/* Reconcile: what did this edit change?                               */
/* ------------------------------------------------------------------ */

const INTERNAL_ATTRS = new Set<string>([
  DOOP_ATTR.instance,
  DOOP_ATTR.rev,
  DOOP_ATTR.props,
  DOOP_ATTR.inherited,
  DOOP_ATTR.overrides,
  DOOP_ATTR.part,
])

const isTracked = (name: string) => !INTERNAL_ATTRS.has(name) && !name.startsWith('data-v-')

function diffStyle(
  base: Element,
  incoming: Element,
  info: PartInfo | undefined,
  state: InstanceOverrides,
  into: PartOverride,
) {
  const before = parseStyle(attrOf(base, 'style'))
  const after = parseStyle(attrOf(incoming, 'style'))
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const value = after.get(name)
    if (before.get(name) === value) continue
    const prop = info?.styleProps.get(name)
    if (prop && value !== undefined) (state.props ??= {})[prop] = value
    else (into.style ??= {})[name] = value ?? null
  }
}

function diffAttrs(
  base: Element,
  incoming: Element,
  info: PartInfo | undefined,
  def: Revision,
  isRoot: boolean,
  state: InstanceOverrides,
  into: PartOverride,
) {
  const names = new Set([...base.attrs, ...incoming.attrs].map((attr) => attr.name))
  for (const name of names) {
    if (!isTracked(name) || name === 'style') continue
    if (isRoot && name === DOOP_ATTR.id) continue
    const before = attrOf(base, name)
    const after = attrOf(incoming, name)
    if (before === after) continue
    const enumProp =
      isRoot && name.startsWith('data-')
        ? def.props.find((prop) => prop.type === 'enum' && `data-${prop.name}` === name)
        : undefined
    if (enumProp && after !== undefined) (state.props ??= {})[enumProp.name] = after
    else if (info?.attrProps.has(name) && after !== undefined) (state.props ??= {})[info.attrProps.get(name)!] = after
    else (into.attrs ??= {})[name] = after ?? null
  }
}

function canonicalInner(el: Element): string {
  const clone = fragmentIn(serialize(el), el.tagName)
  const strip = (node: ParentNode) => {
    for (const child of node.childNodes) {
      if (!isElement(child)) continue
      setAttr(child, DOOP_ATTR.part, null)
      strip(child)
    }
  }
  strip(clone)
  return serialize(clone).replace(/\s+/g, ' ').trim()
}

function diffPart(
  base: Element,
  incoming: Element,
  key: string,
  parts: Map<string, PartInfo>,
  def: Revision,
  isRoot: boolean,
  state: InstanceOverrides,
  ctx: EngineContext,
) {
  const info = parts.get(key)
  const into: PartOverride = {}
  /* the same part as another element: a <button> made an <a> stays an <a> */
  if (base.tagName !== incoming.tagName && TAG_NAME.test(incoming.tagName)) into.tag = incoming.tagName
  diffAttrs(base, incoming, info, def, isRoot, state, into)
  diffStyle(base, incoming, info, state, into)

  const existing = state.parts?.[key]
  if (info?.isSlot && existing?.html === undefined) {
    /* the slot's own attributes were diffed above; its content is the instance's */
    const inner = existing?.slot
    const same =
      inner === undefined || inner.replace(/\s+/g, ' ') === compactChildren(info.el, ctx).replace(/\s+/g, ' ')
    mergeInto(state, key, into, { slot: same ? undefined : inner })
    return
  }
  if (existing?.html !== undefined) {
    if (canonicalInner(base) !== canonicalInner(incoming)) {
      const inner = compactChildren(incoming, ctx)
      /* the children it already keeps, as an older serializer wrote them (shared/attrAngles.ts):
         the override stands as it is, and the instance is not written again for it */
      if (!sameMarkup(inner, existing.html)) into.html = inner
    }
    mergeInto(state, key, into)
    return
  }

  const baseKids = elementKids(base)
  const incomingKids = elementKids(incoming)
  if (baseKids.length === 0 && incomingKids.length === 0) {
    const before = directText(base)
    const after = directText(incoming)
    if (before !== after) {
      if (info?.textProp) (state.props ??= {})[info.textProp] = after
      else into.text = after
    }
    mergeInto(state, key, into)
    return
  }

  const baseKeys = baseKids.map((kid) => attrOf(kid, DOOP_ATTR.part))
  const incomingKeys = incomingKids.map((kid) => attrOf(kid, DOOP_ATTR.part))
  const baseSet = new Set(baseKeys)
  const keysKnown = incomingKeys.every((kidKey) => kidKey && baseSet.has(kidKey))
  let order = 0
  const inOrder = incomingKeys.every((kidKey) => {
    const at = baseKeys.indexOf(kidKey, order)
    if (at === -1) return false
    order = at + 1
    return true
  })
  if (!keysKnown || !inOrder || directText(base) !== directText(incoming)) {
    /* moved, added or rewritten children: keep exactly what they made,
       for this element alone. The instance stays linked everywhere else. */
    into.html = compactChildren(incoming, ctx)
    mergeInto(state, key, into)
    return
  }
  mergeInto(state, key, into)
  for (const baseKid of baseKids) {
    const kidKey = attrOf(baseKid, DOOP_ATTR.part)
    if (!kidKey) continue
    const match = incomingKids.find((kid) => attrOf(kid, DOOP_ATTR.part) === kidKey)
    if (!match) {
      mergeInto(state, kidKey, { hidden: true })
      continue
    }
    if (baseKid.tagName === USE_TAG) {
      diffNested(match, kidKey, parts, state, ctx)
      continue
    }
    diffPart(baseKid, match, kidKey, parts, def, false, state, ctx)
  }
}

function diffNested(
  incoming: Element,
  key: string,
  parts: Map<string, PartInfo>,
  state: InstanceOverrides,
  ctx: EngineContext,
) {
  const use = parts.get(key)?.el
  if (!use) return
  const reconciled = reconcileInstance(
    incoming,
    ctx,
    attrOf(incoming, DOOP_ATTR.inherited) === undefined ? undefined : use,
  )
  if (!reconciled) return
  const swap = swappedFrom(use, reconciled, ctx)
  const assignment = nestedAssignment(incoming, use, reconciled, swap, ctx)
  mergeInto(state, key, {}, { use: assignment?.use, inheritProps: assignment?.inheritProps, swap })
}

/** Only an inherited value still matching the template can be omitted. An
 * inline edit to an inherited binding becomes a pin during reconciliation. */
function nestedAssignment(
  el: Element,
  use: Element,
  nested: InstanceState,
  swap: string | undefined,
  ctx: EngineContext,
) {
  const raw = attrOf(el, DOOP_ATTR.inherited)
  if (!swap && raw !== undefined) {
    const names = inheritedNames(raw)
    if (names) {
      const props = { ...nested.overrides.props }
      for (const name of names) if (props[name] === attrOf(use, name)) delete props[name]
      // readInstance reads rendered slot HTML back out of the DOM. Leave
      // inherited fills on the parent so future template edits still flow through.
      const parts = { ...nested.overrides.parts }
      const def = ctx.find(nested.componentId)
      if (def?.slots.length) {
        const fills: Record<string, PartOverride> = {}
        assignSlots(use, def, fills)
        for (const [key, part] of Object.entries(parts)) {
          if (part.slot === undefined) continue
          const info = partsOfShared(def.template).get(key)
          if (!info?.isSlot || !sameMarkup(part.slot, fills[key]?.slot ?? serialize(info.el))) continue
          const { slot: _inherited, ...rest } = part
          if (Object.keys(rest).length) parts[key] = rest
          else delete parts[key]
        }
      }
      const local = clean({ parts, props })
      if (local.props || local.parts) return { use: local, inheritProps: true as const }
      return
    }
  }
  if (swap || !isTemplateUse(use, nested, ctx)) return { use: nested.overrides }
}

/** Whether a nested instance is exactly what the template's own `<doop-use>` renders. */
function isTemplateUse(use: Element, nested: InstanceState, ctx: EngineContext): boolean {
  const def = ctx.find(nested.componentId)
  const defaults = def ? overridesFromUseAttrs(use, def, ctx) : {}
  const written = stableJson(defaults)
  const read = stableJson(nested.overrides)
  if (written === read) return true
  /* the template may keep a slot's markup as an older serializer wrote it, while the instance's
     is read from its elements now (shared/attrAngles.ts): the same content is no override */
  return stableJson(comparableOverrides(defaults)) === stableJson(comparableOverrides(nested.overrides))
}

/** Overrides with the markup they hold (a slot's content, rewritten children) in the form markup
 *  is compared in, nested instances' included. */
function comparableOverrides(overrides: InstanceOverrides): InstanceOverrides {
  if (!overrides.parts) return overrides
  const parts: Record<string, PartOverride> = {}
  for (const [key, part] of Object.entries(overrides.parts)) {
    parts[key] = {
      ...part,
      ...(part.html !== undefined ? { html: comparableMarkup(part.html) } : {}),
      ...(part.slot !== undefined ? { slot: comparableMarkup(part.slot) } : {}),
      ...(part.use ? { use: comparableOverrides(part.use) } : {}),
    }
  }
  return { ...overrides, parts }
}

/** The component a nested instance was swapped to, when it is not the one the template's
 *  `<doop-use>` names (by id or name, as a reference resolves). */
function swappedFrom(use: Element, nested: InstanceState, ctx: EngineContext): string | undefined {
  const template = ctx.find(attrOf(use, 'component') ?? '')
  if (!template || template.id === nested.componentId) return undefined
  return nested.componentId
}

function mergeInto(
  state: InstanceOverrides,
  key: string,
  part: PartOverride,
  extra: {
    slot?: string | undefined
    use?: InstanceOverrides | undefined
    inheritProps?: true | undefined
    swap?: string | undefined
  } = {},
) {
  const parts = (state.parts ??= {})
  const merged: PartOverride = { ...parts[key] }
  if (part.attrs) merged.attrs = { ...merged.attrs, ...part.attrs }
  if (part.style) merged.style = { ...merged.style, ...part.style }
  if (part.tag !== undefined) merged.tag = part.tag
  if (part.text !== undefined) merged.text = part.text
  if (part.html !== undefined) {
    merged.html = part.html
    delete merged.text
  }
  if (part.hidden !== undefined) merged.hidden = part.hidden
  if ('slot' in extra) {
    if (extra.slot === undefined) delete merged.slot
    else merged.slot = extra.slot
  }
  if ('use' in extra) {
    if (extra.inheritProps) merged.inheritProps = true
    else delete merged.inheritProps
    if (extra.use === undefined) delete merged.use
    else merged.use = extra.use
  }
  if ('swap' in extra) {
    if (extra.swap === undefined) delete merged.swap
    else merged.swap = extra.swap
  }
  if (Object.keys(merged).length) parts[key] = merged
  else delete parts[key]
}

/** Preserve declared props even when equal to the default. An inline edit
 * inferred from the DOM still clears an override when edited back to its default. */
function pruneOverrides(
  overrides: InstanceOverrides,
  parts: Map<string, PartInfo>,
  def: Revision,
  assigned: InstanceOverrides['props'],
  parentUse?: Element,
): InstanceOverrides {
  const out: InstanceOverrides = {}
  const props: Record<string, string> = {}
  for (const [name, value] of Object.entries(overrides.props ?? {})) {
    // A configured child's own default can still differ from the parent.
    // Leave that decision to nestedAssignment after the inline edit is read.
    if (assigned?.[name] === value || (parentUse && attrOf(parentUse, name) !== undefined)) {
      props[name] = value
      continue
    }
    const prop = def.props.find((candidate) => candidate.name === name)
    if (prop?.default !== undefined && prop.default === value) continue
    if (prop && (prop.type === 'text' || prop.type === 'image' || prop.type === 'link')) {
      if (templateValueOf(name, parts) === value) continue
    }
    props[name] = value
  }
  if (Object.keys(props).length) out.props = props
  const kept: Record<string, PartOverride> = {}
  for (const [key, part] of Object.entries(overrides.parts ?? {})) {
    const info = parts.get(key)
    const next: PartOverride = { ...part }
    if (info) {
      if (next.attrs) {
        const attrs = Object.entries(next.attrs).filter(([name, value]) => (attrOf(info.el, name) ?? null) !== value)
        if (attrs.length) next.attrs = Object.fromEntries(attrs)
        else delete next.attrs
      }
      if (next.style) {
        const template = parseStyle(attrOf(info.el, 'style'))
        const styles = Object.entries(next.style).filter(([name, value]) => (template.get(name) ?? null) !== value)
        if (styles.length) next.style = Object.fromEntries(styles)
        else delete next.style
      }
      if (next.text !== undefined && next.text === directText(info.el)) delete next.text
      if (next.tag !== undefined && next.tag === info.el.tagName) delete next.tag
      if (next.hidden === false) delete next.hidden
    }
    if (Object.keys(next).length) kept[key] = next
  }
  if (Object.keys(kept).length) out.parts = kept
  return out
}

export function templateValueOf(prop: string, parts: Map<string, PartInfo>): string | undefined {
  for (const info of parts.values()) {
    if (info.textProp === prop) return directText(info.el)
    for (const [target, name] of info.attrProps) if (name === prop) return attrOf(info.el, target)
    for (const [target, name] of info.styleProps)
      if (name === prop) return parseStyle(attrOf(info.el, 'style')).get(target)
  }
  return undefined
}

/** The state that explains this instance's markup: its marker, plus whatever
 *  was edited relative to what its own revision would have rendered. When that
 *  revision is gone there is nothing to diff against and the marker stands. */
export function reconcileInstance(el: Element, ctx: EngineContext, parentUse?: Element): InstanceState | undefined {
  const marker = readMarker(el)
  if (!marker) return undefined
  const revision = ctx.atRev(marker.componentId, marker.rev)
  const current = ctx.find(marker.componentId)
  const known = revision ?? current
  if (!known) return marker
  const read = readInstance(el, known, ctx) ?? marker
  if (!revision) return read
  const parts = partsOfShared(revision.template)
  /* the base holds the marker's overrides; slots and nested instances are read from the DOM */
  const base = renderInstance(revision, revision, marker.overrides, marker.instanceId, {
    ctx,
    stack: [],
    shallow: true,
  })
  if (!base) return read
  const state: InstanceOverrides = {
    ...(read.overrides.props ? { props: { ...read.overrides.props } } : {}),
    ...(read.overrides.parts ? { parts: { ...read.overrides.parts } } : {}),
  }
  const rootKey = attrOf(base, DOOP_ATTR.part)
  /* a nested root carries the outer component's key on it */
  const templateKey = attrOf(templateRootShared(revision.template)!, DOOP_ATTR.part)
  if (rootKey || templateKey) {
    const key = templateKey ?? rootKey!
    setAttr(base, DOOP_ATTR.part, key)
    diffPart(base, el, key, parts, revision, true, state, ctx)
  }
  return { ...read, overrides: pruneOverrides(state, parts, revision, marker.overrides.props, parentUse) }
}

/* ------------------------------------------------------------------ */
/* Compact form                                                        */
/* ------------------------------------------------------------------ */

export function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

function attrText(name: string, value: string): string {
  return ` ${name}="${escapeAttr(value)}"`
}

/** The `<doop-use>` tag for an instance element, children and all. `reconcile` reads the state
 *  an edit to the markup implies, not only what the marker says: what a main's template needs,
 *  so a change inside a nested instance of the main lands in the same write. */
function useTagFor(
  el: Element,
  ctx: EngineContext,
  inTemplate = false,
  byId = false,
  reconcile = false,
  withId = false,
): string {
  const marker = readMarker(el)
  if (!marker) return serializeOuter(el)
  const def = ctx.find(marker.componentId)
  const revision = ctx.atRev(marker.componentId, marker.rev) ?? def
  const state = (reconcile ? reconcileInstance(el, ctx) : undefined) ?? readInstance(el, revision, ctx) ?? marker
  const ref = byId ? marker.componentId : (def?.name ?? marker.componentId)
  return useMarkup(ref, state, revision, inTemplate ? attrOf(el, DOOP_ATTR.part) : undefined, withId)
}

/** The `<doop-use>` tag of an instance in this state. Named by its component's id it is a stored
 *  one, and says which slot each content is in by the slot's part key too. Named by the component's
 *  name it is for people and agents, who write a slot's name: no key is in it, at any depth. */
export function useMarkup(
  name: string,
  state: InstanceState,
  def: Revision | undefined,
  part: string | undefined,
  /** with a part: the element id too. A frame's copy of a main keeps both; a stored template never an id */
  withId = false,
): string {
  const rest: Record<string, PartOverride> = {}
  const slotChildren: string[] = []
  const slotParts = def ? partsOfShared(def.template) : new Map<string, PartInfo>()
  for (const [key, override] of Object.entries(state.overrides.parts ?? {})) {
    const { slot, ...others } = override
    if (slot !== undefined) {
      const el = slotParts.get(key)?.el
      const slotName = (el && attrOf(el, DOOP_ATTR.slot)) ?? key
      slotChildren.push(slotFill(slotName, key, slot))
    }
    if (Object.keys(others).length) rest[key] = others
  }
  let tag = `<${USE_TAG}${attrText('component', name)}`
  if (part) tag += attrText(DOOP_ATTR.part, part)
  if ((!part || withId) && isElementId(state.instanceId)) tag += attrText('id', state.instanceId)
  for (const [prop, value] of Object.entries(state.overrides.props ?? {}).sort(([a], [b]) => a.localeCompare(b)))
    tag += attrText(prop, value)
  if (Object.keys(rest).length) tag += attrText('overrides', stableJson(rest))
  const markup = `${tag}>${slotChildren.join('')}</${USE_TAG}>`
  return name === state.componentId ? markup : withoutSlotKeys(markup)
}

/** The content of one slot in a `<doop-use>`: `key` for a stored one. */
export function slotFill(name: string, key: string | undefined, content: string): string {
  return `<template${attrText('slot', name)}${key ? attrText(DOOP_ATTR.slotKey, key) : ''}>${content}</template>`
}

/* Attributes that mean something on a template's own element and nothing on a `<doop-use>`: the
   nested instance is written out in the main, so one of these would only ride along as an
   attribute override on its root. Each says what to write instead. */
const TEMPLATE_ONLY_ATTRS: Record<string, string> = {
  [DOOP_ATTR.prop]:
    'a component cannot pass its props on to a component inside it. Give that one fixed values (label="…"), or put an element with data-doop-slot there and let each instance supply its own <doop-use>',
  [DOOP_ATTR.if]: 'put it on an element wrapped around the <doop-use>',
  [DOOP_ATTR.slot]: 'put it on an element wrapped around the <doop-use>, which is then the slot’s default content',
  [DOOP_ATTR.slotSuggest]: 'it belongs on the element that carries data-doop-slot',
}

/** Build an instance's state from a `<doop-use>`'s attributes, reporting what does not fit: its
 *  overrides (`overridesFromUseAttrs`), and its id, the one it names or a new one. */
export function stateFromUseAttrs(use: Element, def: Revision, ctx: EngineContext): InstanceState {
  const overrides = overridesFromUseAttrs(use, def, ctx)
  const rawId = attrOf(use, 'id') ?? attrOf(use, DOOP_ATTR.id)
  return {
    instanceId: isElementId(rawId) ? rawId : newElementId(),
    componentId: def.id,
    rev: renderRevOf(def),
    overrides,
  }
}

/** An instance's overrides from a `<doop-use>`'s attributes, reporting what does not fit. Mints
 *  nothing: a caller that only needs the overrides (a nested instance, whose id is derived from
 *  its owner's) must not draw an id from the command's id stream (shared/elementId.ts
 *  `withIdStream`), or every id the command mints after it would move along. */
function overridesFromUseAttrs(use: Element, def: Revision, ctx: EngineContext): InstanceOverrides {
  const props: Record<string, string> = {}
  let parts: Record<string, PartOverride> = {}
  const root = templateRootShared(def.template)
  const rootKey = root ? attrOf(root, DOOP_ATTR.part) : undefined
  const addRoot = (patch: PartOverride) => {
    if (!rootKey) return
    const existing = parts[rootKey] ?? {}
    parts[rootKey] = {
      ...existing,
      ...patch,
      ...(patch.attrs ? { attrs: { ...existing.attrs, ...patch.attrs } } : {}),
    }
  }
  for (const attr of use.attrs) {
    const name = attr.name
    if (name === 'component' || name === 'id' || name === DOOP_ATTR.part || name === DOOP_ATTR.id) continue
    const instead = TEMPLATE_ONLY_ATTRS[name]
    if (instead) {
      ctx.issues.push({
        code: 'ignored_attribute',
        message: `${name} on <${USE_TAG} component="${def.name}"> does nothing and was dropped: ${instead}.`,
      })
      continue
    }
    if (name === 'overrides') {
      const written = asPartRecord(JSON_OBJECT(attr.value))
      const refusal = nestedPartRefusal(def, written, ctx)
      if (refusal) ctx.issues.push({ code: 'ignored_attribute', message: `overrides: ${refusal}` })
      parts = { ...parts, ...written }
      continue
    }
    if (name === 'style') {
      addRoot({ style: Object.fromEntries(parseStyle(attr.value)) })
      continue
    }
    if (name === 'class') {
      addRoot({ attrs: { class: [root ? attrOf(root, 'class') : '', attr.value].filter(Boolean).join(' ') } })
      continue
    }
    const prop = def.props.find((candidate) => candidate.name === name)
    if (prop) {
      if (prop.type === 'enum' && prop.options?.length && !prop.options.includes(attr.value)) {
        ctx.issues.push({
          code: 'invalid_prop_value',
          message: `${def.name}: "${attr.value}" is not a value of ${name} — use ${prop.options.join(' | ')}`,
        })
        continue
      }
      props[name] = attr.value
      continue
    }
    if (name.startsWith('data-') || name.startsWith('aria-')) {
      addRoot({ attrs: { [name]: attr.value } })
      continue
    }
    ctx.issues.push({
      code: 'unknown_prop',
      message: `${def.name} has no prop “${name}” — it has ${def.props.map((p) => p.name).join(', ') || 'no props'}`,
    })
  }
  /* `<template slot="x">` and plain children go to their slots */
  assignSlots(use, def, parts)
  return clean({ props, parts })
}

/**
 * Each content to the slot it names. Stored content has the slot's key too, which says which slot
 * it is whatever has been renamed since (shared/slotKeys.ts). Without that slot it goes by its
 * name, and with no slot of that name either it is shown in none, rather than in another one.
 * Content without a key (written by hand, or stored before there were keys) that names no slot
 * goes to the first.
 */
function assignSlots(use: Element, def: Revision, parts: Record<string, PartOverride>) {
  const slots = slotsOf(def.template)
  if (!slots.length) return
  const byName = new Map(slots.map(([key, name]) => [name, key]))
  const fallback = slots[0]![0]
  const keys = new Set(byName.values())
  const slotOf = (name: string, stored: string | undefined) => {
    if (stored !== undefined && keys.has(stored)) return stored
    return byName.get(name) ?? (stored === undefined ? fallback : undefined)
  }
  const unnamed: string[] = []
  for (const child of use.childNodes) {
    if (isElement(child)) {
      const slotName = attrOf(child, 'slot')
      if (slotName !== undefined) {
        const key = slotOf(slotName, attrOf(child, DOOP_ATTR.slotKey))
        if (key === undefined) continue
        const content = child.tagName === 'template' ? serialize(child) : serializeOuterWithoutSlot(child)
        const existing = parts[key]?.slot
        parts[key] = { ...parts[key], slot: existing ? `${existing}${content}` : content }
        continue
      }
      unnamed.push(serializeOuter(child))
    } else if (child.nodeName === '#text' && (child as Tree.TextNode).value.trim()) {
      unnamed.push((child as Tree.TextNode).value)
    }
  }
  if (unnamed.length) {
    const existing = parts[fallback]?.slot
    parts[fallback] = { ...parts[fallback], slot: `${existing ?? ''}${unnamed.join('')}` }
  }
}

/* a copy without the attribute: the element may be a kept template's (a nested use's child) */
function serializeOuterWithoutSlot(el: Element): string {
  return serializeOuter({ ...el, attrs: el.attrs.filter((attr) => attr.name !== 'slot') } as Element)
}

/* ------------------------------------------------------------------ */
/* Expanding `<doop-use>` at string level: a parser would foster-parent */
/* one out of a <table>, and the rest of the document stays byte-exact. */
/* ------------------------------------------------------------------ */

function tagEnd(html: string, from: number): number {
  let quote = ''
  for (let i = from; i < html.length; i++) {
    const char = html[i]
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '>') return i
  }
  return -1
}

interface UseSpan {
  start: number
  end: number
  openEnd: number
  closeStart: number
  selfClosing: boolean
  /** read leniently: an open tag whose end never came, taken as empty */
  unclosed?: boolean
}

/**
 * Is a position inside a tag, that is, in an attribute's value? An instance's marker keeps
 * rewritten children as markup in a JSON attribute (`data-doop-overrides`, an `html`
 * override), and that markup may hold a `<doop-use>` of its own: text of the attribute, not
 * an element of the document. Expanded where it stands it would break the attribute apart.
 * Answers for positions asked in rising order, walking the document's tags once.
 */
function tagWalker(html: string, opaque: [number, number][]): (at: number) => boolean {
  /* everything before this is outside any tag */
  let from = 0
  /* the opaque ranges come in document order: the first one not yet passed */
  let ahead = 0
  return (at) => {
    while (from < at) {
      const open = html.indexOf('<', from)
      if (open === -1 || open >= at) return false
      while (ahead < opaque.length && opaque[ahead]![1] <= open) ahead++
      const skipped = opaque[ahead]
      if (skipped && open >= skipped[0]) {
        from = skipped[1]
        continue
      }
      const next = html[open + 1]
      /* as the HTML tokenizer has it: a `<` that starts no tag is text */
      if (!next || !/[a-zA-Z/!?]/.test(next)) {
        from = open + 1
        continue
      }
      const end = tagEndAt(html, open)
      /* a tag still being written (mid-stream): whatever follows is inside it */
      if (end === -1 || at < end) return true
      from = end + 1
    }
    return false
  }
}

/** The next `tag` (`<doop-use` or `</doop-use`) from `from` that is one: followed by the end of
 *  its name (not `<doop-user-chip>`), and outside a script, style, textarea, title or comment. */
function nextTag(html: string, tag: string, from: number, opaque: [number, number][]): number {
  let at = indexOfAscii(html, tag, from)
  while (at !== -1) {
    const following = html[at + tag.length]
    const inOpaque = opaque.some(([a, b]) => at >= a && at < b)
    if (following && /[\s/>]/.test(following) && !inOpaque) return at
    at = indexOfAscii(html, tag, at + 1)
  }
  return -1
}

/** The next complete `<doop-use>` from `from`. `lenient` (a whole write, nothing more to come)
 *  takes an open tag whose end never came as empty, so the ones after it still expand. */
function nextUse(
  html: string,
  from: number,
  opaque: [number, number][],
  insideTag: (at: number) => boolean,
  lenient = false,
): UseSpan | undefined {
  const open = `<${USE_TAG}`
  const close = `</${USE_TAG}`
  let start = nextTag(html, open, from, opaque)
  while (start !== -1 && insideTag(start)) start = nextTag(html, open, start + 1, opaque)
  if (start === -1) return undefined
  const openEnd = tagEnd(html, start)
  if (openEnd === -1) return undefined
  if (html[openEnd - 1] === '/') {
    return { start, end: openEnd + 1, openEnd, closeStart: openEnd + 1, selfClosing: true }
  }
  let depth = 1
  let cursor = openEnd + 1
  while (depth > 0) {
    const nextOpen = nextTag(html, open, cursor, opaque)
    const nextClose = nextTag(html, close, cursor, opaque)
    if (nextClose === -1)
      return lenient
        ? { start, end: openEnd + 1, openEnd, closeStart: openEnd + 1, selfClosing: true, unclosed: true }
        : undefined
    if (nextOpen !== -1 && nextOpen < nextClose) {
      const innerEnd = tagEnd(html, nextOpen)
      if (innerEnd === -1) return undefined
      if (html[innerEnd - 1] !== '/') depth++
      cursor = innerEnd + 1
    } else {
      depth--
      const closeEnd = html.indexOf('>', nextClose)
      if (closeEnd === -1) return undefined
      if (depth === 0) return { start, end: closeEnd + 1, openEnd, closeStart: nextClose, selfClosing: false }
      cursor = closeEnd + 1
    }
  }
  return undefined
}

/* the attribute itself, never the end of another's name (data-component) */
const COMPONENT_ATTR_VALUE = /\scomponent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/i

/** The component an open tag names, as written. */
function componentRefIn(openTag: string): string {
  const match = COMPONENT_ATTR_VALUE.exec(openTag)
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? ''
}

/** What a whole write does with a `<doop-use>` it leaves open: places it with no slot content. */
function unclosedIssue(ref: string): ComponentIssue {
  return {
    code: 'unclosed_use',
    component: ref,
    message: `<${USE_TAG} component="${ref}"> was never closed with </${USE_TAG}>, so it was placed with no slot content. Close every <${USE_TAG}>, or write it self-closing.`,
  }
}

/** The `<doop-use>` a whole write cannot read to its end (a quote never closed): the reader stops
 *  there, so it and everything after it stay as written. */
function stuckUse(html: string, from: number, opaque: [number, number][]): string | undefined {
  /* one written in another tag's attribute is text of it, as nextUse has it. A walker of its own:
     the reader's has walked past positions this one asks about again */
  const insideTag = tagWalker(html, opaque)
  let at = nextTag(html, `<${USE_TAG}`, from, opaque)
  while (at !== -1 && insideTag(at)) at = nextTag(html, `<${USE_TAG}`, at + 1, opaque)
  if (at === -1) return undefined
  const end = html.indexOf('>', at)
  return componentRefIn(html.slice(at, end === -1 ? undefined : end + 1))
}

/** A direct edit requires the parser and the resolver to see exactly the same
 * references. HTML tree building can discard tags, for example inside select. */
export function matchesUseRanges(html: string, ranges: ReadonlyMap<number, number>): boolean {
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  let count = 0
  for (
    let span = nextUse(html, 0, opaque, insideTag, true);
    span;
    span = nextUse(html, span.end, opaque, insideTag, true)
  ) {
    if (span.unclosed || ranges.get(span.start) !== span.end) return false
    count++
  }
  return count === ranges.size
}

/** The component of each `<doop-use>` a whole write of this markup would leave open, in document
 *  order: what `expandUses` reports as `unclosed_use`, for markup that is parsed rather than
 *  expanded (a component's template). A tag nested in an open one counts towards its parent. */
export function unclosedUses(html: string): string[] {
  if (indexOfAscii(html, `<${USE_TAG}`) === -1) return []
  const opaque = opaqueRanges(html)
  const refs: string[] = []
  let cursor = 0
  const insideTag = tagWalker(html, opaque)
  for (
    let span = nextUse(html, 0, opaque, insideTag, true);
    span;
    span = nextUse(html, cursor, opaque, insideTag, true)
  ) {
    if (span.unclosed) refs.push(componentRefIn(html.slice(span.start, span.openEnd)))
    cursor = span.end
  }
  const stuck = stuckUse(html, cursor, opaque)
  return stuck === undefined ? refs : [...refs, stuck]
}

/** Every complete `<doop-use>` in the HTML, written out in full. One still missing
 *  its end (mid-stream) stays as it is until a later pass; on a whole write (`final`)
 *  nothing more is coming, so it is taken as empty and reported. */
/** Every outermost `<doop-use>` as a placeholder that keeps its source text, nothing parsed
 *  and nothing rendered: what a frame is read as when rendering it failed. */
export function placeholdUses(html: string): string {
  if (indexOfAscii(html, `<${USE_TAG}`) === -1) return html
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  let out = ''
  let cursor = 0
  for (let span = nextUse(html, 0, opaque, insideTag); span; span = nextUse(html, cursor, opaque, insideTag)) {
    const use = html.slice(span.start, span.end)
    out += html.slice(cursor, span.start) + lostUsePlaceholder(use, useRef(use))
    cursor = span.end
  }
  return out + html.slice(cursor)
}

/** The tags whose opens and closes an edit must keep paired (`tagBalance`). */
export const BALANCED_TAGS = [USE_TAG, 'template'] as const
export type BalancedTag = (typeof BALANCED_TAGS)[number]

const BALANCED_TAG = /<(\/?)(doop-use|template)(?=[\s/>]|$)/gi

/** How a piece of HTML leaves one of the `BALANCED_TAGS`: `net`, how many more it opens than
 *  it closes; `low`, the most it has closed beyond what it opened at any point (0 or less). */
export interface TagCount {
  net: number
  low: number
}

/**
 * How a piece of HTML opens and closes each `BALANCED_TAGS` tag, read the way `expandUses`
 * reads a document: tags inside a script, style, textarea, title or comment, and text inside
 * another tag's attribute (an instance's override JSON), are not tags. A self-closing
 * `<doop-use/>` is complete; a `<template/>` opens one, as the HTML parser has it.
 */
export function tagBalance(html: string): Record<BalancedTag, TagCount> {
  const balance: Record<BalancedTag, TagCount> = { [USE_TAG]: { net: 0, low: 0 }, template: { net: 0, low: 0 } }
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  for (const match of html.matchAll(BALANCED_TAG)) {
    const at = match.index
    if (opaque.some(([a, b]) => at >= a && at < b) || insideTag(at)) continue
    const tag = match[2]!.toLowerCase() as BalancedTag
    const count = balance[tag]
    if (match[1]) {
      count.net--
      count.low = Math.min(count.low, count.net)
      continue
    }
    const end = tagEnd(html, at)
    if (tag === USE_TAG && end !== -1 && html[end - 1] === '/') continue
    count.net++
  }
  return balance
}

/** Options of `expandUses`. */
interface ExpandOptions {
  final?: boolean
  maxChars?: number
  /** told where each use stands in the text it was read from, and where what it became stands
   *  in the result */
  onUse?: (use: { start: number; end: number }, rendered: { start: number; end: number }) => void
}

export function expandUses(
  html: string,
  ctx: EngineContext,
  stack: string[] = [],
  depth = 0,
  { final = false, maxChars = Infinity, onUse }: ExpandOptions = {},
): string {
  /* a reference kept as a placeholder is tried again whenever stored HTML is read */
  if (ctx.lost) html = reviveLostUses(html)
  if (indexOfAscii(html, `<${USE_TAG}`) === -1) return html
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  const next = (from: number) => nextUse(html, from, opaque, insideTag, final)
  let out = ''
  let cursor = 0
  for (let span = next(0); span; span = next(cursor)) {
    out += html.slice(cursor, span.start)
    if (span.unclosed) ctx.issues.push(unclosedIssue(componentRefIn(html.slice(span.start, span.openEnd))))
    const from = out.length
    out += expandOne(html, span, ctx, stack, depth)
    onUse?.(span, { start: from, end: out.length })
    // A stale browser definition can be much larger than the one which
    // produced the digest. Stop before rendering the remaining placements.
    if (out.length > maxChars) throw new RangeError('Oversized component expansion')
    cursor = span.end
  }
  /* a tag that cannot be read to its end leaves it and the rest as written: no less left open */
  const stuck = final ? stuckUse(html, cursor, opaque) : undefined
  if (stuck !== undefined) ctx.issues.push(unclosedIssue(stuck))
  if (out.length + html.length - cursor > maxChars) throw new RangeError('Oversized component expansion')
  return out + html.slice(cursor)
}

/** Slot or override content, which is whole by the time it renders (a closed use's slot, an
 *  overrides string), mid-stream too: a <doop-use> it leaves open is placed empty, never left for
 *  the parser to close, and its issue says no later chunk can close it (`inOverride`). */
function expandOverride(html: string, ctx: EngineContext, depth: number | undefined): string {
  const from = ctx.issues.length
  const out = expandUses(html, ctx, [], depth, { final: true })
  for (const issue of ctx.issues.slice(from)) if (issue.code === 'unclosed_use') issue.inOverride = true
  return out
}

function expandOne(html: string, span: UseSpan, ctx: EngineContext, stack: string[], depth: number): string {
  const openTag = html.slice(span.start, span.openEnd + 1).replace(/\/>$/, '>')
  const inner = span.selfClosing ? '' : html.slice(span.openEnd + 1, span.closeStart)
  const use = elementKids(parseFragment(`${openTag}${inner}</${USE_TAG}>`))[0]
  /* stored HTML being read back: the reference stays, as a placeholder that keeps its text */
  const lost = (ref: string, why: string) => ctx.lost?.(html.slice(span.start, span.end), ref, why) ?? ''
  if (!use) {
    ctx.issues.push({ code: 'unknown_component', message: `a <${USE_TAG}> could not be read, so it was left out` })
    return lost('', 'the reference could not be read')
  }
  const ref = attrOf(use, 'component') ?? ''
  const def = ctx.find(ref)
  if (!def) {
    ctx.issues.push({ code: 'unknown_component', message: `no component “${ref}” on this canvas` })
    return lost(ref, 'no such component on this canvas')
  }
  /* a deleted component takes no new use. One a template already holds (it wears its part
     key) is not new: a component built from a deleted one keeps rendering as it did. Nor is
     one read back from storage: its frame was stored before the delete */
  if (isDeleted(def) && attrOf(use, DOOP_ATTR.part) === undefined && !ctx.lost) {
    ctx.issues.push({
      code: 'deleted_component',
      message: `“${def.name}” was deleted from this canvas, so it was not placed. Restore it (restore_component) to use it again, or use another component.`,
    })
    return ''
  }
  const state = stateFromUseAttrs(use, def, ctx)
  let root: Element | undefined
  try {
    root = renderInstance(def, def, state.overrides, state.instanceId, { ctx, stack, depth })
  } catch (error) {
    if (!(error instanceof UnrenderableUse) || !ctx.lost) throw error
    return lost(ref, error.why)
  }
  if (!root) return lost(ref, 'the component renders nothing')
  /* a template read back by update_component keeps the nested instance's key, and its overrides
     with it. One that names none gets no key from the component it renders: that is the
     component's own root key, the same for every use of it, so a second keyless use in a main
     took the key of the first. The main gives it one of its own */
  setAttr(root, DOOP_ATTR.part, attrOf(use, DOOP_ATTR.part) ?? null)
  return serializeOuter(root)
}

/* ------------------------------------------------------------------ */
/* Whole-document passes                                               */
/* ------------------------------------------------------------------ */

export interface Located {
  el: Element
  start: number
  end: number
}

/** Outermost elements with a marker, by source range. Nothing below a found one is visited. */
export function findMarked(html: string | Tree.Document, attribute: string): Located[] {
  const doc = typeof html === 'string' ? parse(html, { sourceCodeLocationInfo: true }) : html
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

/** Every element with a marker, nested ones too, by source range. */
export function findAllMarked(html: string, attribute: string): Located[] {
  const doc = parse(html, { sourceCodeLocationInfo: true })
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

/** The ones with no other of them inside: a batch of these can be replaced without overlapping. */
export function innermost(found: Located[]): Located[] {
  return found.filter((el) => !found.some((other) => other !== el && other.start >= el.start && other.end <= el.end))
}

/** An instance as plain markup. It keeps a marker of its own, for the stylesheet below to hold on to. */
export function detachedMarkup(el: Element, def: Pick<ComponentDef, 'id' | 'rev'> | undefined): string {
  for (const name of [DOOP_ATTR.instance, DOOP_ATTR.rev, DOOP_ATTR.props, DOOP_ATTR.inherited, DOOP_ATTR.overrides])
    setAttr(el, name, null)
  if (def) setAttr(el, DOOP_ATTR.detachedFrom, detachedKey(def))
  const stack: Element[] = [el]
  for (let node = stack.pop(); node; node = stack.pop()) {
    setAttr(node, DOOP_ATTR.part, null)
    pushAll(
      stack,
      elementKids(node).filter((kid) => !attrOf(kid, DOOP_ATTR.instance)),
    )
  }
  return serializeOuter(el)
}

const detachedKey = (def: Pick<ComponentDef, 'id' | 'rev'>) => `${def.id}.${def.rev}`

/** The component's rules at the revision that was detached, for elements that no longer follow it.
 *  One copy per revision per frame, however many instances were cut loose. The fonts and
 *  frameworks it brought stay too, as the frame's own tags: `syncComponentHead` drops the
 *  component's marked copies once nothing linked uses them. */
export function withDetachedCss(html: string, def: Pick<ComponentDef, 'id' | 'rev' | 'css' | 'head'>): string {
  const own = def.head.filter((tag) => !html.includes(tag))
  if (own.length) html = insertIntoHead(html, own.join('\n'))
  const key = detachedKey(def)
  if (!def.css.trim() || html.includes(`${DOOP_ATTR.detachedCss}="${key}"`)) return html
  const css = def.css
    .replaceAll(`[${DOOP_ATTR.instance}="${def.id}"]`, `[${DOOP_ATTR.detachedFrom}="${key}"]`)
    .replaceAll(`__${def.id}`, `__${def.id}-${def.rev}`)
  return insertIntoHead(html, `<style ${DOOP_ATTR.detachedCss}="${key}">\n${css}\n</style>`)
}

/** The document with these ranges replaced, in one pass. The ranges do not overlap. */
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

/**
 * Every outermost instance reconciled (what was edited becomes its overrides) and rendered at
 * its component's current revision; markup that needs nothing stays byte for byte. An instance
 * of a component the canvas does not have becomes plain markup, unless `keepUnknown` (stored
 * HTML being read back, where nothing is to be decided about it).
 */
export function prepareInstances(html: string, ctx: EngineContext, options: PrepareInstances = {}): string {
  const edits = instanceEdits(html, ctx, options)
  return edits.length ? splice(html, edits) : html
}

interface PrepareInstances {
  keepUnknown?: boolean
  uniqueIds?: boolean
}

/** What `prepareInstances` puts in place of which instances. `instances`: the document's, where
 *  the caller has found them. `taken`: ids standing in the frame ahead of any instance here
 *  that has one of them, which is then the second and gets another. */
export function instanceEdits(
  html: string,
  ctx: EngineContext,
  {
    keepUnknown = false,
    uniqueIds = false,
    instances = findMarked(html, DOOP_ATTR.instance),
    taken = new Set(),
  }: PrepareInstances & { instances?: Located[]; taken?: ReadonlySet<string> } = {},
): { start: number; end: number; text: string }[] {
  const edits: { start: number; end: number; text: string }[] = []
  // Only a write can allocate IDs. Keep the first occurrence as the anchor for existing
  // comments. Reserve later IDs too, so allocating a new one cannot steal another anchor.
  const reserved = uniqueIds ? new Set([...taken, ...instances.map(({ el }) => attrOf(el, DOOP_ATTR.id))]) : undefined
  const seen = new Set(taken)
  for (const found of instances) {
    const original = attrOf(found.el, DOOP_ATTR.id)
    const duplicate = reserved && original && seen.has(original)
    if (reserved && original) seen.add(original)
    const id = attrOf(found.el, DOOP_ATTR.instance) ?? ''
    const def = ctx.find(id)
    if (!def) {
      if (keepUnknown) continue
      /* its component was deleted, or this came from another canvas: plain markup */
      for (const name of [DOOP_ATTR.instance, DOOP_ATTR.rev, DOOP_ATTR.props, DOOP_ATTR.inherited, DOOP_ATTR.overrides])
        setAttr(found.el, name, null)
      edits.push({ start: found.start, end: found.end, text: serializeOuter(found.el) })
      continue
    }
    /* its component was deleted: the instance keeps the markup it has, untouched. So does one
       holding an instance of a hollow component: rendered again, that instance would be lost */
    if (isDeleted(def) || holdsHollow(found.el, ctx)) continue
    const before = serializeOuter(found.el)
    const state = reconcileInstance(found.el, ctx)
    if (!state) continue
    // Render with the new owner ID so keyed nested instances follow it too.
    let instanceId = state.instanceId
    if (reserved && duplicate) {
      do {
        instanceId = newElementId()
      } while (reserved.has(instanceId))
      reserved.add(instanceId)
    }
    let rendered: Element | undefined
    try {
      /* only a whole write gets here: nothing more is coming for the content it holds */
      rendered = renderInstance(def, def, state.overrides, instanceId, { ctx, stack: [] })
    } catch (error) {
      /* a component it is built from cannot render (contexts with `lost` only): as written */
      if (!(error instanceof UnrenderableUse)) throw error
      continue
    }
    if (!rendered) continue
    /* the key it has is its place in what holds it (a main), not the component's own root key */
    setAttr(rendered, DOOP_ATTR.part, attrOf(found.el, DOOP_ATTR.part) ?? null)
    const after = serializeOuter(rendered)
    if (after !== before) edits.push({ start: found.start, end: found.end, text: after })
  }
  return edits
}

/** Short form of a whole document: instances as `<doop-use>`, their CSS copies gone.
 *  What agents read: a screen of 40 buttons costs 40 lines rather than 40 subtrees. */
export function compactDocument(html: string, ctx: EngineContext): string {
  if (!html.includes(DOOP_ATTR.instance) && !html.includes(DOOP_ATTR.componentCss)) return html
  return stripComponentHead(splice(html, compactEdits(html, ctx)), hollowIds(html, ctx))
}

/** Each instance `compactDocument` puts in short form, and that form. */
export function compactEdits(html: string, ctx: EngineContext): (Located & { text: string })[] {
  if (!html.includes(DOOP_ATTR.instance)) return []
  /* an instance of a deleted component stays written out: as <doop-use> it would be a new
     use of it when the frame is written back, and those are refused. One of a hollow
     component too, with its stylesheet: written back as <doop-use> it would render nothing */
  const instances = findInstancesEverywhere(html).filter(
    (found) => !isDeleted(ctx.find(attrOf(found.el, DOOP_ATTR.instance) ?? '')) && !holdsHollow(found.el, ctx),
  )
  /* one inside a main keeps the key the main gave it (its place there, which the main's
     instances' overrides name) and its element id (what comments and links name): saved back
     without them, it would get new ones */
  return instances.map((found) => ({
    ...found,
    text: insideMain(found.el) ? useTagFor(found.el, ctx, true, false, false, true) : useTagFor(found.el, ctx),
  }))
}

/** Outermost instances, also those below a main: the main itself is not an instance. */
function findInstancesEverywhere(html: string): Located[] {
  return findMarked(html, DOOP_ATTR.instance)
}

function insideMain(el: Element): boolean {
  for (let node = el.parentNode; node && isElement(node); node = node.parentNode)
    if (attrOf(node, DOOP_ATTR.component) !== undefined) return true
  return false
}

/** Is this instance, or one nested anywhere inside it, of a hollow component? Rendered again
 *  (or read back as <doop-use>) it would lose that instance, so it is left as written. */
export function holdsHollow(el: Element, ctx: EngineContext): boolean {
  const stack: Element[] = [el]
  for (let node = stack.pop(); node; node = stack.pop()) {
    const id = attrOf(node, DOOP_ATTR.instance)
    if (id !== undefined && isHollow(ctx.find(id))) return true
    pushAll(stack, elementKids(node))
  }
  return false
}

/** The hollow components this document has instances of. */
function hollowIds(html: string, ctx: EngineContext): Set<string> {
  return new Set([...usedComponentIds(html)].filter((id) => isHollow(ctx.find(id))))
}

export { syncComponentHead, usedComponentIds }

/* ------------------------------------------------------------------ */
/* Turning a main element into a template                              */
/* ------------------------------------------------------------------ */

const PART_ALPHABET = 'abcdefghijklmnopqrstuvwxyz'

function newPartKey(taken: Set<string>): string {
  for (;;) {
    /* from the command's id stream while one is open (shared/elementId.ts `withIdStream`) */
    const key = randomId(4, PART_ALPHABET, randomBytes)
    if (!taken.has(key)) {
      taken.add(key)
      return key
    }
  }
}

/** Key every element below (and including) a main that has none, and any second
 *  use of a key (a copy pasted inside the main). Returns whether anything changed.
 *  A `<style>` or `<script>` is keyed like any other element: reconciling needs a
 *  key on every child to match them up, and an unkeyed one would turn a byte-identical
 *  save into an `html` override on its parent. */
export function stampParts(root: Element): boolean {
  const taken = new Set<string>()
  let changed = false
  const visit = (el: Element) => {
    const key = attrOf(el, DOOP_ATTR.part)
    if (!key || taken.has(key)) {
      setAttr(el, DOOP_ATTR.part, newPartKey(taken))
      changed = true
    } else taken.add(key)
    /* a nested instance is one part of this template; its insides are its own */
    if (attrOf(el, DOOP_ATTR.instance)) return
    for (const child of elementKids(el)) visit(child)
  }
  visit(root)
  return changed
}

/** The main's markup as a template: no main marker, no element ids (each instance
 *  gets its own), nested instances compact. */
export function templateFromMain(main: Element, ctx: EngineContext): string {
  const clone = elementKids(rootFragment(serializeOuter(main)))[0]
  if (!clone) return ''
  setAttr(clone, DOOP_ATTR.component, null)
  const walk = (node: Element) => {
    setAttr(node, DOOP_ATTR.id, null)
    compactKeepingParts(node, ctx)
    for (const child of elementKids(node)) if (child.tagName !== USE_TAG) walk(child)
  }
  walk(clone)
  return serializeOuter(clone)
}

/* reconciled: an edit inside a nested instance of the main is part of this write's template */
function compactKeepingParts(node: Element, ctx: EngineContext) {
  node.childNodes = node.childNodes.map((child) =>
    isElement(child) && attrOf(child, DOOP_ATTR.instance) ? useElementFor(child, ctx, node, true, true) : child,
  )
}

/** Slot fills live under part keys. Reserve explicit keys first, then the keys of
 *  uniquely named slots, before a sibling at the slot's old position can take them. */
export function alignParts(next: Element, previous: Element | undefined) {
  if (!previous) return
  const elements = templateElements(next)
  const written = new Set<string>()
  for (const el of elements) {
    const key = attrOf(el, DOOP_ATTR.part)
    if (key) written.add(key)
  }
  const slots = uniqueSlots(elements)
  if (slots.size) {
    const oldSlots = uniqueSlots(templateElements(previous))
    for (const [name, slot] of slots) {
      const old = oldSlots.get(name)
      if (slot && old) carryPartKey(slot, old, written)
    }
  }
  alignWith(next, previous, written)
}

function isNestedInstance(el: Element) {
  return el.tagName === USE_TAG || !!attrOf(el, DOOP_ATTR.instance)
}

function uniqueSlots(elements: Element[]) {
  const slots = new Map<string, Element | undefined>()
  for (const el of elements) {
    const name = attrOf(el, DOOP_ATTR.slot)
    if (name && !isNestedInstance(el)) slots.set(name, slots.has(name) ? undefined : el)
  }
  return slots
}

function carryPartKey(next: Element, previous: Element, written: Set<string>) {
  if (attrOf(next, DOOP_ATTR.part)) return
  const key = attrOf(previous, DOOP_ATTR.part)
  if (!key || written.has(key)) return
  setAttr(next, DOOP_ATTR.part, key)
  written.add(key)
}

/**
 * A child that names a key is matched to the old child with that key, never by place. One
 * that names none takes the place of an old child that nothing claimed: inserting a keyless
 * element before a keyed one used to hand it that one's key (overrides and all) and re-key
 * the owner as a duplicate. `written` holds every key the new
 * markup names, and the keys handed out so far: none of them is handed out again.
 */
function alignWith(next: Element, previous: Element | undefined, written: Set<string>) {
  if (!previous || next.tagName !== previous.tagName) return
  carryPartKey(next, previous, written)
  if (isNestedInstance(next) || isNestedInstance(previous)) return
  const oldKids = elementKids(previous)
  const oldByKey = new Map<string, Element>()
  for (const kid of oldKids) {
    const key = attrOf(kid, DOOP_ATTR.part)
    if (key) oldByKey.set(key, kid)
  }
  const free = oldKids.filter((kid) => {
    const key = attrOf(kid, DOOP_ATTR.part)
    return !key || !written.has(key)
  })
  const seenOfTag = new Map<string, number>()
  for (const kid of elementKids(next)) {
    const key = attrOf(kid, DOOP_ATTR.part)
    if (key) {
      alignWith(kid, oldByKey.get(key), written)
      continue
    }
    const index = seenOfTag.get(kid.tagName) ?? 0
    seenOfTag.set(kid.tagName, index + 1)
    alignWith(kid, free.filter((candidate) => candidate.tagName === kid.tagName)[index], written)
  }
}

/** Every element of a template, nested instances left whole: their insides are their own. */
export function templateElements(root: Element): Element[] {
  const order: Element[] = []
  const stack: Element[] = [root]
  for (let el = stack.pop(); el; el = stack.pop()) {
    order.push(el)
    if (!isNestedInstance(el)) pushAll(stack, elementKids(el).reverse())
  }
  return order
}

/** The props a template's `data-doop-prop` bindings fill, in template order. */
export function boundProps(root: Element | undefined): string[] {
  if (!root) return []
  const names = templateElements(root).flatMap((el) =>
    el.tagName === USE_TAG ? [] : parseBindings(attrOf(el, DOOP_ATTR.prop) ?? '', el.tagName).map(({ prop }) => prop),
  )
  return [...new Set(names)]
}

/**
 * Carry the old bindings onto a rewritten template, after `alignParts`: an element that took an old
 * element's key and says nothing about props gets that element's `data-doop-prop` back. An agent
 * resending a main with a part added drops a binding create inferred (it never saw it written) and
 * every instance's value for it with it. A binding is carried only when `keeps` wants its prop, the
 * new markup binds that prop nowhere, and, for the text, the element still holds no elements, which
 * the text would replace. `data-doop-prop=""` says to bind nothing there. Returns the props carried.
 */
export function carryBindings(next: Element, previous: Element | undefined, keeps: (prop: string) => boolean) {
  if (!previous) return []
  const old = new Map<string, Element>()
  for (const el of templateElements(previous)) {
    const key = attrOf(el, DOOP_ATTR.part)
    if (key && el.tagName !== USE_TAG && attrOf(el, DOOP_ATTR.prop)) old.set(key, el)
  }
  /* the props the new markup binds itself; a prop carried here is not one, so a second element the
     old main bound it on (a label as text and as an aria-label) gets its binding back too */
  const bound = new Set(boundProps(next))
  const carried = new Set<string>()
  for (const el of templateElements(next)) {
    const key = attrOf(el, DOOP_ATTR.part)
    const was = key ? old.get(key) : undefined
    if (!was || was.tagName !== el.tagName || el.tagName === USE_TAG || attrOf(el, DOOP_ATTR.prop) !== undefined)
      continue
    const kept = parseBindings(attrOf(was, DOOP_ATTR.prop) ?? '', el.tagName).filter(
      ({ target, prop }) => !bound.has(prop) && keeps(prop) && (target !== null || elementKids(el).length === 0),
    )
    if (!kept.length) continue
    setAttr(
      el,
      DOOP_ATTR.prop,
      kept.map(({ target, prop }) => (target === null ? prop : `${target}:${prop}`)).join(','),
    )
    for (const { prop } of kept) carried.add(prop)
  }
  return [...carried]
}

/* ------------------------------------------------------------------ */
/* Props and slots from a template                                     */
/* ------------------------------------------------------------------ */

const declaredOf = (declared: ComponentProp[], name: string) => declared.find((prop) => prop.name === name)

/** The props a template actually uses, with what was declared about them.
 *  Enum props live only in the declaration: their effect is `data-<name>` on the root. */
export function derivePropsAndSlots(
  template: string,
  declared: ComponentProp[],
): { props: ComponentProp[]; slots: ComponentSlot[] } {
  const root = parseTemplateRoot(template)
  const props = new Map<string, ComponentProp>()
  for (const prop of declared) if (prop.type === 'enum' && isPropName(prop.name)) props.set(prop.name, prop)
  const slots: ComponentSlot[] = []
  if (!root) return { props: [...props.values()], slots }
  const stack: Element[] = [root]
  const order: Element[] = []
  for (let el = stack.pop(); el; el = stack.pop()) {
    order.push(el)
    pushAll(stack, elementKids(el).reverse())
  }
  for (const el of order) {
    for (const { target, prop } of parseBindings(attrOf(el, DOOP_ATTR.prop) ?? '', el.tagName)) {
      if (props.has(prop)) continue
      const known = declaredOf(declared, prop)
      const type = target === 'src' ? 'image' : target === 'href' ? 'link' : 'text'
      props.set(prop, {
        name: prop,
        type: known?.type ?? type,
        /* a boolean's default decides what its conditions show; text-like ones are the template's own content */
        ...(known?.type === 'boolean' && known.default !== undefined ? { default: known.default } : {}),
        ...descriptionOf(known),
      })
    }
    const condition = parseCondition(attrOf(el, DOOP_ATTR.if) ?? '')
    if (condition && isPropName(condition.prop) && !props.has(condition.prop)) {
      const known = declaredOf(declared, condition.prop)
      props.set(condition.prop, {
        name: condition.prop,
        type: known?.type ?? 'boolean',
        default: known?.default ?? 'true',
        ...(known?.options ? { options: known.options } : {}),
        ...descriptionOf(known),
      })
    }
    const slot = attrOf(el, DOOP_ATTR.slot)
    if (slot !== undefined) {
      slots.push({
        name: slot || 'default',
        suggested: (attrOf(el, DOOP_ATTR.slotSuggest) ?? '')
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
      })
    }
  }
  return { props: [...props.values()], slots }
}

const descriptionOf = (prop: ComponentProp | undefined) => (prop?.description ? { description: prop.description } : {})

/* what an element's text is called when nothing on it says: by what the element is */
const ROLE_NAMES: Record<string, string> = {
  h1: 'title',
  h2: 'title',
  h3: 'title',
  h4: 'title',
  h5: 'title',
  h6: 'title',
  button: 'label',
  a: 'label',
  label: 'label',
  summary: 'label',
  li: 'item',
  figcaption: 'caption',
  caption: 'caption',
  small: 'caption',
  blockquote: 'quote',
  time: 'date',
  th: 'heading',
  td: 'cell',
}

/* a utility class says how an element looks, not what it is: `text-sm`, `mt-2`, `md:flex` */
const UTILITY_CLASS =
  /[:[\]/.]|^-|^(flex|grid|block|inline|hidden|relative|absolute|truncate|uppercase|italic|underline|antialiased)$|^(text|font|bg|border|rounded|shadow|leading|tracking|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min|max|gap|flex|grid|inline|items|justify|opacity|whitespace)-/

/** The name an element gives itself: its `data-name`, else its last class that is not a utility. */
function ownPropName(el: Element): string | undefined {
  const classes = (attrOf(el, 'class') ?? '').split(/\s+/).filter((name) => name && !UTILITY_CLASS.test(name))
  const raw = attrOf(el, 'data-name') ?? classes.at(-1) ?? ''
  const name = raw && raw.length < 30 ? toPropName(raw) : 'value'
  return name === 'value' ? undefined : name
}

/** The nearest element, from this one up to the main, whose tag says what its text is. */
function roleName(el: Element, root: Element): string {
  for (let node: Element | undefined = el; node;) {
    const role = ROLE_NAMES[node.tagName]
    if (role) return role
    if (node === root) break
    const parent: ParentNode | null = node.parentNode
    node = parent && isElement(parent) ? parent : undefined
  }
  return el === root ? 'label' : 'text'
}

/** Name what a component would most likely vary: leaf text, image sources, link targets.
 *  Written onto the main as ordinary bindings, so a person or agent can see and change them.
 *  Returns the prop names it made up, in template order. */
export function inferBindings(root: Element, limit = 12): string[] {
  const used = new Set<string>()
  let count = 0
  const take = (base: string) => {
    let candidate = base
    for (let n = 2; used.has(candidate); n++) candidate = `${base}-${n}`
    used.add(candidate)
    return candidate
  }
  const stack: Element[] = [root]
  const order: Element[] = []
  for (let el = stack.pop(); el; el = stack.pop()) {
    if (el.tagName === 'style' || el.tagName === 'script' || el.tagName === 'svg') continue
    /* a nested component, written out or still `<doop-use>`: its content is its own */
    if (attrOf(el, DOOP_ATTR.instance) || el.tagName === USE_TAG) continue
    order.push(el)
    pushAll(stack, elementKids(el).reverse())
  }
  for (const el of order) {
    if (count >= limit || attrOf(el, DOOP_ATTR.prop) !== undefined || attrOf(el, DOOP_ATTR.slot) !== undefined) continue
    const bindings: string[] = []
    const own = ownPropName(el)
    if (el.tagName === 'img' && attrOf(el, 'src')) bindings.push(`src:${take(own ?? 'image')}`)
    /* a link's target is named beside its text: `cta-link` next to `cta` */
    if (el.tagName === 'a' && attrOf(el, 'href')) bindings.push(`href:${take(own ? `${own}-link` : 'link')}`)
    if (elementKids(el).length === 0 && directText(el)) bindings.push(take(own ?? roleName(el, root)))
    if (bindings.length) {
      setAttr(el, DOOP_ATTR.prop, bindings.join(','))
      count += bindings.length
    }
  }
  return [...used]
}

/* ------------------------------------------------------------------ */
/* Shape matching: repeated structures                                 */
/* ------------------------------------------------------------------ */

const MAX_SHAPE_ELEMENTS = 200

export interface Measured {
  /** elements in this subtree, itself included */
  size: number
  /** undefined past MAX_SHAPE_ELEMENTS: nothing that large is one design */
  shape?: string
}

const skipsShape = (el: Element) => el.tagName === 'style' || el.tagName === 'script'

/** Every element's size and shape below a node, bottom-up and without recursion or
 *  re-walking: frame HTML is untrusted, and may nest deeper than the call stack allows.
 *  A shape is tags and classes in order, ignoring content: two elements that share one
 *  are the same design with different words in it. */
export function measureTree(root: ParentNode): Map<Element, Measured> {
  const measured = new Map<Element, Measured>()
  const order: Element[] = []
  const stack: Element[] = elementKids(root)
  if (isElement(root as ChildNode)) stack.push(root as Element)
  for (let el = stack.pop(); el; el = stack.pop()) {
    order.push(el)
    pushAll(stack, elementKids(el))
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const el = order[i]!
    const kids = elementKids(el)
    const kidValues = kids.map((kid) => measured.get(kid))
    const size = 1 + kidValues.reduce((total, kid) => total + (kid?.size ?? 0), 0)
    const counted = kids.flatMap((kid, index) => (skipsShape(kid) ? [] : [kidValues[index]]))
    if (size > MAX_SHAPE_ELEMENTS || counted.some((kid) => kid?.shape === undefined)) {
      measured.set(el, { size })
      continue
    }
    const classes = (attrOf(el, 'class') ?? '').split(/\s+/).filter(Boolean).sort().join('.')
    const inner = counted.map((kid) => kid?.shape).join(',')
    measured.set(el, { size, shape: `${el.tagName}${classes ? `.${classes}` : ''}(${inner})` })
  }
  return measured
}

export function kidsOf(el: ParentNode): Element[] {
  return elementKids(el)
}
