/* The tokenizer's types are an ambient declaration, which no import names: the reference is how
   the actor's deploy, which stages only the files a source names, takes it along. */
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./postcssTokenize.d.ts" />
import { serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { Input, type AtRule, type ChildNode, type Node, type Root, type Rule } from 'postcss'
import tokenizer from 'postcss/lib/tokenize'
import safeParse from 'postcss-safe-parser'
import selectorParser, { type Node as SelectorNode } from 'postcss-selector-parser'
import { parseHtml as parse } from './componentEngine.ts'
import { elementIs } from './parse5Select.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { pushAll } from './pushAll.ts'

/**
 * Without a CSSOM, matching can keep extra rules. Scope them to instances with :where() to avoid changing
 * specificity.
 */

type Element = Tree.Element

const INHERITED = new Set([
  'color',
  'cursor',
  'direction',
  'font',
  'font-family',
  'font-feature-settings',
  'font-size',
  'font-style',
  'font-variant',
  'font-weight',
  'letter-spacing',
  'line-height',
  'text-align',
  'text-rendering',
  'text-transform',
  'word-spacing',
  '-webkit-font-smoothing',
  '-moz-osx-font-smoothing',
])

const GROUP_AT_RULES = new Set(['media', 'supports', 'container', 'layer'])

interface Declaration {
  name: string
  value: string
}

type CssNode =
  | { kind: 'rule'; selector: string; body: string; declarations: Declaration[] }
  | { kind: 'group'; prelude: string; nodes: CssNode[] }
  | { kind: 'atomic'; name: string; text: string; prelude: string; body: string }

/*
 * Slice the original sheet to preserve authored CSS even when the forgiving parser recovers from malformed
 * rules.
 */

interface ReadCss {
  nodes: CssNode[]
  /** The first place reading went wrong, to the end of the sheet (or of the group it sits in):
   *  text outside any rule, or a block or string never closed. */
  unread: string | null
}

interface Uncommented {
  css: string
  /** a comment never closed, which runs to the end of the sheet as in a browser */
  unclosed: string | null
  /** where, in `css`, the first string left open starts */
  openString: number | null
}

/** Comment delimiters can also occur in strings, escapes and unquoted URLs. */
function withoutComments(source: string): Uncommented {
  const tokens = tokenizer(new Input(source, { map: { prev: false } }), { ignoreErrors: true })
  let css = ''
  let openString: number | null = null
  for (let token = tokens.nextToken(); token; token = tokens.nextToken()) {
    const [type, text] = token
    if (type === 'comment') {
      if (text.length < 4 || !text.endsWith('*/')) return { css, unclosed: text.trim() || null, openString }
      continue
    }
    /* left open, the tokenizer hands back the quote alone */
    if (type === 'string' && (text.length < 2 || text.at(-1) !== text[0])) openString ??= css.length
    css += text
  }
  return { css, unclosed: null, openString }
}

const startOf = (node: Node) => node.source?.start?.offset ?? 0

const preludeOf = (rule: AtRule) => `@${rule.name}${rule.raws.afterName ?? ''}${rule.params}`

/** A block's text: after its `{` (the first past its prelude, which holds none once read) to its
 *  `}`, or to the end of the sheet when it never closes, as in a browser. */
function blockOf(css: string, node: Node, prelude: string): { open: number; body: string; close: number } {
  const open = css.indexOf('{', startOf(node) + prelude.length)
  const end = node.source?.end?.offset
  const close = end !== undefined && css[end - 1] === '}' ? end - 1 : (end ?? css.length)
  return { open, body: css.slice(open + 1, close), close }
}

/** A rule's own declarations, each value as written (`!important` and all). */
function declarationsOf(css: string, rule: Rule): Declaration[] {
  return rule.nodes.flatMap((node) => {
    if (node.type !== 'decl') return []
    const text = css.slice(startOf(node), node.source?.end?.offset)
    const value = text.slice(text.indexOf(':') + 1).trim()
    return [{ name: node.prop, value: (value.endsWith(';') ? value.slice(0, -1) : value).trim() }]
  })
}

/** The at-rule when it is a group (`@media`, `@supports`, `@container`, `@layer`) whose rules are read. */
const groupOf = (node: ChildNode): AtRule | null =>
  node.type === 'atrule' && node.nodes && GROUP_AT_RULES.has(atName(`@${node.name}`)) ? node : null

/** The rules as postcss reads them from a sheet with no comments left in it, none from `until` on. */
function cssNodes(css: string, list: ChildNode[], until: number): CssNode[] {
  return list.flatMap((node): CssNode[] => {
    if (startOf(node) >= until) return []
    if (node.type === 'rule') {
      if (!node.selector) return []
      const { body } = blockOf(css, node, node.selector)
      return [{ kind: 'rule', selector: node.selector, body, declarations: declarationsOf(css, node) }]
    }
    if (node.type !== 'atrule') return []
    const prelude = preludeOf(node)
    const group = groupOf(node)
    if (group) return [{ kind: 'group', prelude, nodes: cssNodes(css, group.nodes ?? [], until) }]
    const name = atName(prelude)
    if (!node.nodes) return [{ kind: 'atomic', name, text: `${prelude};`, prelude: '', body: '' }]
    const { body } = blockOf(css, node, prelude)
    return [{ kind: 'atomic', name, text: `${prelude}{${body}}`, prelude, body }]
  })
}

interface Failure {
  /** where to say reading went wrong */
  at: number
  /** where reading ends: a string never closed reads the rest of the sheet into itself, so no rule
   *  starts after it, and what is lost runs to the end of the sheet */
  until: number
}

/** Report text the forgiving parser silently skipped between rules. */
function strayText(css: string, list: ChildNode[], from: number, to: number): number | undefined {
  let cursor = from
  const gap = (end: number) => {
    const at = css.slice(cursor, end).search(/[^\s;]/)
    return at === -1 ? undefined : cursor + at
  }
  for (const node of list) {
    if (node.type !== 'rule' && node.type !== 'atrule') continue
    const before = gap(startOf(node))
    if (before !== undefined) return before
    if (node.nodes && node.source?.end?.offset === undefined) return startOf(node)
    const group = groupOf(node)
    if (group) {
      const { open, close } = blockOf(css, group, preludeOf(group))
      const inner = strayText(css, group.nodes ?? [], open + 1, close)
      if (inner !== undefined) return inner
    }
    cursor = node.source?.end?.offset ?? to
  }
  return gap(to)
}

/** Where the rule holding `at` starts, the innermost one through groups. */
function holderOf(list: ChildNode[], at: number): number | undefined {
  for (const node of list) {
    const end = node.source?.end?.offset ?? Infinity
    if (node.type === 'decl' || node.type === 'comment' || startOf(node) > at || at >= end) continue
    const group = groupOf(node)
    return (group && holderOf(group.nodes ?? [], at)) ?? startOf(node)
  }
  return undefined
}

/** The earlier of a string left open (said from the rule holding it) and text the rules passed over. */
function firstFailure(css: string, root: Root, openString: number | null): Failure | null {
  const stray = strayText(css, root.nodes, 0, css.length)
  const open: Failure | null =
    openString === null ? null : { at: holderOf(root.nodes, openString) ?? openString, until: openString }
  if (stray === undefined) return open
  return open && open.at <= stray ? open : { at: stray, until: Infinity }
}

/** From `at` to the end of what was being read there: the group it sits in, else the sheet. */
function excerptFrom(css: string, list: ChildNode[], at: number, end = css.length): string {
  for (const node of list) {
    const group = groupOf(node)
    if (!group || startOf(group) >= at) continue
    const { close } = blockOf(css, group, preludeOf(group))
    if (at < close) return excerptFrom(css, group.nodes ?? [], at, close)
  }
  return css.slice(at, end).trim()
}

function readSheet(source: string): ReadCss {
  const { css, unclosed, openString } = withoutComments(source)
  /* a parser handed a string gives a Root; a Document comes only from syntaxes that embed CSS */
  const root = safeParse(css) as Root
  const failure = firstFailure(css, root, openString)
  const nodes = cssNodes(css, root.nodes, failure?.until ?? Infinity)
  /* a string left open loses the rest of the sheet, out of any group it sits in */
  const lost =
    failure && (failure.until === Infinity ? excerptFrom(css, root.nodes, failure.at) : css.slice(failure.at))
  /* a comment never closed ends the sheet, so whatever went wrong before it runs into it */
  return { nodes, unread: [lost?.trim(), unclosed].filter(Boolean).join(' ') || null }
}

/** `read`, remembering what it gave for its last inputs (forgotten all at once past `limit`). What it
 *  gives is shared, and never changed by a caller. */
function remembered<T>(read: (text: string) => T, limit: number): (text: string) => T {
  const known = new Map<string, T>()
  return (text) => {
    const seen = known.get(text)
    if (seen !== undefined) return seen
    if (known.size >= limit) known.clear()
    const value = read(text)
    known.set(text, value)
    return value
  }
}

/* one frame write reads the page's sheet once per main in it, and each main asks of every selector
   in it more than once */
const readCss = remembered(readSheet, 8)
const selectorsOf = remembered(readSelectors, 20_000)
const compoundsOf = remembered(readCompounds, 20_000)

function parseCss(source: string): CssNode[] {
  return readCss(source).nodes
}

const UNREAD_EXCERPT = 120

/** Where a stylesheet stops reading as its author meant, as an excerpt, or null when it reads
 *  cleanly. What follows may be lost, so its author should hear about it. */
export function unreadCss(sheet: string): string | null {
  const { unread } = readCss(sheet)
  if (!unread) return null
  return unread.length > UNREAD_EXCERPT ? `${unread.slice(0, UNREAD_EXCERPT)}…` : unread
}

function atName(prelude: string): string {
  return (/^@(-[a-z]+-)?([a-z-]+)/i.exec(prelude)?.[2] ?? '').toLowerCase()
}

const selectorReader = selectorParser()

/** A selector list's selectors as written, or the list whole when it does not read as one. */
function readSelectors(list: string): string[] {
  try {
    return selectorReader.astSync(list).nodes.map((selector) => selector.toString().trim())
  } catch {
    return [list.trim()]
  }
}

interface Tokens {
  tags: Set<string>
  classes: Set<string>
  ids: Set<string>
  attrs: Set<string>
}

const noTokens = (): Tokens => ({ tags: new Set(), classes: new Set(), ids: new Set(), attrs: new Set() })

interface Compound {
  compound: string
  combinator: string
  wanted: Tokens
}

function tokensOfCompound(nodes: SelectorNode[]): Tokens {
  const tokens = noTokens()
  for (const node of nodes) {
    if (node.type === 'tag') tokens.tags.add(node.value.toLowerCase())
    else if (node.type === 'class') tokens.classes.add(node.value)
    else if (node.type === 'id') tokens.ids.add(node.value)
    else if (node.type === 'attribute') tokens.attrs.add(node.attribute.toLowerCase())
  }
  return tokens
}

/** A complex selector cut at its combinators: `.a > .b c` → `.a`, `.b`, `c`, keeping each
 *  combinator. None for a selector that does not read as one. */
function readCompounds(selector: string): Compound[] {
  let nodes: SelectorNode[]
  try {
    nodes = selectorReader.astSync(selector).first?.nodes ?? []
  } catch {
    return []
  }
  const pieces: Compound[] = []
  let current: SelectorNode[] = []
  let combinator = ''
  const flush = () => {
    const compound = current.join('').trim()
    if (compound) pieces.push({ compound, combinator, wanted: tokensOfCompound(current) })
    current = []
  }
  for (const node of nodes) {
    if (node.type === 'combinator') {
      flush()
      combinator = node.value.trim() || ' '
    } else if (node.type !== 'comment') current.push(node)
  }
  flush()
  return pieces
}

const within = (names: Set<string>, available: Set<string>) => [...names].every((name) => available.has(name))

function compoundMatches(wanted: Tokens, tokens: Tokens): boolean {
  return (
    within(wanted.tags, tokens.tags) &&
    within(wanted.classes, tokens.classes) &&
    within(wanted.ids, tokens.ids) &&
    within(wanted.attrs, tokens.attrs)
  )
}

/** Keep selectors for states the main may enter later. */
function compoundInState(wanted: Tokens, tokens: Tokens): boolean {
  if (!within(wanted.tags, tokens.tags) || !within(wanted.ids, tokens.ids)) return false
  if (wanted.classes.size) return [...wanted.classes].some((name) => tokens.classes.has(name))
  return wanted.tags.size + wanted.ids.size > 0
}

/** What a main is made of: its own elements, and apart from them the components nested in it;
 *  and the elements it sits in, nearest first. */
interface SubtreeTokens {
  own: Tokens
  nested: Tokens
  ancestors: Element[]
}

/** A selected subtree: the selector as far as it concerns it, and a condition on the document
 *  it keeps (a theme), to be written before the scope. */
interface Relevant {
  selector: string
  prefix: string
}

/** A rule's selector as kept: matched on the main (`Relevant`), or written for the component and
 *  matching nothing in it as it stands, scoped by its subject alone (`subject`). */
type Kept = Relevant & { subject?: true }

/** A pseudo-element ends a selector and cannot sit inside `:is()`. */
const TRAILING_PSEUDO_ELEMENT = /(::[\w-]+(?:\([^)]*\))?|:(?:before|after|first-line|first-letter))$/i

