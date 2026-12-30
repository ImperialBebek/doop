import { serializeOuter } from 'parse5'
import { sameMarkup, sameMarkupList } from './attrAngles.ts'
import { componentSourceCss, extractComponentCss, frameHeadTags, frameStylesheets } from './componentCss.ts'
import {
  attrOf,
  contextOfDefs,
  derivePropsAndSlots,
  expandUses,
  findMarked,
  prepareInstances,
  previousEnumValues,
  renderInstance,
  reviveLostUses,
  setAttr,
  splice,
  stampParts,
  syncComponentHead,
  templateFromMain,
  usedComponentIds,
  type EngineContext,
} from './componentEngine.ts'
import {
  MAX_COMPONENT_HISTORY,
  USE_TAG,
  findComponent,
  isDeleted,
  isHollow,
  type ComponentDef,
  type ComponentIssue,
  type ComponentProp,
} from './components.ts'
import { componentClosure, sourceOf } from './frameCompose.ts'
import type { FrameMap } from './frameMap.ts'
import { hostIconLinks } from './hostedIcons.ts'
import { refuseUnclosedUses } from './writeRefusal.ts'
import { rendersWhole } from './frameRest.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

/** Keep preparation synchronous so another write cannot intervene between reading and updating a main. */
export interface FrameWriteStore {
  readonly canvasId: string
  /** every definition the canvas has, deleted ones too, as it stands now: one saved through
   *  `saveComponent` is in the next answer. A definition is replaced, never changed in place. */
  components(): readonly ComponentDef[]
  frameHtml(frameId: string): string | undefined
  /** is this component's main in that frame? A main can live in a frame other than the one
   *  being written, and a store need not render the frame to say */
  frameHoldsMain(frameId: string, componentId: string): boolean
  /** keep this definition in place of the one with its id; an earlier state it carries in
   *  `history` that is not kept yet is a new revision */
  saveComponent(def: ComponentDef): void
  /** component stylesheets are composed in where a frame is rendered, not stored in it
   *  (`DOOP_LEAN_FRAME_STORAGE`) */
  readonly leanFrames: boolean
  /** frames are stored with their instances as references: always so on the server */
  readonly compactFrames: boolean
  /** An unresolved reference can trigger library adoption during a write. */
  missingComponent?(ref: string, adoption: LibraryAdoption, issues: ComponentIssue[]): ComponentDef | undefined
  /** this write is about to run the engine on the canvas (the server notes the canvas on
   *  the operation in progress) */
  noteWork?(): void
  readonly iconOrigin?: string
}

/** A write may take up a component its workspace library publishes, the first
 *  time something names it: `added` collects the definitions that joined the canvas. */
export interface LibraryAdoption {
  by: string
  added: ComponentDef[]
}

/** What the engine is told of a canvas: enough to read its frames. */
type ReadStore = Pick<FrameWriteStore, 'components' | 'iconOrigin' | 'missingComponent'>

export function contextFor(store: ReadStore, adoption?: LibraryAdoption, priorHtml = ''): EngineContext {
  const local = contextOfDefs(() => store.components())
  if (priorHtml.includes(DOOP_ATTR.instance)) local.enumValues = previousEnumValues(priorHtml)
  const issues = local.issues
  const hosted = <T extends { template: string }>(def: T | undefined): T | undefined =>
    def && store.iconOrigin && def.template.includes('api.iconify.design')
      ? { ...def, template: hostIconLinks(def.template, store.iconOrigin) }
      : def
  const find = (ref: string) =>
    hosted(local.find(ref) ?? (adoption && ref ? store.missingComponent?.(ref, adoption, issues) : undefined))
  return { ...local, find, atRev: (id, rev) => hosted(local.atRev(id, rev)) }
}

export function referencesComponent(html: string, id: string): boolean {
  return html.includes(` ${DOOP_ATTR.instance}="${id}"`) || html.includes(` ${DOOP_ATTR.component}="${id}"`)
}

function touchesComponents(html: string): boolean {
  return (
    html.includes(DOOP_ATTR.instance) ||
    html.includes(DOOP_ATTR.component) ||
    html.includes(DOOP_ATTR.componentCss) ||
    html.includes(DOOP_ATTR.componentHead) ||
    html.toLowerCase().includes(`<${USE_TAG}`)
  )
}

function closureOf(ids: Iterable<string>, store: FrameWriteStore): ComponentDef[] {
  return componentClosure(ids, store.components())
}

