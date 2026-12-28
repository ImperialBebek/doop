import type { SourceHtml } from './frameHtml.ts'
import { createHash } from 'node:crypto'
import { serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { HostFault, USE_TAG, isDeleted, isHollow, type ComponentDef } from './components.ts'
import { isElementId, withoutIdStream } from './elementId.ts'
import { componentClosure } from './frameCompose.ts'
import {
  UnrenderableUse,
  attrOf,
  contextOfDefs,
  expandUses,
  findMarked,
  holdsHollow,
  parseHtml,
  reconcileInstance,
  renderInstance,
  reviveLostUses,
  setAttr,
  splice,
  useMarkup,
  type EngineContext,
} from './componentEngine.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

/**
 * A frame at rest and a frame awake. In memory and on the wire a frame's HTML is
 * its rendered source: every component instance written out in full, which is what
 * the room, comments, element ids, exports and the engine read. At rest (the
 * `frames.html` and `frame_versions.html` columns) an instance is a reference,
 * `<doop-use component="<id>" id="…" …>` with its props, overrides and slot content,
 * and is rendered from its component when the frame is read. So a change to a
 * component's markup rewrites no frame: a frame on a page nobody has open is
 * rendered at the component's current markup when the page is next read.
 *
 *  - `restingHtml`: rendered → at rest. An instance becomes a reference only when
 *    the reference, expanded right now, gives exactly the markup the write pipeline
 *    would hold for it (its edits reconciled into overrides, rendered at the current
 *    revision). Anything else stays written out: an instance of a component that is
 *    unknown, deleted, hollow or not yet stored, one that cannot render, one without
 *    an element id, one whose state does not survive the short form.
 *  - `wakingHtml`: at rest → rendered. A reference whose component cannot render
 *    is never dropped: a hollow definition falls back to its newest kept revision
 *    that has markup, and failing that the reference stays in the frame as a visible
 *    placeholder that keeps its text (`lostUsePlaceholder`), which the next save
 *    stores as the reference again. Instances stored written out (every frame from
 *    before this, and the ones kept back above) are brought up to their component's
 *    current revision, as the propagation queue used to do by rewriting them.
 *
 * Both read a mix of the two forms.
 * A canvas on an actor keeps its frames' HTML there in the same two forms: the server
 * writes it at rest and reads it awake (server/canvas/actor/actorFrames.ts), and a browser, which
 * writes to the actor directly, writes it rendered.
 */

export interface RestOptions {
  /** is this definition in the database as it stands? A reference to one that is not
   *  (its write still queued, or failed) would have nothing to render from after a
   *  restart, so its instances stay written out. Every definition, without it. */
  stored?: (def: ComponentDef) => boolean
  /** Inspect the same tree before reducing outer instances. A refusal leaves the HTML intact. */
  accept?: (doc: Tree.Document) => boolean
}

/* What an instance's markup becomes at rest: its reference, or null to leave it written
   out. Kept by a hash of the markup, where it stands and the state of every definition it
   renders from, so a frame saved again pays only for the instances that changed. */
const MAX_KEPT_REFERENCES = 50_000
const references = new Map<string, Reference | null>()

interface Reference {
  text: string
  /** it renders the very text it stands for, not that text as a parser puts it right */
  exact: boolean
}

function remember(key: string, reference: Reference | null) {
  references.set(key, reference)
  if (references.size <= MAX_KEPT_REFERENCES) return
  for (const oldest of references.keys()) {
    references.delete(oldest)
    if (references.size <= MAX_KEPT_REFERENCES * 0.9) break
  }
}

/** For a test or a benchmark that measures the work itself. */
export function forgetKeptReferences() {
  references.clear()
}

/** A context that renders or refuses: nothing is left out of what it renders. */
function strictContext(defs: readonly ComponentDef[]): EngineContext {
  return { ...contextOfDefs(() => defs), lost: () => UNRENDERED }
}

/* never equal to anything a component renders */
const UNRENDERED = '\u0000unrendered\u0000'

/** Can this reference be rendered whole from these definitions, everything its template
 *  nests included? A placeholder is only made a reference again for a write once it can: a
 *  write renders what it can and records what is missing as hidden, which would outlive the
 *  repair of the definition. */
export function rendersWhole(use: string, defs: readonly ComponentDef[]): boolean {
  try {
    return !expandUses(use, strictContext(defs), [], 0, { final: true }).includes(UNRENDERED)
  } catch (error) {
    if (error instanceof HostFault) throw error
    return false
  }
}

/* A definition is replaced, never changed in place (store.saveComponent), so the object is
   the state: each gets a number of its own the first time it is seen here. */
const serials = new WeakMap<ComponentDef, number>()
let nextSerial = 1

/** A number of its own for this state of a definition (the object: see above). */
export function definitionSerial(def: ComponentDef): number {
  return serialOf(def)
}

function serialOf(def: ComponentDef): number {
  let serial = serials.get(def)
  if (serial === undefined) serials.set(def, (serial = nextSerial++))
  return serial
}

/* every instance marker in a piece of markup: the instance itself, and the ones nested in it */
const INSTANCE_IDS = new RegExp(`\\s${DOOP_ATTR.instance}="([^"]+)"`, 'g')

/** Everything this instance's markup renders from: its own component, the ones its template
 *  nests, and the ones placed in its slots and overrides, which its reference names too.
 *  Undefined when a definition it needs is not in the database yet: a reference is only as
 *  good as the rows it renders from after a restart. */
function renderedFrom(text: string, defs: readonly ComponentDef[], options: RestOptions): ComponentDef[] | undefined {
  const ids = new Set<string>()
  for (const match of text.matchAll(INSTANCE_IDS)) if (match[1]) ids.add(match[1])
  const closure = componentClosure([...ids], defs)
  return options.stored && !closure.every(options.stored) ? undefined : closure
}

/**
 * The HTML a frame is stored as: each outermost instance as its reference, where that
 * is lossless (see the top of this file), the rest of the document byte for byte. A
 * placeholder for a reference that could not be rendered is stored as that reference.
 * It draws nothing from an open id stream (shared/elementId.ts `withoutIdStream`): the server
 * works it out when it saves a row, outside any command, a canvas actor while one runs, and
 * what it draws is no part of what it answers.
 */
export function restingHtml(html: string, defs: readonly ComponentDef[], options: RestOptions = {}): SourceHtml {
  return restingReferences(html, defs, options).source
}

/** A document at rest, with what was put into it: for whoever keeps where the references
 *  stand (shared/frameMap.ts). */
export interface RestingReferences {
  source: SourceHtml
  /** the instances that became references: their ranges in the rendered document, in order */
  edits: { start: number; end: number; text: string }[]
  /** every definition those references render from */
  used: ComponentDef[]
  /** each reference renders the very text it was put in for */
  exact: boolean
}

/** `restingHtml`, with where each reference went. */
export function restingReferences(
  html: string,
  defs: readonly ComponentDef[],
  options: RestOptions = {},
): RestingReferences {
  return withoutIdStream(() => restingNow(html, defs, options))
}

function restingNow(html: string, defs: readonly ComponentDef[], options: RestOptions): RestingReferences {
  const asIs = (text: string): RestingReferences => ({ source: text as SourceHtml, edits: [], used: [], exact: true })
  if (!html.includes(DOOP_ATTR.instance)) return asIs(reviveLostUses(html))
  const ctx = contextOfDefs(() => defs)
  const strict = strictContext(defs)
  const edits: RestingReferences['edits'] = []
  const used = new Set<ComponentDef>()
  let exact = true
  const doc = options.accept && parseHtml(html, { sourceCodeLocationInfo: true })
  if (doc && !options.accept!(doc)) return asIs(html)
  for (const found of findMarked(doc ?? html, DOOP_ATTR.instance)) {
    const id = attrOf(found.el, DOOP_ATTR.instance) ?? ''
    const def = defs.find((candidate) => candidate.id === id)
    if (!def || isDeleted(def) || isHollow(def)) continue
    const text = html.slice(found.start, found.end)
    const closure = renderedFrom(text, defs, options)
    if (!closure) continue
    const signature = closure.map(serialOf).join(',')
    /* where it stands: the parser reads the same markup differently inside a table */
    const parent = found.el.parentNode && 'tagName' in found.el.parentNode ? found.el.parentNode.tagName : ''
    const key = createHash('sha256').update(`${signature}\u0000${parent}\u0000${text}`).digest('base64')
    let reference = references.get(key)
    if (reference === undefined) {
      reference = referenceFor(found.el, text, def, ctx, strict) ?? null
      remember(key, reference)
    }
    if (reference === null) continue
    edits.push({ start: found.start, end: found.end, text: reference.text })
    exact &&= reference.exact
    for (const each of closure) used.add(each)
  }
  const source = reviveLostUses(edits.length ? splice(html, edits) : html) as SourceHtml
  return { source, edits, used: [...used], exact }
}

type InstanceElement = Parameters<typeof reconcileInstance>[0]

/** The reference for one instance, when expanding it now gives exactly what the write
 *  pipeline would hold for that instance. */
function referenceFor(
  el: InstanceElement,
  markup: string,
  def: ComponentDef,
  ctx: EngineContext,
  strict: EngineContext,
): Reference | undefined {
  /* its id is what comments and links name: one without would get a new id on every read */
  if (!isElementId(attrOf(el, DOOP_ATTR.id)) || holdsHollow(el, ctx)) return undefined
  try {
    const state = reconcileInstance(el, ctx)
    if (!state) return undefined
    const part = attrOf(el, DOOP_ATTR.part)
    const rendered = renderInstance(def, def, state.overrides, state.instanceId, {
      ctx: strict,
      stack: [],
    })
    if (!rendered) return undefined
    setAttr(rendered, DOOP_ATTR.part, part ?? null)
    const expected = serializeOuter(rendered)
    /* by id, so a rename cannot break it; with its place in a main and its element id */
    const reference = useMarkup(def.id, state, def, part, true)
    /* an instance of a deleted component placed in it (a slot, rewritten children) keeps the
       markup it has, which only the written-out form holds: read back as a reference it
       would render from whatever its own nested components had become */
    if (namesDeleted(reference, ctx)) return undefined
    if (expandUses(reference, strict, [], 0, { final: true }) !== expected) return undefined
    return { text: reference, exact: expected === markup }
  } catch (error) {
    if (error instanceof UnrenderableUse) return undefined
    throw error
  }
}

const USE_REFS = new RegExp(`<${USE_TAG}\\s+component="([^"]+)"`, 'g')

function namesDeleted(reference: string, ctx: EngineContext): boolean {
  for (const match of reference.matchAll(USE_REFS)) if (isDeleted(ctx.find(match[1] ?? ''))) return true
  return false
}
