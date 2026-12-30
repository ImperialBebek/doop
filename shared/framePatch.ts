import { USE_TAG, isDeleted, isHollow, type ComponentDef } from './components.ts'
import { attrOf, expandUses, findMarked, instanceEdits, splice, usedComponentIds } from './componentEngine.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { componentClosure, sourceOf, syncComponentHead } from './frameCompose.ts'
import { liftMixed, rendersFrom } from './frameLift.ts'
import { mixedDocument, type FrameForm, type FrameMap, type KeptReference, type MixedDocument } from './frameMap.ts'
import {
  contextFor,
  dedupeIssues,
  removedInstances,
  type FrameWriteStore,
  type LibraryAdoption,
  type PrepareOptions,
  type PreparedHtml,
} from './framePipeline.ts'
import { hostIconLinks } from './hostedIcons.ts'
import { refuseUnclosedUses } from './writeRefusal.ts'

/**
 * Keep unchanged instances as references during a whole-document save to avoid reparsing them. Fall back to full
 * preparation when reuse is unsafe.
 */

export interface PatchOptions extends PrepareOptions {
  /** the largest document to work on: past it the write is one for a worker */
  maxParse?: number
  /** the frame as its writer may have read it, where that is neither its view nor its source */
  forms?: () => readonly FrameForm[]
}

/* the attribute however it is written: any quotes or none, in capitals, with no value */
const MAIN = new RegExp(`${DOOP_ATTR.component}(?![\\w-])`, 'i')

/** `map` describes the frame as it is; `finish` is `prepareFrameDocument`'s. */
export function prepareFramePatch(
  store: FrameWriteStore,
  frameId: string,
  incoming: string,
  by: string,
  map: FrameMap,
  finish: (html: string) => string,
  { refuseUnclosed = false, maxParse = Infinity, forms }: PatchOptions = {},
): PreparedHtml | undefined {
  if (!store.leanFrames || !store.compactFrames || !rendersFrom(map, store.components())) return undefined
  if (store.components().some((def) => def.mainFrameId === frameId)) return undefined
  const mixed = mixedDocument(map, incoming, forms, maxParse)
  if (!mixed?.kept.length || mixed.html.length > maxParse) return undefined
  if (mixed.html.includes(DOOP_ATTR.lostUse) || MAIN.test(mixed.html)) return undefined

  const { source } = map
  const adoption: LibraryAdoption = { by, added: [] }
  const ctx = contextFor(store, adoption)
  store.noteWork?.()
  const expanded = betweenKept(mixed, source, (text) => expandUses(text, ctx, [], 0, { final: true }))
  if (refuseUnclosed) refuseUnclosedUses(ctx.issues)
  const taken = idsOf(expanded.kept, source)
  const instances = findMarked(expanded.html, DOOP_ATTR.instance)
  if (!taken || instances.some(({ el, start }) => (taken.get(attrOf(el, DOOP_ATTR.id) ?? '') ?? -1) > start))
    return undefined
  const edits = instanceEdits(expanded.html, ctx, { uniqueIds: true, instances, taken: new Set(taken.keys()) })
  // Only the whole write can check a retired value against the instance it came from.
  if (ctx.issues.some((issue) => issue.code === 'invalid_prop_value')) return undefined
  const rendered = realigned(splice(expanded.html, edits), expanded.kept, source)
  if (!rendered) return undefined

  const used = componentClosure(
    [...map.defs.map((def) => def.id), ...usedComponentIds(rendered.html)],
    store.components(),
  )
  if (used.some((def) => isDeleted(def) || isHollow(def))) return undefined
  /* what a frame names, its fonts and tokens are supplied for: said after its end, for a
     reference does not show it */
  const named = namedBy(used, rendered, store.iconOrigin)
  const composed = finish(syncComponentHead(rendered.html, used) + named)
  if (!composed.endsWith(named)) return undefined
  const document = composed.slice(0, composed.length - named.length)
  const finished = realigned(sourceOf(document, store.components()), expanded.kept, source)
  if (!finished) return undefined

  const html = betweenKept(finished, map.view, (text) => text, 'view').html
  const gone = goneFrom(map, finished)
  return {
    html,
    issues: dedupeIssues([...ctx.issues, ...removedInstances(gone.before, gone.after)]),
    changed: [],
    moved: [],
    adopted: adoption.added,
    map: liftMixed(map, html, finished, store.components()),
  }
}

/** The document with the text between its kept references put through `change`, and the
 *  references as `document` has them: the source, or (`form: 'view'`) the view. */
function betweenKept(
  { html, kept }: MixedDocument,
  document: string,
  change: (text: string) => string,
  form: 'source' | 'view' = 'source',
): MixedDocument {
  const parts: string[] = []
  const placed: KeptReference[] = []
  let length = 0
  let cursor = 0
  const put = (text: string) => {
    parts.push(text)
    length += text.length
  }
  for (const { span, start } of kept) {
    put(change(html.slice(cursor, start)))
    placed.push({ span, start: length })
    put(form === 'source' ? document.slice(span.start, span.end) : document.slice(span.viewStart, span.viewEnd))
    cursor = start + span.end - span.start
  }
  put(change(html.slice(cursor)))
  return { html: parts.join(''), kept: placed }
}

/** The kept references found again in a document whose text between them was rewritten.
 *  Undefined when one is not there as it was: what was rewritten reached into it. */
function realigned(html: string, kept: readonly KeptReference[], source: string): MixedDocument | undefined {
  const found: KeptReference[] = []
  let cursor = 0
  for (const { span } of kept) {
    const start = html.indexOf(source.slice(span.start, span.end), cursor)
    if (start === -1) return undefined
    found.push({ span, start })
    cursor = start + span.end - span.start
  }
  return { html, kept: found }
}

/* as `instanceMarkup` writes one: its component, its place in a main, its id */
const REFERENCE_ID = new RegExp(`^<${USE_TAG} component="[^"]*"(?: ${DOOP_ATTR.part}="[^"]*")? id="([^"]*)"`)

/** Where each kept reference's element id stands. Undefined when one has none to go by. */
function idsOf(kept: readonly KeptReference[], source: string): Map<string, number> | undefined {
  const ids = new Map<string, number>()
  for (const { span, start } of kept) {
    const id = REFERENCE_ID.exec(source.slice(span.start, span.end))?.[1]
    if (!id) return undefined
    ids.set(id, start)
  }
  return ids
}

/** Include markup and decoded overrides behind retained references when scanning for fonts and tokens. */
function namedBy(used: readonly ComponentDef[], { html, kept }: MixedDocument, iconOrigin?: string): string {
  const templates = used.map(({ template }) => (iconOrigin ? hostIconLinks(template, iconOrigin) : template))
  const overrides = kept
    .map(({ span, start }) => html.slice(start, start + span.end - span.start))
    .filter((reference) => reference.includes('\\'))
    .map((reference) => reference.replaceAll('\\', ''))
  /* text, whatever is read before it: no tag starts in it */
  return ['', ...templates, ...overrides, ''].join('\n').replaceAll('<', '|')
}

/** The frame outside its kept references, as it was and as it is: where an instance can have gone. */
function goneFrom(map: FrameMap, finished: MixedDocument): { before: string; after: string } {
  const kept = new Set(finished.kept.map(({ span }) => span))
  const { view, spans } = map
  const before = spans.filter((span) => !kept.has(span)).map((span) => view.slice(span.viewStart, span.viewEnd))
  return { before: before.join('\n'), after: betweenKept(finished, '', (text) => text).html }
}