/** Would a template using these components put `id` inside itself? */
function wouldCycle(store: FrameWriteStore, id: string, template: string): boolean {
  const defs = store.components()
  const stack = [...template.matchAll(/component="([^"]+)"/g)].map((match) => match[1]!)
  const seen = new Set<string>()
  for (let ref = stack.pop(); ref; ref = stack.pop()) {
    const def = findComponent(defs, ref)
    if (!def || seen.has(def.id)) continue
    if (def.id === id) return true
    seen.add(def.id)
    for (const match of def.template.matchAll(/component="([^"]+)"/g)) stack.push(match[1]!)
  }
  return false
}

export function bumpRevision(def: ComponentDef, by: string, now = Date.now()): ComponentDef {
  const history = [
    ...def.history,
    {
      rev: def.rev,
      ...(def.renderRev !== undefined ? { renderRev: def.renderRev } : {}),
      template: def.template,
      rawCss: def.rawCss,
      head: def.head,
      props: def.props,
      savedAt: def.updatedAt,
      savedBy: def.updatedBy,
    },
  ].slice(-MAX_COMPONENT_HISTORY)
  return { ...def, history, rev: def.rev + 1, updatedAt: now, updatedBy: by }
}

/* Updating the main completes the open revision. It must not create another one. */
const openRevisions = new Set<string>()

const revisionKey = (canvasId: string, id: string) => `${canvasId}:${id}`

/** Run a main's write as part of the revision `bumpRevision` just opened for this component. */
export function withinRevision<T>(canvasId: string, id: string, write: () => T): T {
  const key = revisionKey(canvasId, id)
  openRevisions.add(key)
  try {
    return write()
  } finally {
    openRevisions.delete(key)
  }
}

/** `only`: the mains to look at, every other one left as it is (a repair of those definitions). */
function prepareMains(
  store: FrameWriteStore,
  frameId: string,
  html: string,
  by: string,
  ctx: EngineContext,
  only?: ReadonlySet<string>,
) {
  const changed: ComponentDef[] = []
  const moved: ComponentDef[] = []
  const claimed = new Set<string>()
  const edits: { start: number; end: number; text: string }[] = []
  /* each parses the whole frame, so once per call, not once per main: a frame
     holding hundreds of mains re-parsed itself hundreds of times per propagation */
  let sheetCache: string | undefined
  let headCache: string[] | undefined
  let sourceCache: Map<string, string> | undefined
  const sheet = () => (sheetCache ??= frameStylesheets(html))
  const sources = () => (sourceCache ??= componentSourceCss(html))
  /* in the URL form the frame is saved in, whatever form the main arrived in */
  const hosted = (text: string) => (store.iconOrigin ? hostIconLinks(text, store.iconOrigin) : text)
  const headTags = () => [...(headCache ??= frameHeadTags(html))]
  for (const found of findMarked(html, DOOP_ATTR.component)) {
    const id = attrOf(found.el, DOOP_ATTR.component) ?? ''
    if (only && !only.has(id)) continue
    const def = store.components().find((candidate) => candidate.id === id)
    if (!def) {
      /* pasted from a canvas that does not have this component: plain markup here */
      setAttr(found.el, DOOP_ATTR.component, null)
      edits.push({ start: found.start, end: found.end, text: serializeOuter(found.el) })
      ctx.issues.push({
        code: 'unknown_main',
        message: `a main for component ${id} was pasted here without its component, so it is plain markup`,
      })
      continue
    }
    /* frozen: the main of a deleted component is markup of this frame alone. An edit to it
       (an old client's save, a paste) changes neither the definition nor its status */
    if (isDeleted(def)) continue
    const mainElsewhere =
      def.mainFrameId !== null && def.mainFrameId !== frameId && store.frameHoldsMain(def.mainFrameId, id)
    if (claimed.has(id) || mainElsewhere || !frameId || def.source?.library) {
      /* A copied main becomes an instance. A library main belongs to its source canvas. */
      const rendered = renderInstance(def, def, {}, '', { ctx, stack: [] })
      if (rendered) edits.push({ start: found.start, end: found.end, text: serializeOuter(rendered) })
      continue
    }
    claimed.add(id)
    const stamped = stampParts(found.el)
    if (stamped) edits.push({ start: found.start, end: found.end, text: serializeOuter(found.el) })
    const template = hosted(templateFromMain(found.el, ctx))
    if (wouldCycle(store, id, template)) {
      ctx.issues.push({
        code: 'nesting_cycle',
        message: `component “${def.name}” cannot contain itself; its change was not applied to other instances`,
      })
      continue
    }
    const variants = def.props.filter((prop) => prop.type === 'enum').map((prop) => `data-${prop.name}`)
    const extracted = extractComponentCss(sheet(), found.el, id, variants, sources().get(id))
    const css = hosted(extracted.css)
    const rawCss = hosted(extracted.rawCss)
    const head = headTags()
    const { props, slots } = derivePropsAndSlots(template, def.props)
    const same =
      /* Rehosting icons and escaping attribute values can change bytes without changing markup. */
      sameMarkup(hosted(def.template), template) &&
      hosted(def.css) === css &&
      sameMarkupList(def.head, head) &&
      JSON.stringify(def.props) === JSON.stringify(props) &&
      JSON.stringify(def.slots) === JSON.stringify(slots)
    if (same && def.mainFrameId === frameId) continue
    /* a main coming back with the same content is not a new revision */
    const next: ComponentDef =
      same || def.rev === 0 || openRevisions.has(revisionKey(store.canvasId, id))
        ? { ...def, rev: def.rev || 1, updatedAt: Date.now(), updatedBy: by }
        : bumpRevision(def, by)
    const saved = { ...next, template, css, rawCss, head, props, slots, mainFrameId: frameId }
    store.saveComponent(saved)
    if (!same) changed.push(saved)
    else moved.push(saved)
  }
  /* a main this frame held and no longer does: the component lives on without one */
  for (const def of only ? [] : store.components()) {
    if (def.mainFrameId !== frameId || !frameId || claimed.has(def.id) || isDeleted(def)) continue
    if (html.includes(`${DOOP_ATTR.component}="${def.id}"`)) continue
    const saved = { ...def, mainFrameId: null, updatedAt: Date.now(), updatedBy: by }
    store.saveComponent(saved)
    moved.push(saved)
  }
  return { html: edits.length ? splice(html, edits) : html, changed, moved }
}