/** Constrain the styled element without restricting where its ancestors can match. */
function scopeSubject(selector: string, scope: string): string {
  const pseudo = TRAILING_PSEUDO_ELEMENT.exec(selector)?.[0] ?? ''
  const base = selector.slice(0, selector.length - pseudo.length).trim()
  return `:is(${base || '*'}):where(${scope}, ${scope} *)${pseudo}`
}

/** Null means the selector's subject is outside the subtree. */
function relevantSelector(selector: string, { own, nested, ancestors }: SubtreeTokens): Relevant | null {
  const compounds = compoundsOf(selector)
  if (!compounds.length) return null
  const isOwn = (index: number) => compoundMatches(compounds[index]!.wanted, own)
  const inState = (index: number) => compoundInState(compounds[index]!.wanted, own)
  const isNested = (index: number) => compoundMatches(compounds[index]!.wanted, nested)
  let first = compounds.length - 1
  if (!isOwn(first) && !inState(first)) {
    if (!isNested(first)) return null
    while (first > 0 && !isOwn(first - 1) && isNested(first - 1)) first--
    if (first === 0 || !isOwn(first - 1)) return null
  }
  while (first > 0 && isOwn(first - 1)) first--
  let prefix = keptAncestors(compounds, first, ancestors)
  /* what the main sits in is read first; a compound left over that names one of its own
     elements in another state stays in the selector as its condition */
  while (prefix === null && first > 0 && inState(first - 1)) {
    first--
    while (first > 0 && isOwn(first - 1)) first--
    prefix = keptAncestors(compounds, first, ancestors)
  }
  if (prefix === null) return null
  return { selector: joinCompounds(compounds.slice(first)), prefix }
}

