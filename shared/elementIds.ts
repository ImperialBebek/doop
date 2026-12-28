import { parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { elementIdOf, isElementId, newElementId } from './elementId.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

/**
 * Stamping `data-doop-id` into a frame's source. The browser hands us the
 * positional CSS path of the element someone commented on or linked to
 * (shared/elementPath.ts: `body:nth-of-type(1) > main:nth-of-type(1) > …`, or
 * `#id > …` from the nearest id); we resolve it against the stored HTML the
 * way a browser would and write the attribute into the start tag by source
 * offset, so nothing else in the document is re-serialized.
 *
 * Shared by every host that keeps a canvas's frames: each gives the stamp
 * commands (shared/frameMetaCommands.ts) its own reading and parsing of a
 * frame, and stamps by these rules. Pure, but for the
 * ids it mints (`newElementId`) where none is handed in. A stamp parses with
 * parse5 itself unless it is handed parsers (`StampOptions.parsers`): a canvas
 * actor's commands hand it the engine's, so a stamp is charged to the
 * command's parse budget. The server's stamps stay off its work budget, as
 * they always were: a stamp is a small annotation, and the boot backfill must
 * not fail for good on a frame that is merely slow to parse.
 */

/** The two parse5 entry points a stamp parses with. */
export interface StampParsers {
  parse: typeof parse
  parseFragment: typeof parseFragment
}

/** parse5's own, outside any host's work budget. */
export const PARSE5: StampParsers = { parse, parseFragment }

/** The longest positional selector there can be: browsers nest elements at most 512 deep. A longer one names nothing,
 *  as one cut off would name an element above. */
export const MAX_ELEMENT_SELECTOR_CHARS = 20_000

/** The most selectors one write stamps (`stampAll`): the boot backfill sends a frame's
 *  comments in writes of at most this many. */
export const MAX_STAMPS_PER_WRITE = 500

type Element = Tree.Element
type ParentNode = Tree.ParentNode

interface Step {
  tag: string
  nth: number
}

const STEP = /^([a-zA-Z](?:[\w\u0080-\uffff-]|\\.)*)(?::nth-of-type\((\d+)\))?$/

/** CSS.escape's output back to the identifier: `\31 abc` → `1abc`, `\.` → `.`. */
function unescapeIdent(escaped: string): string {
  return escaped.replace(/\\([0-9a-fA-F]{1,6}) ?|\\(.)/g, (_, hex: string | undefined, char: string | undefined) => {
    if (!hex) return char ?? ''
    const code = parseInt(hex, 16)
    /* past U+10FFFF is not a character: CSS maps it to U+FFFD */
    return code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code)
  })
}

function isElement(node: Tree.ChildNode): node is Element {
  return 'tagName' in node
}

function elementChildren(node: ParentNode): Element[] {
  return node.childNodes.filter(isElement)
}

function attr(el: Element, name: string): string | undefined {
  return el.attrs.find((a) => a.name === name)?.value
}

/** Every element below `node` in document order, without recursion: frame
 *  HTML is untrusted and may nest deeper than the call stack allows. */
function* walk(node: ParentNode): Generator<Element> {
  const stack: Element[] = elementChildren(node).reverse()
  for (let next = stack.pop(); next; next = stack.pop()) {
    yield next
    for (const child of elementChildren(next).reverse()) stack.push(child)
  }
}

function documentElement(doc: Tree.Document): Element | undefined {
  return elementChildren(doc).find((el) => el.tagName === 'html')
}

function findById(doc: Tree.Document, id: string): Element | undefined {
  for (const el of walk(doc)) if (attr(el, 'id') === id) return el
  return undefined
}

function findByElementId(doc: Tree.Document, id: string): Element | undefined {
  for (const el of walk(doc)) if (attr(el, DOOP_ATTR.id) === id) return el
  return undefined
}

/** Every element below `node` that carries an id: several once one was copied with its id inside a frame. */
export function elementsWithId(node: ParentNode, id: string): Element[] {
  return [...walk(node)].filter((el) => attr(el, DOOP_ATTR.id) === id)
}

function nthOfType(parent: ParentNode, step: Step): Element | undefined {
  const sameTag = elementChildren(parent).filter((el) => el.tagName.toLowerCase() === step.tag)
  return sameTag[step.nth - 1]
}

/** The child steps of a path: split on `>`, except one escaped inside an
 *  identifier (`#a\>b`, as CSS.escape writes an id that holds a `>`). */
function splitPath(selector: string): string[] {
  const steps: string[] = []
  let current = ''
  for (let i = 0; i < selector.length; i++) {
    const char = selector[i]!
    if (char === '\\' && i + 1 < selector.length) {
      current += char + selector[++i]!
    } else if (char === '>') {
      steps.push(current.trim())
      current = ''
    } else current += char
  }
  steps.push(current.trim())
  return steps
}