export function rederiveFromMains(
  store: FrameWriteStore,
  frameId: string,
  ids: ReadonlySet<string>,
  by: string,
): { html: string; saved: ComponentDef[] } {
  const html = store.frameHtml(frameId)
  if (html === undefined) return { html: '', saved: [] }
  const mains = prepareMains(store, frameId, html, by, contextFor(store), ids)
  return { html: mains.html, saved: [...mains.changed, ...mains.moved] }
}

export interface PreparedHtml {
  html: string
  issues: ComponentIssue[]
  /** components whose main changed in this write: their other instances need updating */
  changed: ComponentDef[]
  /** components whose main only moved (here, or out of this frame): the room needs the new location */
  moved: ComponentDef[]
  /** components this write took up from the workspace library: the room needs them, and their tokens */
  adopted: ComponentDef[]
  /** the frame as it is now stored, lined up with `html`, from a write that was prepared from
   *  what it changes (shared/framePatch.ts) */
  map?: FrameMap
}

/** Options of a frame write's preparation. `refuseUnclosed`: an agent's whole write, refused
 *  (`WriteRefusedError`, shared/writeRefusal.ts) rather than saved when it leaves a `<doop-use>`
 *  open; anyone else's places it empty with an `unclosed_use` note. */
export interface PrepareOptions {
  refuseUnclosed?: boolean
}

export function prepareFrameHtml(
  store: FrameWriteStore,
  frameId: string,
  incoming: string,
  by: string,
  priorHtml = '',
  { refuseUnclosed = false }: PrepareOptions = {},
): PreparedHtml {
  /* a reference kept as a placeholder (its component could not render when the frame was
     read, shared/frameWake.ts) is a reference again once that component can */
  incoming = reviveLostUses(incoming, (ref, use) => {
    const defs = store.components()
    const def = findComponent(defs, ref)
    /* whole, or not yet: with a nested component still missing, the write would render the
       rest and record the missing part as hidden for good */
    return !!def && !isDeleted(def) && !isHollow(def) && rendersWhole(use, defs)
  })
  if (!touchesComponents(incoming)) {
    const lost = frameId && priorHtml.includes(`${DOOP_ATTR.component}="`)
    const moved = lost ? prepareMains(store, frameId, incoming, by, contextFor(store)).moved : []
    return { html: incoming, issues: removedInstances(priorHtml, incoming), changed: [], moved, adopted: [] }
  }
  const adoption: LibraryAdoption = { by, added: [] }
  const ctx = contextFor(store, adoption, priorHtml)
  store.noteWork?.()
  try {
    const expanded = expandUses(incoming, ctx, [], 0, { final: true })
    if (refuseUnclosed) refuseUnclosedUses(ctx.issues)
    const mains = prepareMains(store, frameId, expanded, by, ctx)
    const instances = prepareInstances(mains.html, ctx, { uniqueIds: true })
    const html = syncComponentHead(instances, closureOf(usedComponentIds(instances), store))
    return {
      html,
      issues: dedupeIssues([...ctx.issues, ...removedInstances(priorHtml, html)]),
      changed: mains.changed,
      moved: mains.moved,
      adopted: adoption.added,
    }
  } catch (error) {
    /* The write boundary must roll back partial definition changes and library adoption if preparation fails. */
    if (!(error instanceof RangeError)) throw error
    return {
      html: incoming,
      issues: [{ code: 'too_deep', message: 'this markup is nested too deeply for its components to be updated' }],
      changed: [],
      moved: [],
      adopted: adoption.added,
    }
  }
}

