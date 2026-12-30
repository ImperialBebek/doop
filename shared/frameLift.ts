import { indexOfAscii } from './asciiSearch.ts'
import { USE_TAG, isDeleted, isHollow, type ComponentDef } from './components.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import {
  frameMap,
  mixedDocument,
  type FrameMap,
  type KeptReference,
  type MixedDocument,
  type ReferenceSpan,
} from './frameMap.ts'
import { restingReferences, type RestOptions, type RestingReferences } from './frameRest.ts'
import type { SourceHtml } from './frameHtml.ts'
import { wakingHtml, type WakeNotify, type WakeReport, type WakeTrace } from './frameWake.ts'

/**
 * A frame's view and source, converted with the map between them (shared/frameMap.ts) kept.
 * The converters are shared/frameRest.ts and shared/frameWake.ts: nothing here decides what an
 * instance becomes, only how much of a document has to be asked about.
 */

/** A whole view converted to its source, and its map when it has one. */
export function restingMap(
  view: string,
  defs: readonly ComponentDef[],
  options: RestOptions = {},
): { source: SourceHtml; map?: FrameMap } {
  const { source, edits, used, exact } = restingReferences(view, defs, options)
  return { source, map: keptMap(source, view, mergedSpans([], edits) ?? [], used, exact) }
}

/** `frameMap`, unless a definition is one whose instances rest written out: a deleted one, or
 *  one that lost its markup. */
function keptMap(
  source: string,
  view: string,
  spans: readonly ReferenceSpan[],
  defs: readonly ComponentDef[],
  exact: boolean,
) {
  return defs.some((def) => isDeleted(def) || isHollow(def)) ? undefined : frameMap(source, view, spans, defs, exact)
}

/** A stored source rendered, and its map when it has one. */
export function wakingMap(
  source: string,
  defs: readonly ComponentDef[],
  where: string,
  report: WakeReport = { lost: 0, revived: [] },
  notify?: WakeNotify,
): { view: string; map?: FrameMap } {
  const trace: WakeTrace = { spans: [], used: new Set() }
  const view = wakingHtml(source, defs, where, report, notify, { trace })
  const whole = !report.lost && !report.revived.length && !report.upgraded && report.leftBehind === undefined
  return { view, map: whole ? tracedMap(source, view, trace) : undefined }
}

/** The map of a view rendered with this trace, for a read that did nothing but write the
 *  references of its source out: none was lost or rendered from a kept revision, and no
 *  instance stored written out was brought up to date. */
export function tracedMap(source: string, view: string, { spans, used, madeUp }: WakeTrace): FrameMap | undefined {
  return keptMap(source, view, spans, [...used], !madeUp)
}

export interface MoveOptions extends RestOptions {
  /** the most text to parse for it: more is work for a worker, which converts the whole view */
  maxParse?: number
}

/** The map of `view`, a changed version of the view `map` describes: its source is the one
 *  converting all of it gives. Undefined where only that can tell. */
export function moveFrameMap(
  map: FrameMap,
  view: string,
  defs: readonly ComponentDef[],
  { maxParse = Infinity, ...options }: MoveOptions = {},
): FrameMap | undefined {
  if (!rendersFrom(map, defs, options)) return undefined
  if (view === map.view) return map
  const mixed = mixedDocument(map, view, undefined, maxParse)
  if (!mixed) return undefined
  return liftMixed(map, view, mixed, defs, { maxParse, ...options })
}

/** The map of `view`, given what of it still stands for the references it had. */
export function liftMixed(
  map: Pick<FrameMap, 'defs' | 'exact'>,
  view: string,
  { html, kept }: MixedDocument,
  defs: readonly ComponentDef[],
  { maxParse = Infinity, ...options }: MoveOptions = {},
): FrameMap | undefined {
  /* a placeholder, or a reference nothing has rendered: only the whole conversion reads those */
  if (!holdsOnly(html, kept)) return undefined
  const holdsInstance = html.includes(DOOP_ATTR.instance)
  /* a marker in capitals, which the whole conversion reads for the others beside it */
  if (!holdsInstance && indexOfAscii(html, DOOP_ATTR.instance) !== -1) return undefined
  if (holdsInstance && html.length > maxParse) return undefined
  const resting: RestingReferences = holdsInstance
    ? restingReferences(html, defs, options)
    : { source: html as SourceHtml, edits: [], used: [], exact: true }
  const spans = mergedSpans(kept, resting.edits)
  if (!spans) return undefined
  const used = resting.used.length ? [...new Set([...map.defs, ...resting.used])] : map.defs
  return keptMap(resting.source, view, spans, used, map.exact && resting.exact)
}