function joinCompounds(pieces: { compound: string; combinator: string }[]): string {
  return pieces
    .map((piece, index) => {
      if (index === 0) return piece.compound
      return piece.combinator === ' ' ? ` ${piece.compound}` : ` ${piece.combinator} ${piece.compound}`
    })
    .join('')
}

/** Remove ancestors that match the main's original context. Preserve theme conditions that may become true later. */
function keptAncestors(
  compounds: { compound: string; combinator: string }[],
  first: number,
  ancestors: Element[],
): string | null {
  if (first === 0) return ''
  const joiner = compounds[first]!.combinator
  if (joiner === '+' || joiner === '~') return ''
  const candidates = joiner === '>' ? ancestors.slice(0, 1) : ancestors
  const meets = (pieces: { compound: string; combinator: string }[]) =>
    candidates.some((el) => elementIs(el, joinCompounds(pieces)))
  const named = compounds.slice(0, first)
  if (meets(named)) return ''
  const themeless = named.map((piece) => ({ ...piece, compound: withoutTheme(piece.compound) }))
  const themes = named.flatMap((piece, index) => (piece.compound !== themeless[index]!.compound ? [index] : []))
  if (!themes.length || !meets(themeless)) return null
  /* only the theme stays a condition: the wrappers around it are where the main sits, cut like
     any. Two themes side by side keep how they were joined (`>` stays `>`) */
  return themes
    .map((at, index) => {
      const compound = named[at]!.compound
      if (index === 0) return compound
      const joiner = themes[index - 1] === at - 1 ? named[at]!.combinator : ' '
      return joiner === ' ' ? ` ${compound}` : ` ${joiner} ${compound}`
    })
    .join('')
}

