import { USE_TAG, type ComponentDef } from './components.ts'
import { indexOfAscii } from './asciiSearch.ts'
import { sharedEnd, sharedStart } from './commonEnds.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import type { SourceHtml } from './frameHtml.ts'
import { htmlTokens } from './htmlTokens.ts'

/** Outside expanded references, the source and view share identical text. */
export interface ReferenceSpan {
  start: number
  end: number
  viewStart: number
  viewEnd: number
}

/** The two documents alone: what a browser knows of a frame it was sent. */
export interface MappedText {
  source: string
  view: string
  /** in document order */
  spans: readonly ReferenceSpan[]
}

export interface FrameMap<Def = ComponentDef> extends MappedText {
  /** put together from the view when asked for: a map holds no more than the references */
  readonly source: SourceHtml
  /** every definition the view was rendered from, as it was: a changed one is another object */
  defs: readonly Def[]
  /** the source written out is the view to the character. Not so for a view holding markup a
   *  parser puts right (an attribute given twice): its reference renders it put right */
  exact: boolean
  /** of the view (`viewDigest`), where the worker that rendered it worked it out */
  digest?: string
}

const CLOSE = `</${USE_TAG}>`

/** Fall back to whole-document conversion for unresolved, unclosed or already expanded instances. */
export function frameMap<Def>(
  source: string,
  view: string,
  spans: readonly ReferenceSpan[],
  defs: readonly Def[],
  exact: boolean,
): FrameMap<Def> | undefined {
  if (!spans.length || indexOfAscii(source, DOOP_ATTR.instance) !== -1 || source.includes(DOOP_ATTR.lostUse))
    return undefined
  if (view.includes(DOOP_ATTR.lostUse) || indexOfAscii(view, `<${USE_TAG}`) !== -1) return undefined
  if (!spans.every((span) => source.startsWith(CLOSE, span.end - CLOSE.length))) return undefined
  return mapOf(source, view, spans, defs, exact)
}

function mapOf<Def>(
  source: string,
  view: string,
  spans: readonly ReferenceSpan[],
  defs: readonly Def[],
  exact: boolean,
): FrameMap<Def> {
  return mapWith(referencesOf(source, spans), view, spans, defs, exact)
}

/** A map's references, one after another: a copy, since a piece cut from a string keeps all of
 *  that string in memory. */
function referencesOf(source: string, spans: readonly ReferenceSpan[]): string {
  return structuredClone(spans.map(({ start, end }) => source.slice(start, end)).join(''))
}

/* apart from `mapOf`, whose source the getter would hold on to */
function mapWith<Def>(
  references: string,
  view: string,
  spans: readonly ReferenceSpan[],
  defs: readonly Def[],
  exact: boolean,
): FrameMap<Def> {
  return {
    view,
    spans,
    defs,
    exact,
    get source() {
      const parts: string[] = []
      let cursor = 0
      let taken = 0
      for (const { start, end, viewStart, viewEnd } of spans) {
        parts.push(view.slice(cursor, viewStart), references.slice(taken, taken + end - start))
        taken += end - start
        cursor = viewEnd
      }
      parts.push(view.slice(cursor))
      return parts.join('') as SourceHtml
    },
  }
}

/** The same map holding its source instead of its view, which is a hundred times the source where
 *  components are large: `view` writes it out again whenever it is asked for. */
export function compactMap<Def>(
  { source, spans, defs, exact, digest }: FrameMap<Def>,
  view: () => string,
): FrameMap<Def> {
  return {
    source,
    spans,
    defs,
    exact,
    digest,
    get view() {
      return view()
    },
  }
}

/** A map as one thread hands it to another: the documents go beside it, and the definitions as
 *  their places in the list both threads have, since a copy of one is another object. */
export interface PackedMap {
  spans: Uint32Array
  defs: number[]
  exact: boolean
  digest?: string
}

/** Undefined for a map rendered from a definition that is not in the list. */
export function packMap<Def>({ spans, defs, exact }: FrameMap<Def>, list: readonly Def[]): PackedMap | undefined {
  const places = defs.map((def) => list.indexOf(def))
  if (places.includes(-1)) return undefined
  const flat = spans.flatMap(({ start, end, viewStart, viewEnd }) => [start, end, viewStart, viewEnd])
  return { spans: Uint32Array.from(flat), defs: places, exact }
}

export function unpackMap<Def>(source: string, view: string, packed: PackedMap, list: readonly Def[]): FrameMap<Def> {
  const spans: ReferenceSpan[] = []
  for (let at = 0; at < packed.spans.length; at += 4) {
    const [start = 0, end = 0, viewStart = 0, viewEnd = 0] = packed.spans.subarray(at, at + 4)
    spans.push({ start, end, viewStart, viewEnd })
  }
  const map = mapOf(
    source,
    view,
    spans,
    packed.defs.map((at) => list[at]!),
    packed.exact,
  )
  return packed.digest ? Object.assign(map, { digest: packed.digest }) : map
}

/** A reference that still stands for what it did, in a changed document. */
export interface KeptReference {
  span: ReferenceSpan
  /** where it stands in the mixed document */
  start: number
}

/** A changed document with every instance outside the changes as the reference it had. */
export interface MixedDocument {
  html: string
  kept: KeptReference[]
}

/** A frame written one way: its text, and where each of its map's references stands in it. */
export interface FrameForm {
  html: string
  places: readonly (readonly [start: number, end: number])[]
}