/* the leading space: an element's attribute, not a selector in a stylesheet */
const INSTANCE_ID = new RegExp(`\\s${DOOP_ATTR.instance}="[^"]+"`, 'g')

/** What a write that left out instances says of it. `prior` and `next`: the frame before and
 *  after, or as much of it as differs. */
export function removedInstances(prior: string, next: string): ComponentIssue[] {
  if (!prior.includes(DOOP_ATTR.instance)) return []
  const before = prior.match(INSTANCE_ID)?.length ?? 0
  const after = next.match(INSTANCE_ID)?.length ?? 0
  if (after >= before) return []
  const gone = before - after
  return [
    {
      code: 'instance_removed',
      message: `${gone} component instance${gone === 1 ? ' is' : 's are'} gone from this frame. If you meant to keep ${gone === 1 ? 'it' : 'them'}, write <doop-use> (get_frame shows it) rather than plain markup.`,
    },
  ]
}

export function dedupeIssues(issues: ComponentIssue[]): ComponentIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    if (seen.has(issue.message)) return false
    seen.add(issue.message)
    return true
  })
}

/** With lean storage, the renderer supplies component styles even mid-stream. */
export function prepareChunk(
  store: FrameWriteStore,
  chunk: string,
  soFar: string,
  by: string,
  base: string,
): { html: string; issues: ComponentIssue[]; adopted: ComponentDef[] } {
  if (!chunk.toLowerCase().includes(`<${USE_TAG}`)) return { html: chunk, issues: [], adopted: [] }
  const adoption: LibraryAdoption = { by, added: [] }
  const ctx = contextFor(store, adoption, base)
  const expanded = expandUses(chunk, ctx)
  const styles = store.leanFrames
    ? []
    : closureOf(usedComponentIds(expanded), store)
        .filter((def) => def.css.trim() && !soFar.includes(`${DOOP_ATTR.componentCss}="${def.id}"`))
        .map((def) => `<style ${DOOP_ATTR.componentCss}="${def.id}">\n${def.css}\n</style>`)
  /* a use expanded here is gone by the last chunk's pass: what it had to say is said now */
  return { html: `${styles.join('\n')}${expanded}`, issues: ctx.issues, adopted: adoption.added }
}

/** A blank component, before its main has been written: the first prepare fills it in. */
export function blankComponent(
  newId: () => string,
  input: {
    id?: string
    name: string
    description?: string
    props?: ComponentProp[]
    code?: ComponentDef['code']
    source?: ComponentDef['source']
    by: string
    /** the host's clock; now when left out */
    now?: number
  },
): ComponentDef {
  const now = input.now ?? Date.now()
  return {
    id: input.id ?? newId(),
    name: input.name,
    description: input.description ?? '',
    template: '',
    css: '',
    rawCss: '',
    head: [],
    props: input.props ?? [],
    slots: [],
    rev: 0,
    mainFrameId: null,
    history: [],
    ...(input.code ? { code: input.code } : {}),
    ...(input.source ? { source: input.source } : {}),
    createdAt: now,
    updatedAt: now,
    updatedBy: input.by,
  }
}

export function prepareFrameDocument(
  store: FrameWriteStore,
  frameId: string,
  incoming: string,
  by: string,
  priorHtml = '',
  finish: (html: string) => string = (html) => html,
  options: PrepareOptions = {},
): PreparedHtml {
  const prepared = prepareFrameHtml(store, frameId, incoming, by, priorHtml, options)
  const finished = finish(prepared.html)
  return { ...prepared, html: store.leanFrames ? sourceOf(finished, store.components()) : finished }
}