function walkPath(from: ParentNode | undefined, steps: string[]): Element | undefined {
  let node: ParentNode | undefined = from
  for (const raw of steps) {
    if (!node) return undefined
    const match = STEP.exec(raw)
    if (!match) return undefined
    node = nthOfType(node, { tag: unescapeIdent(match[1]!).toLowerCase(), nth: match[2] ? Number(match[2]) : 1 })
  }
  return node && 'tagName' in node ? node : undefined
}

/** The element a runtime/Layers selector names in this document, or
 *  undefined when the path does not resolve or uses a shape we do not know. */
function resolve(doc: Tree.Document, selector: string): Element | undefined {
  if (selector.length > MAX_ELEMENT_SELECTOR_CHARS) return undefined
  const trimmed = selector.trim()
  const byId = elementIdOf(trimmed)
  if (byId) return findByElementId(doc, byId)
  const steps = splitPath(trimmed)
  const first = steps[0]
  if (!first) return undefined
  if (first.startsWith('#')) return walkPath(findById(doc, unescapeIdent(first.slice(1))), steps.slice(1))
  /* elementPath stops below <html>, so a path starts at body (or head); a
     client that sends a path from inside the body still resolves */
  const html = documentElement(doc)
  const fromRoot = walkPath(html, first.toLowerCase() === 'html' ? steps.slice(1) : steps)
  if (fromRoot) return fromRoot
  const body = html ? nthOfType(html, { tag: 'body', nth: 1 }) : undefined
  return walkPath(body, steps)
}

/** The element a selector names in a parsed document, for callers that hold the tree. */
export const resolveElement = resolve

/** Does this selector say which element it means by the element's place in the document (`body > p:nth-of-type(2)`,
 *  and `p`, which is the first one)? Another one may be there once the document has changed, where an id goes on naming
 *  the one it is on. */
export function namesByPlace(selector: string): boolean {
  const trimmed = selector.trim()
  const steps = splitPath(trimmed)
  return !elementIdOf(trimmed) && !(steps.length === 1 && trimmed.startsWith('#'))
}

function parseDocument(html: string, parsers: StampParsers = PARSE5): Tree.Document {
  return parsers.parse(html, { sourceCodeLocationInfo: true })
}

/** The `data-doop-id` already on the element a selector names, if any. */
export function elementIdAt(html: string, selector: string): string | undefined {
  const el = resolve(parseDocument(html), selector)
  const id = el ? attr(el, DOOP_ATTR.id) : undefined
  return isElementId(id) ? id : undefined
}

export interface Stamped {
  /** the frame HTML with the attribute in place; unchanged when it was there already */
  html: string
  id: string
}

export interface StampOptions {
  /** the id to write, when the element has none; a fresh one by default */
  id?: string
  /** the live element's outerHTML excerpt (the runtime's probe snippet): the
   *  saved element must wear the same tag and every attribute the saved one
   *  has, or the path has drifted (a script put another element before it)
   *  and the stamp is refused rather than landing on the wrong element */
  like?: string
  /** what to parse with: parse5 itself without */
  parsers?: StampParsers
}

function textOf(node: ParentNode): string {
  let text = ''
  for (const child of node.childNodes) {
    if ('value' in child && child.nodeName === '#text') text += child.value
    else if ('childNodes' in child) text += textOf(child)
  }
  return text.replace(/\s+/g, ' ').trim()
}

/** The attributes that identify an element, keyed by their qualified name
 *  in lower case so `xlink:href` and `textLength` read the same whether the
 *  markup was parsed as SVG or as plain HTML. The runtime's own live markers
 *  (`data-v-*`) and the id being stamped are not among them. */
function identifyingAttrs(el: Element): Map<string, string> {
  const entries: Array<[string, string]> = []
  for (const a of el.attrs) {
    const name = `${a.prefix ? `${a.prefix}:` : ''}${a.name}`.toLowerCase()
    if (name !== DOOP_ATTR.id && !name.startsWith('data-v-')) entries.push([name, a.value])
  }
  return new Map(entries)
}

/** Whether the element the path found in the saved HTML is the element the
 *  live document described: the same tag, the same attributes, and the same
 *  text unless the excerpt was cut short. The excerpt is parsed in the saved
 *  element's own context, so SVG content keeps its namespace. An excerpt
 *  whose start tag was cut off, or that does not parse to an element,
 *  cannot vouch, and is taken on trust. */
