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
  instanceMarkup,
  type EngineContext,
} from './componentEngine.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

/**
 * Store an instance as a reference only if expanding it preserves the reconciled markup. Keep the full instance
 * when its definition is unavailable or its state cannot round-trip.
 */

export interface RestOptions {
  /** Referencing an uncommitted definition could leave the frame unreadable after a restart. */
  stored?: (def: ComponentDef) => boolean
  /** Inspect the same tree before reducing outer instances. A refusal leaves the HTML intact. */
  accept?: (doc: Tree.Document) => boolean
}

const MAX_KEPT_REFERENCES = 50_000
/* A cached null means keep the full markup. */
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
  return { ...contextOfDefs(() => defs), enumValues: 'stored', lost: () => UNRENDERED }
}

/* never equal to anything a component renders */
const UNRENDERED = '\u0000unrendered\u0000'

/** Check nested dependencies too before restoring a placeholder to a live reference. */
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

/** Slot content and overrides can introduce dependencies outside the template. */
function renderedFrom(text: string, defs: readonly ComponentDef[], options: RestOptions): ComponentDef[] | undefined {
  const ids = new Set<string>()
  for (const match of text.matchAll(INSTANCE_IDS)) if (match[1]) ids.add(match[1])
  const closure = componentClosure([...ids], defs)
  return options.stored && !closure.every(options.stored) ? undefined : closure
}

/**
 * Preserve text outside converted instances byte for byte. Store a lost reference's original text so it can
 * recover.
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
    const reference = instanceMarkup(def.id, state, def, part, true)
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