/* a theme is a state the document or a part of it switches into: what the main shows now is
   one of its themes, so a condition on another one is kept, not tested */
const THEME_ATTRIBUTE = new RegExp(`\\[\\s*${DOOP_ATTR.theme}\\b(?:[^\\]"']|"[^"]*"|'[^']*')*\\]`, 'gi')
const DOCUMENT_ROOT = /^(?::root|html|body)(?![\w-])/i

function withoutTheme(compound: string): string {
  const bare = compound.replace(THEME_ATTRIBUTE, '')
  const root = DOCUMENT_ROOT.exec(bare)?.[0]
  /* html.dark, :root[data-mode]: the document is always there, its classes are a theme too */
  if (root) return root
  return bare || '*'
}

const LEAD_COMPOUND =
  /^(\*|[a-zA-Z][\w-]*)?((?:[.#](?:[\w\u0080-\uffff-]|\\(?:[0-9a-fA-F]{1,6}[ \t\n\r\f]?|[^\n0-9a-fA-F]))+|\[[^\]]*\])*)/

/** A selector scoped to the instance root: at or below it, its pseudo-classes left in place. */
function scopeSelector(selector: string, scope: string, prefix = ''): string {
  const where = `:where(${scope})`
  const lead = LEAD_COMPOUND.exec(selector)?.[0] ?? ''
  const before = prefix ? `${prefix} ` : ''
  return `${before}${where} ${selector}, ${before}${lead}${where}${selector.slice(lead.length)}`
}

function isDocumentSelector(selector: string): boolean {
  return /^(:root|html|body)$/i.test(selector.trim())
}

function walkElements(node: Tree.ParentNode, visit: (el: Element) => void) {
  const stack = [...node.childNodes]
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (!('tagName' in next)) continue
    visit(next)
    pushAll(stack, next.childNodes)
  }
}

/** `isNested` marks the root of a nested instance: it and everything below it are that component's. */
function addTokens(el: Element, tokens: Tokens) {
  tokens.tags.add(el.tagName.toLowerCase())
  for (const attr of el.attrs) {
    tokens.attrs.add(attr.name.toLowerCase())
    if (attr.name === 'class') for (const name of attr.value.split(/\s+/)) if (name) tokens.classes.add(name)
    if (attr.name === 'id') tokens.ids.add(attr.value)
  }
}

function tokensOf(root: Element, isNested: (el: Element) => boolean): Omit<SubtreeTokens, 'ancestors'> {
  const own = noTokens()
  const nested = noTokens()
  const add = addTokens
  const stack: { el: Element; inside: boolean }[] = [{ el: root, inside: false }]
  for (let next = stack.pop(); next; next = stack.pop()) {
    const inside = next.inside || (next.el !== root && isNested(next.el))
    add(next.el, inside ? nested : own)
    for (const child of next.el.childNodes) if ('tagName' in child) stack.push({ el: child, inside })
  }
  return { own, nested }
}

const isInstanceRoot = (el: Element) => el.attrs.some((attr) => attr.name === DOOP_ATTR.instance)

function mainTokens(root: Element, variantAttrs: string[]): SubtreeTokens {
  const tokens = tokensOf(root, isInstanceRoot)
  for (const name of variantAttrs) tokens.own.attrs.add(name)
  return { ...tokens, ancestors: ancestorsOf(root) }
}

/** Each element the main sits in, nearest first: what an ancestor compound may name. */
function ancestorsOf(root: Element): Element[] {
  const chain: Element[] = []
  for (let node = root.parentNode; node && 'tagName' in node; node = node.parentNode) chain.push(node)
  return chain
}

function anchored(selector: string, own: Tokens, rootTag: string): boolean {
  return compoundsOf(selector).some(({ wanted }) => {
    if ([...wanted.classes].some((name) => own.classes.has(name))) return true
    if ([...wanted.ids].some((id) => own.ids.has(id))) return true
    return wanted.tags.has(rootTag) && wanted.attrs.size > 0 && wanted.classes.size === 0
  })
}

/** Of the selectors `unmatchedSelectors` names for a main, the ones `extractComponentCss` keeps
 *  anyway when they were written for the component (anchored to it) and the ones it leaves out. */
export function sortUnmatched(
  selectors: string[],
  root: Element,
  variantAttrs: string[] = [],
): { kept: string[]; dropped: string[] } {
  const { own } = mainTokens(root, variantAttrs)
  const kept = selectors.filter((selector) => anchored(selector, own, root.tagName))
  return { kept, dropped: selectors.filter((selector) => !kept.includes(selector)) }
}

export function unmatchedSelectors(sheet: string, root: Element, variantAttrs: string[] = []): string[] {
  const tokens = mainTokens(root, variantAttrs)
  const unmatched: string[] = []
  const visit = (list: CssNode[]) => {
    for (const node of list) {
      if (node.kind === 'group') visit(node.nodes)
      if (node.kind !== 'rule') continue
      for (const selector of selectorsOf(node.selector)) {
        if (selector && !isDocumentSelector(selector) && !relevantSelector(selector, tokens)) unmatched.push(selector)
      }
    }
  }
  visit(parseCss(sheet))
  return [...new Set(unmatched)]
}

/** The CSS written for each component whose main is in this frame: its `data-doop-component-source`
 *  block, by component id. */
export function componentSourceCss(html: string): Map<string, string> {
  const sources = new Map<string, string[]>()
  /* most frames hold no main made from css: no second parse for them */
  if (!html.includes(DOOP_ATTR.componentSource)) return new Map()
  walkElements(parse(html), (el) => {
    if (el.tagName !== 'style') return
    const id = el.attrs.find((attr) => attr.name === DOOP_ATTR.componentSource)?.value
    const text = el.childNodes[0]
    if (id) sources.set(id, [...(sources.get(id) ?? []), text && 'value' in text ? text.value : ''])
  })
  /* the walk runs last-to-first: back in document order, each block on its own lines */
  return new Map([...sources].map(([id, blocks]) => [id, blocks.reverse().join('\n')]))
}

const usedFonts = (css: string) =>
  new Set(
    [...css.matchAll(/font(?:-family)?\s*:([^;}]+)/gi)].flatMap((match) =>
      match[1]!.split(',').map((name) => name.replace(/["']/g, '').trim().toLowerCase()),
    ),
  )

function cssVarsIn(text: string): string[] {
  return [...text.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]!)
}

/* blocks the server writes into every frame after the components pass: not a design's own rules,
   and reading them back would freeze a token's value into a component and bump it on the next save */
/* a component's source block is that component's own CSS (`componentSourceCss`), not the page's */
const MANAGED_STYLE_ATTRS = new Set<string>([
  DOOP_ATTR.componentCss,
  DOOP_ATTR.detachedCss,
  DOOP_ATTR.tokens,
  DOOP_ATTR.fonts,
  DOOP_ATTR.componentSource,
])

/** Everything in a frame's own stylesheets (never another component's copy, nor a managed block). */
export function frameStylesheets(html: string): string {
  const doc = parse(html)
  const parts: string[] = []
  walkElements(doc, (el) => {
    if (el.tagName !== 'style') return
    if (el.attrs.some((attr) => MANAGED_STYLE_ATTRS.has(attr.name))) return
    const text = el.childNodes[0]
    if (text && 'value' in text) parts.push(text.value)
  })
  /* the walk runs last-to-first: put the sheets back in cascade order */
  return parts.reverse().join('\n')
}

/** Font and framework tags from a frame's head: a design can rely on them without any rule saying so.
 *  What another component brought, and the hosted-font link the server keeps, are not the design's own. */
export function frameHeadTags(html: string): string[] {
  const doc = parse(html)
  const tags: string[] = []
  walkElements(doc, (el) => {
    if (el.attrs.some((attr) => attr.name === DOOP_ATTR.componentHead || attr.name === DOOP_ATTR.webfonts)) return
    const attrOf = (name: string) => el.attrs.find((attr) => attr.name === name)?.value
    if (el.tagName === 'link' && attrOf('rel')?.toLowerCase() === 'stylesheet' && attrOf('href'))
      tags.push(serializeOuter(el))
    if (el.tagName === 'script' && /tailwindcss/i.test(attrOf('src') ?? '')) tags.push(serializeOuter(el))
  })
  return tags.reverse()
}

export interface ExtractedCss {
  /** ready for the head of a frame using the component */
  css: string
  /** the same rules unscoped: what a regenerated main's own stylesheet holds */
  rawCss: string
}

/** Instances may carry variant attributes absent from the main. */
export function extractComponentCss(
  sheet: string,
  root: Element,
  componentId: string,
  variantAttrs: string[] = [],
  own?: string,
): ExtractedCss {
  const scope = `[${DOOP_ATTR.instance}="${componentId}"]`
  const tokens = mainTokens(root, variantAttrs)
  const pageNodes = parseCss(sheet)
  const ownNodes = own === undefined ? [] : parseCss(own)
  /* document rules, @keyframes and @font-face are read from both */
  const nodes = [...pageNodes, ...ownNodes]
  const customProps = new Map<string, string>()
  const inherited: string[] = []

  const collectDocumentRules = (list: CssNode[]) => {
    for (const node of list) {
      if (node.kind !== 'rule' || !selectorsOf(node.selector).some(isDocumentSelector)) continue
      for (const { name, value } of node.declarations) {
        if (name.startsWith('--')) customProps.set(name, value)
        else if (INHERITED.has(name.toLowerCase())) inherited.push(`${name}: ${value}`)
      }
    }
  }
  collectDocumentRules(nodes)

  /* Keep component-specific rules for future states. Scoping prevents them from affecting unrelated elements. */
  const keptRules = (list: CssNode[], write: (relevant: Kept) => string, trusted: boolean): string[] =>
    list.flatMap((node) => {
      if (node.kind === 'group') {
        const inner = keptRules(node.nodes, write, trusted)
        return inner.length ? [`${node.prelude} {\n${inner.join('\n')}\n}`] : []
      }
      if (node.kind === 'atomic') return []
      const selectors = selectorsOf(node.selector).flatMap((selector) => {
        if (isDocumentSelector(selector)) return []
        const relevant: Kept | null =
          relevantSelector(selector, tokens) ??
          (trusted && anchored(selector, tokens.own, root.tagName)
            ? { selector: selector.trim(), prefix: '', subject: true }
            : null)
        return relevant ? [write(relevant)] : []
      })
      return selectors.length ? [`${selectors.join(', ')} {${node.body}}`] : []
    })
  const scoped = (kept: Kept) =>
    kept.subject ? scopeSubject(kept.selector, scope) : scopeSelector(kept.selector, scope, kept.prefix)
  const raw = ({ selector, prefix }: Kept) => (prefix ? `${prefix} ${selector}` : selector)
  /* the page's rules first, then the component's own: the order they cascade in on the main's frame.
     A component made from a page and later given css can hold a rule twice: kept once */
  const unique = (list: string[]) => [...new Set(list)]
  const rules = unique([...keptRules(pageNodes, scoped, false), ...keptRules(ownNodes, scoped, true)])
  const rawRules = unique([...keptRules(pageNodes, raw, false), ...keptRules(ownNodes, raw, true)])
  const ruleText = rules.join('\n')

  /* inherited and custom properties land on the instance root, so its text
     looks the same wherever it is placed */
  const rootStyle = [...new Set(inherited)]
  /* the main's own style attributes travel with its markup, so what they name has to come along too */
  const inlineStyle = serializedAttrs(root)
  const wanted = new Set<string>()
  const queue = cssVarsIn(`${ruleText} ${rootStyle.join(';')} ${inlineStyle}`)
  for (let name = queue.pop(); name; name = queue.pop()) {
    if (wanted.has(name)) continue
    wanted.add(name)
    queue.push(...cssVarsIn(customProps.get(name) ?? ''))
  }
  const vars = [...wanted].flatMap((name) => {
    const value = customProps.get(name)
    return value === undefined ? [] : [`${name}: ${value}`]
  })
  const rootDeclarations = [...vars, ...rootStyle]

  /* @keyframes and @font-face the kept rules name, wherever they were declared */
  const fonts = usedFonts(`${ruleText} ${rootStyle.join(';')} ${inlineStyle}`)
  const atomics: string[] = []
  const scopedAtomics: string[] = []
  const keyframes: string[] = []
  const keep = (text: string, scoped = text) => {
    atomics.push(text)
    scopedAtomics.push(scoped)
  }
  const collectAtomics = (list: CssNode[]) => {
    for (const node of list) {
      if (node.kind === 'group') collectAtomics(node.nodes)
      if (node.kind !== 'atomic') continue
      if (node.name === 'import') {
        atomics.unshift(node.text)
        scopedAtomics.unshift(node.text)
      }
      if (node.name === 'keyframes') {
        const name = node.prelude.replace(/^@\S+\s*/, '').trim()
        const named = new RegExp(`(^|[\\s,:])${name.replace(/[^\w-]/g, '\\$&')}([\\s,;}]|$)`, 'm')
        if (named.test(ruleText)) {
          /* frames share one namespace for these: another component's `pulse` must not replace this one's */
          const own = /^[\w-]+$/.test(name)
          if (own) keyframes.push(name)
          keep(
            node.text,
            own ? `${node.prelude.replace(name, ownKeyframes(name, componentId))}{${node.body}}` : node.text,
          )
        }
        /* an inline animation keeps the name it was written with: the markup is not rewritten */
        if (named.test(inlineStyle)) {
          if (!atomics.includes(node.text)) atomics.push(node.text)
          if (!scopedAtomics.includes(node.text)) scopedAtomics.push(node.text)
        }
      }
      if (node.name === 'font-face') {
        const family = /font-family\s*:\s*([^;]+)/i.exec(node.body)?.[1]?.replace(/["']/g, '').trim().toLowerCase()
        if (family && fonts.has(family)) keep(node.text)
      }
    }
  }
  collectAtomics(nodes)

  const declarations = rootDeclarations.join('; ')
  return {
    css: [
      ...scopedAtomics,
      ...(declarations ? [`:where(${scope}) {${declarations}}`] : []),
      withOwnAnimations(ruleText, keyframes, componentId),
    ]
      .filter(Boolean)
      .join('\n'),
    rawCss: [...atomics, ...(declarations ? [`:root {${declarations}}`] : []), ...rawRules].join('\n'),
  }
}

const ownKeyframes = (name: string, componentId: string) => `${name}__${componentId}`

function withOwnAnimations(css: string, names: string[], componentId: string): string {
  if (!names.length) return css
  const pattern = new RegExp(`(?<![\\w-])(${names.join('|')})(?![\\w-])`, 'g')
  return css.replace(/animation(?:-name)?\s*:[^;}]*/gi, (declaration) =>
    declaration.replace(pattern, (name) => ownKeyframes(name, componentId)),
  )
}

function serializedAttrs(root: Element): string {
  const values: string[] = []
  const stack = [root]
  for (let next = stack.pop(); next; next = stack.pop()) {
    for (const attr of next.attrs) if (attr.name === 'style') values.push(attr.value)
    for (const child of next.childNodes) if ('tagName' in child) stack.push(child)
  }
  return values.join(';')
}