/** Reuse a reference only if expanding it reproduces the edited text exactly. */
export function mixedDocument(
  map: MappedText,
  next: string,
  forms: () => readonly FrameForm[] = () => [],
  maxParse = Infinity,
): MixedDocument | undefined {
  const { source, view, spans } = map
  const asView = { html: view, places: spans.map((span) => [span.viewStart, span.viewEnd] as const) }
  const asSource = { html: source, places: spans.map((span) => [span.start, span.end] as const) }
  let before: FrameForm = asView
  let standing = alignment(asView, next)
  const consider = (form: FrameForm) => {
    const found = alignment(form, next)
    if (found.length <= standing.length) return
    before = form
    standing = found
  }
  if (next.includes(`<${USE_TAG}`)) {
    if (standing.length < spans.length) consider(asSource)
    if (standing.length < spans.length) forms().forEach(consider)
  }
  const parts: string[] = []
  const kept: KeptReference[] = []
  let length = 0
  let cursor = 0
  let beforeCursor = 0
  let parsed = 0
  for (const { at, start, touched } of standing) {
    const span = spans[at]!
    const place = before.places[at]!
    const gap = next.slice(cursor, start)
    if (touched) {
      parsed += place[0] - beforeCursor + gap.length
      if (parsed > maxParse || !readsOnAs(before.html.slice(beforeCursor, place[0]), gap)) return undefined
    }
    parts.push(gap, source.slice(span.start, span.end))
    kept.push({ span, start: length + gap.length })
    length += gap.length + span.end - span.start
    beforeCursor = place[1]
    cursor = start + place[1] - place[0]
  }
  parts.push(next.slice(cursor))
  return { html: parts.join(''), kept }
}

/** A document with every reference of the map's source that stands in it, in order, written out
 *  as the map's view shows it. */
export function writtenOut({ source, view, spans }: MappedText, html: string): string {
  const places = spans.map((span) => [span.start, span.end] as const)
  const parts: string[] = []
  let cursor = 0
  for (const { at, start } of alignment({ html: source, places }, html)) {
    const span = spans[at]!
    parts.push(html.slice(cursor, start), view.slice(span.viewStart, span.viewEnd))
    cursor = start + span.end - span.start
  }
  parts.push(html.slice(cursor))
  return parts.join('')
}

interface Aligned {
  /** which of the map's references */
  at: number
  /** where the same text stands in the changed document */
  start: number
  /** the text since the reference before it may not be what it was */
  touched: boolean
}

/* how far on a reference is looked for where it is not in place, and how many in a row may be
   missing before the rest are taken as changed: bounds on the work, never on what is right */
const SEARCH = 64 * 1024
const MAX_MISSES = 64

/** Each reference whose text is in both documents, in order. What comes before the first change
 *  and after the last is found by comparing; what is between, one reference at a time. */
function alignment({ html, places }: FrameForm, next: string): Aligned[] {
  const same = sharedStart(html, next)
  const shared = sharedEnd(html, next, Math.min(html.length, next.length) - same)
  const standing: Aligned[] = []
  const grown = next.length - html.length
  let at = 0
  let cursor = 0
  for (; at < places.length && places[at]![1] <= same; at++) {
    const [start, end] = places[at]!
    standing.push({ at, start, touched: false })
    cursor = end
  }
  let tail = places.length
  while (tail > at && places[tail - 1]![0] >= html.length - shared) tail--
  const changedEnd = tail < places.length ? places[tail]![0] + grown : next.length
  for (let misses = 0; at < tail && misses < MAX_MISSES; at++) {
    const [start, end] = places[at]!
    const window = next.slice(cursor, Math.min(changedEnd, cursor + SEARCH + end - start))
    const found = window.indexOf(html.slice(start, end))
    if (found === -1) {
      misses++
      continue
    }
    misses = 0
    standing.push({ at, start: cursor + found, touched: true })
    cursor += found + end - start
  }
  for (let on = tail; on < places.length; on++)
    standing.push({ at: on, start: places[on]![0] + grown, touched: on === tail })
  return standing
}

/* elements the parser opens again in whatever follows, when one around them closes first; and
   the two whose missing end tag takes in the references after them */
const CARRIED = new Set([
  'a',
  'b',
  'big',
  'code',
  'em',
  'font',
  'i',
  'nobr',
  's',
  'small',
  'strike',
  'strong',
  'tt',
  'u',
  'template',
  USE_TAG,
])

/** Is what follows a piece of a document read the same after `next` as after `before`? Both
 *  start between two tags. A comment, an attribute or a script left open would take the
 *  references after it for its own text, and a `<b>` left open would be written into them. */
function readsOnAs(before: string, next: string): boolean {
  const left = leftOpen(next)
  return left !== undefined && left === leftOpen(before)
}

/** The elements (`CARRIED`) a piece of a document leaves open, and those of the text before it
 *  that it closes. Undefined when it ends inside a tag, or closes an element around one still open. */
function leftOpen(html: string): string | undefined {
  const open: string[] = []
  const closed: string[] = []
  for (const token of htmlTokens(html)) {
    if (token.kind === 'unfinished') return undefined
    if (token.kind !== 'tag') continue
    if (!token.closing) {
      if (token.name === 'plaintext') return undefined
      open.push(token.name)
      continue
    }
    const at = open.lastIndexOf(token.name)
    const inside = open.slice(at + 1)
    if (inside.some((name) => CARRIED.has(name))) return undefined
    if (at !== -1) open.length = at
    else if (CARRIED.has(token.name)) closed.push(token.name)
  }
  return [...closed.map((name) => `/${name}`), ...open.filter((name) => CARRIED.has(name))].join(' ')
}