function matchesSnippet(el: Element, snippet: string, { parseFragment }: StampParsers): boolean {
  const context = el.parentNode && 'tagName' in el.parentNode ? el.parentNode : null
  const live = elementChildren(context ? parseFragment(context, snippet, {}) : parseFragment(snippet))[0]
  if (!live || !snippet.includes('>')) return true
  if (live.tagName.toLowerCase() !== el.tagName.toLowerCase()) return false
  const saved = identifyingAttrs(el)
  const seen = identifyingAttrs(live)
  if (saved.size !== seen.size || [...saved].some(([name, value]) => seen.get(name) !== value)) return false
  return snippet.endsWith('...') || textOf(live) === textOf(el)
}

/** Give the element a selector names a stable id: the one it carries, or a
 *  fresh one written into its start tag. Undefined when the selector does
 *  not resolve in this HTML (the live document had drifted, or a script made
 *  the element), the element found is not the one described by `like`, the
 *  element is an implied tag with no source of its own, or the stamped
 *  markup would not resolve the id (the start tag was malformed in a way
 *  the parser forgives but the stamp cannot repair). */
export function stampElementId(html: string, selector: string, opts: StampOptions = {}): Stamped | undefined {
  const parsers = opts.parsers ?? PARSE5
  const doc = parseDocument(html, parsers)
  const el = resolve(doc, selector)
  if (!el) return undefined
  if (opts.like !== undefined && !matchesSnippet(el, opts.like, parsers)) return undefined
  const existing = attr(el, DOOP_ATTR.id)
  if (isElementId(existing)) return { html, id: existing }
  const tag = el.sourceCodeLocation?.startTag
  if (!tag) return undefined
  const id = opts.id ?? newElementId()
  /* on two elements it would name neither */
  if (findByElementId(doc, id)) return undefined
  /* The attribute goes right after the last attribute the parser saw, or
     after the tag name: an unquoted value may end in `/` (`src=/a/b/`),
     which a `/>` check would mistake for self-closing and cut into. A stale
     attribute with a malformed value is cut out by its own source range,
     however it was spelled, rather than doubled. */
  const attrs = Object.values(el.sourceCodeLocation?.attrs ?? {})
  const stale = el.sourceCodeLocation?.attrs?.[DOOP_ATTR.id]
  const insertAt = attrs.length ? Math.max(...attrs.map((a) => a.endOffset)) : tag.startOffset + 1 + el.tagName.length
  let open = html.slice(tag.startOffset, insertAt) + ` ${DOOP_ATTR.id}="${id}"` + html.slice(insertAt, tag.endOffset)
  if (stale) {
    const from = stale.startOffset - tag.startOffset
    const to = stale.endOffset - tag.startOffset
    open = open.slice(0, from).replace(/\s+$/, '') + open.slice(to)
  }
  const next = html.slice(0, tag.startOffset) + open + html.slice(tag.endOffset)
  return hasElementId(next, id, parsers) ? { html: next, id } : undefined
}

/** One element to make addressable: a selector that names it, and the options of its stamp. */
export type StampRequest = Pick<StampOptions, 'id' | 'like'> & { selector: string }

/** `stampElementId`, with the document only where the id was written into it. */
export function stampOne(
  html: string,
  { selector, ...options }: StampRequest,
  parsers?: StampParsers,
): { id: string; html?: string } | undefined {
  const stamped = stampElementId(html, selector, { ...options, parsers })
  return stamped && { id: stamped.id, html: stamped.html === html ? undefined : stamped.html }
}

/** Whether a stamped element is still in the HTML. */
export function hasElementId(html: string, id: string, parsers: StampParsers = PARSE5): boolean {
  /* by the parsed attribute, whatever its quoting or case in the source */
  return findByElementId(parseDocument(html, parsers), id) !== undefined
}

/** One selector's outcome in `stampAll`: its id, `lost` where the path does not resolve, or
 *  the error that stopped it. */
export type StampOutcome = { id: string } | { lost: true } | { error: unknown }

/** Every selector stamped into one document in order, each stamp made into the HTML the one
 *  before it left: the HTML at the end, where any was written into it, and each selector's
 *  outcome. `ids`: the id to write for each selector whose element has none (the writer mints
 *  them), fresh ones without. */
export function stampAll(
  html: string,
  selectors: readonly string[],
  ids?: readonly string[],
  parsers?: StampParsers,
): { html?: string; stamps: StampOutcome[] } {
  let current = html
  const stamps = selectors.map((selector, at): StampOutcome => {
    try {
      const result = stampElementId(current, selector, { id: ids?.[at], parsers })
      if (!result) return { lost: true }
      current = result.html
      return { id: result.id }
    } catch (error) {
      return { error }
    }
  })
  return { html: current === html ? undefined : current, stamps }
}