/** A mapped frame with some of its references replaced, each with what it now renders:
 *  `changes` by the reference as it was. Undefined unless every one of them stands in the frame
 *  once, showing `shown`. */
export function replaceReferences(
  map: FrameMap,
  changes: ReadonlyMap<string, { after: string; shown: string; shows: string }>,
  defs: Iterable<ComponentDef>,
): FrameMap | undefined {
  /* read once: a map may put either together when asked for it */
  const { source: before, view: shown } = map
  const source: string[] = []
  const view: string[] = []
  const spans: ReferenceSpan[] = []
  const found = new Set<string>()
  let [length, viewLength, cursor, viewCursor] = [0, 0, 0, 0]
  for (const span of map.spans) {
    const reference = before.slice(span.start, span.end)
    const change = changes.get(reference)
    if (change) {
      if (found.has(reference) || shown.slice(span.viewStart, span.viewEnd) !== change.shown) return undefined
      found.add(reference)
    }
    const gap = before.slice(cursor, span.start)
    const [now, shows] = change
      ? [change.after, change.shows]
      : [reference, shown.slice(viewCursor + gap.length, span.viewEnd)]
    source.push(gap, now)
    view.push(gap, shows)
    const start = length + gap.length
    const viewStart = viewLength + gap.length
    length = start + now.length
    viewLength = viewStart + shows.length
    spans.push({ start, end: length, viewStart, viewEnd: viewLength })
    cursor = span.end
    viewCursor = span.viewEnd
  }
  if (found.size !== changes.size) return undefined
  source.push(before.slice(cursor))
  view.push(shown.slice(viewCursor))
  const used = [...new Set([...map.defs, ...defs])]
  return keptMap(source.join(''), view.join(''), spans, used, map.exact)
}

/** Are the kept references the only ones in this document, and no placeholder in it? */
function holdsOnly(html: string, kept: readonly KeptReference[]): boolean {
  if (html.includes(DOOP_ATTR.lostUse)) return false
  let cursor = 0
  for (const { span, start } of kept) {
    if (html.slice(cursor, start).includes(`<${USE_TAG}`)) return false
    cursor = start + span.end - span.start
  }
  return !html.slice(cursor).includes(`<${USE_TAG}`)
}

/** The references that stayed and the ones put in between them, in order, each where it stands
 *  once all are in. Undefined when an instance that became one held some that had stayed. */
function mergedSpans(kept: readonly KeptReference[], edits: RestingReferences['edits']): ReferenceSpan[] | undefined {
  const spans: ReferenceSpan[] = []
  /* how much further on the text is in the source, and in the view, than in the mixed document */
  let shift = 0
  let ahead = 0
  let next = 0
  let cursor = 0
  const put = (until: number) => {
    for (let edit = edits[next]; edit && edit.start < until; edit = edits[++next]) {
      if (edit.end > until || edit.start < cursor) return false
      const start = edit.start + shift
      shift += edit.text.length - (edit.end - edit.start)
      spans.push({
        start,
        end: start + edit.text.length,
        viewStart: edit.start + ahead,
        viewEnd: edit.end + ahead,
      })
    }
    return true
  }
  for (const { span, start } of kept) {
    if (!put(start)) return undefined
    const length = span.end - span.start
    const viewStart = start + ahead
    const viewEnd = viewStart + span.viewEnd - span.viewStart
    spans.push({ start: start + shift, end: start + shift + length, viewStart, viewEnd })
    cursor = start + length
    ahead = viewEnd - cursor
  }
  return put(Infinity) ? spans : undefined
}

/** Is every definition the view was rendered from still what the canvas has (and, for a
 *  writer, in the database)? */
export function rendersFrom(map: FrameMap, defs: readonly ComponentDef[], { stored }: RestOptions = {}): boolean {
  const held = new Set(defs)
  return map.defs.every((def) => held.has(def) && (!stored || stored(def)))
}
