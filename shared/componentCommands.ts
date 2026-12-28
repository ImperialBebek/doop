import { newInlineData } from './inlineData.ts'
import { DependencyIndex } from './dependencyIndex.ts'
import { serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { refuseUnclosedTemplate, refuseUnclosedUses, WriteRefusedError } from './writeRefusal.ts'
import { sortUnmatched, unmatchedSelectors, unreadCss } from './componentCss.ts'
import {
  alignParts,
  attrOf,
  boundProps,
  carryBindings,
  detachedMarkup,
  findAllMarked,
  findMarked,
  fitsIn,
  inferBindings,
  innermost,
  isElement,
  isTableContext,
  isTablePart,
  kidsOf,
  nestedPartRefusal,
  parseHtml,
  parseHtmlFragment,
  parseTemplateRoot,
  partsOfShared,
  readInstance,
  renderInstance,
  rootFragment,
  setAttr,
  splice,
  stampParts,
  tableScaffold,
  useMarkup,
  withDetachedCss,
} from './componentEngine.ts'
import {
  MAX_COMPONENTS,
  MAX_COMPONENT_DESCRIPTION,
  MAX_COMPONENT_NAME,
  PROP_TYPES,
  USE_TAG,
  activeComponents,
  findComponent,
  isDeleted,
  isPropName,
  renderRevOf,
  type ComponentCode,
  type ComponentDef,
  type ComponentIssue,
  type ComponentProp,
  type InstanceOverrides,
  type PartOverride,
} from './components.ts'
import { withIdStream } from './elementId.ts'
import { firstBlock } from './htmlBlocks.ts'
import { bodySlots, placeInHead } from './htmlSlots.ts'
import { resolveElement } from './elementIds.ts'
import { InvalidCommandError, isRecord, type FrameFields, type NewFrameFields } from './frameCommands.ts'
import { blankComponent, bumpRevision, contextFor, withinRevision, type FrameWriteStore } from './framePipeline.ts'
import type { Frame } from './types.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { slotsAsEdited } from './slotKeys.ts'
import { pushAll } from './pushAll.ts'

/**
 * The component commands of the canvas write entry (server/canvas/canvasWrites.ts: `create-component`,
 * `create-components`, `update-component`, `delete-component`, `restore-component`,
 * `restore-component-version`, `insert-instance`, `change-instances`), over a store any host that keeps a canvas implements: what each command
 * checks, in which order, which definitions it saves and which frames it writes. Every frame it
 * writes is an ordinary frame write of the host (`writeFrame`, `createFrame`), so the pipeline,
 * sign-off and history behave as for any other edit.
 *
 * The server's local host runs these (server/canvas/components/componentActions.ts, over
 * server/canvas/components/componentCommandStore.ts, which adds the room, activity, the propagation queue and the
 * journal around them), and so does a canvas actor's dry run (`CanvasActor.dryRun`, over
 * actors/actorComponentStore.ts). What only one host does is the store's: telling the room
 * (`broadcast`), the activity line (`log`), queueing the frames that follow a changed main
 * (`queuePropagation`: on the server rendered again in memory, on an actor nothing, since a
 * frame there is rendered from the definitions when read), and storing frames again
 * (`storeAgain`). Ids come from the store, which takes them from the command where the
 * server minted them, so both hosts given one command write the same ones.
 * Spec: .context/specs/components.md.
 */

/** A component command refused as asked: nothing it wrote stays, and the message says why. */
export class ComponentError extends Error {}

export function fail(message: string): never {
  throw new ComponentError(message)
}

type Element = Tree.Element

/** Where a component is used: its instances in the frames as memory holds them (written out,
 *  nested instances counted too), per frame. */
export interface ComponentUsage {
  instances: number
  frames: { id: string; name: string; instances: number; approved: boolean }[]
}

/* the leading space: an element's attribute, not a selector in a stylesheet */
const INSTANCE_MARKER = ` ${DOOP_ATTR.instance}="`

/** Instance markers in one document, counted per component id: a string scan, never a parse. */
export function instanceCounts(html: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (
    let at = html.indexOf(INSTANCE_MARKER);
    at !== -1;
    at = html.indexOf(INSTANCE_MARKER, at + INSTANCE_MARKER.length)
  ) {
    const from = at + INSTANCE_MARKER.length
    const to = html.indexOf('"', from)
    if (to === -1) break
    const id = html.slice(from, to)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

/** What the component commands read and write of one canvas. Synchronous, as the write
 *  pipeline it extends is: a command is one uninterrupted read-and-write. */
export interface ComponentCommandStore extends FrameWriteStore {
  /** the writer's name */
  readonly by: string
  /** the writer is an agent: a template or an instance's override markup that leaves a
   *  `<doop-use>` open is refused (shared/writeRefusal.ts), not saved with a note */
  readonly agent?: boolean
  /** a frame of this canvas (its fields), or undefined when the canvas has no such frame */
  frame(frameId: string): FrameFields | undefined
  /** a frame's HTML as memory holds it (instances written out, a reference that cannot be
   *  rendered a placeholder) */
  readHtml(frameId: string): string | undefined
  /** the canvas's frame ids, back to front, as the canvas lists them */
  frameIds(): readonly string[]
  /** where a component is used on the canvas */
  usage(componentId: string): ComponentUsage
  /** an ordinary write of a frame's HTML or name (the server's actions.updateFrame): the frame
   *  as it left it, or undefined when there is no such frame */
  writeFrame(frameId: string, patch: { html?: string; name?: string }): Frame | undefined
  /** a new frame under this id (the server's actions.createFrame) */
  createFrame(frameId: string, input: NewFrameFields): Frame | undefined
  /** is this id a frame's already, on this canvas or (where ids are global) any other? */
  frameIdTaken(frameId: string): boolean
  /** the canvas's Components page, made (under the next page id) when it has none */
  componentsPage(): string
  /** what the last write of a frame's HTML had to say about its components, with what was
   *  found out since (`issue`) */
  issuesOf(frameId: string): readonly ComponentIssue[]
  /** something found out about a frame's last write after it landed */
  issue(frameId: string, issue: ComponentIssue): void
  /** keep these frames again as they now store: a deleted component's instances are kept
   *  written out, since a reference to it would render from whatever it nests when next read */
  storeAgain(frameIds: readonly string[]): void
  /** one unit: a throw out of `work` undoes everything it wrote, and goes on */
  unit<T>(work: () => T): T
  /** keep what is done so far, whatever becomes of the rest (a sub-commit on the server, on its way
   *  to Postgres while the promise is open) */
  checkpoint(): Promise<void> | undefined
  /** work nothing depends on, run after what it is about has landed: undefined when it would
   *  take more than the parse budget has left, never a refusal of what is done */
  optional<T>(work: () => T): T | undefined
  /** where the command's ids come from (`idSource`) */
  readonly ids: IdSource
  now(): number
  /** the changed definitions' frames follow them (the server's propagation queue); `origin` is
   *  the frame whose write it came from, which has the change already */
  queuePropagation(changed: readonly ComponentDef[], origin?: string): void
  /** is this component waiting to be carried to the canvas's frames? */
  propagationPending(componentId: string): boolean
  /** each frame catches up on its own next write instead (the server's
   *  `DOOP_DEFER_COMPONENT_PROPAGATION`) */
  readonly deferPropagation: boolean
  /** the room hears of this definition */
  broadcast(def: ComponentDef): void
  /** the canvas's activity line */
  log(line: string): void
  /** components taken up from a workspace library joined the canvas (shared/libraryCommands.ts):
   *  the room hears of them, the activity line says so, and the library's tokens they name come
   *  along (`carryLibraryTokens`) */
  announceAdopted(defs: readonly ComponentDef[]): void
  /** create the library's tokens these linked components name and the canvas lacks */
  carryLibraryTokens(defs: readonly ComponentDef[]): void
}

/** What placing an instance in a frame and changing the ones in it take of the host: that frame alone, so a server
 *  can run them on a copy of it (server/canvas/frames/frameChange/changeInstances.ts). */
export type InstanceCommandStore = FrameWriteStore &
  Pick<ComponentCommandStore, 'agent' | 'frame' | 'readHtml' | 'writeFrame' | 'optional'>

/** The ids a command writes under, minted by whoever sent it: definitions and frames in the
 *  order the command makes them, a Components page if it makes one, and the seed of the stream
 *  its element ids and part keys are drawn from (shared/elementId.ts `withIdStream`), so every
 *  host given the command mints the same ones. A host mints its own only where the command
 *  gives none; one it is given that is taken already refuses the command. */
export interface CommandIds {
  components?: string[]
  frames?: string[]
  page?: string
  seed?: string
}

export interface IdSource {
  component(): string
  frame(): string
  page: string | undefined
  seed: string | undefined
}

/** A source of ids: the command's, in order, then the host's own. */
export function idSource(
  ids: CommandIds | undefined,
  mint: { component: () => string; frame: () => string },
): IdSource {
  const components = [...(ids?.components ?? [])]
  const frames = [...(ids?.frames ?? [])]
  return {
    component: () => components.shift() ?? mint.component(),
    frame: () => frames.shift() ?? mint.frame(),
    page: ids?.page,
    seed: ids?.seed,
  }
}

/** The next component id, refused when the canvas has a component under it already. */
function nextComponentId(store: ComponentCommandStore): string {
  const id = store.ids.component()
  if (store.components().some((def) => def.id === id)) fail(`a component with id ${id} is already on this canvas`)
  return id
}

/** A new frame under the next frame id, refused when that id is a frame's already. */
function newFrame(store: ComponentCommandStore, input: NewFrameFields): Frame | undefined {
  const id = store.ids.frame()
  if (store.frameIdTaken(id)) fail(`a frame with id ${id} already exists`)
  return store.createFrame(id, input)
}

/* ---- where a component is used, read from the text frames keep ---- */

/* a reference at rest, or one an agent wrote: the component it names */
const USE_REFERENCE = /<doop-use\b[^>]*?\scomponent="([^"]*)"/gi
/* a reference's overrides (`<doop-use … overrides="…">`). A written-out instance keeps its own in
   data-doop-overrides, which this leaves out: the instance a swap there shows is written out
   beside it, carrying its own marker. */
const USE_OVERRIDES = /(?<![\w-])overrides=(?:"([^"]*)"|'([^']*)')/g
/* a nested instance swapped to another component (PartOverride `swap`), in overrides JSON as an
   attribute holds it or as it stands */
const SWAP_REFERENCE = /(?:"|&quot;)swap(?:"|&quot;):(?:"|&quot;)([^"&]+)(?:"|&quot;)/g
/* most overrides name no component, and are not read */
const NAMES_COMPONENT = /swap|doop-use/i

/** The components a frame's text refers to (`<doop-use component=…>`, and a nested instance a
 *  reference swaps to another one), counted, by the id of the definition each resolves to
 *  (shared/components.ts `findComponent`).
 *  @public */
export function referenceCounts(text: string, defs: readonly ComponentDef[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const [ref, count] of referenceNames(text)) {
    const def = findComponent(defs, ref)
    if (def) counts.set(def.id, (counts.get(def.id) ?? 0) + count)
  }
  return counts
}

/** Raw reference names, including unresolved names and swaps. */
export function referenceNames(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  collectNames(text, (ref) => counts.set(ref, (counts.get(ref) ?? 0) + 1))
  return counts
}

function collectNames(text: string, add: (ref: string) => void) {
  for (const match of text.matchAll(USE_REFERENCE)) add(match[1] ?? '')
  eachOverrides(text, NAMES_COMPONENT, (parts, written) => {
    if (!parts) for (const swap of written.matchAll(SWAP_REFERENCE)) add(swap[1] ?? '')
    /* a nested instance swapped to another component, and the instances in the content of a
       nested slot or of a part rewritten whole */
    eachPart(parts, (part) => {
      if (typeof part.swap === 'string') add(part.swap)
      for (const content of [part.html, part.slot]) if (typeof content === 'string') collectNames(content, add)
    })
  })
}

/** The overrides of each reference in a text that `mentions` finds something in, by part, and as
 *  written: `parts` is null for ones that are not JSON. */
function eachOverrides(
  text: string,
  mentions: RegExp,
  visit: (parts: InstanceOverrides['parts'] | null, written: string) => void,
) {
  for (const match of text.matchAll(USE_OVERRIDES)) {
    const written = match[1] ?? match[2] ?? ''
    if (!mentions.test(written)) continue
    let parts: InstanceOverrides['parts'] | null = null
    try {
      parts = JSON.parse(
        written
          .replace(/&lt;/g, '<')
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, '&'),
      )
    } catch {
      /* `visit` has what is written */
    }
    visit(parts, written)
  }
}

/** Every part an instance's overrides change, those of its nested instances too. */
function eachPart(parts: InstanceOverrides['parts'] | null, visit: (part: PartOverride) => void) {
  for (const part of Object.values(parts ?? {})) {
    if (!part) continue
    visit(part)
    eachPart(part.use?.parts, visit)
  }
}

const USE_OPENING = /<doop-use\b[^>]*/gi
const COLOR_ATTRIBUTE = /\s[a-z][\w-]*="(#[0-9a-f]{3,8})"/gi
const COLOR = /^#[0-9a-f]{3,8}$/i
/* most overrides change words, and are not read */
const NAMES_STYLE = /#[0-9a-f]{3}|font-family/i

/** The style a text's references give their instances, which stands in no `style` attribute of
 *  the text: the declarations they set, a color a prop is given, and the markup they put in a part.
 *  What a prop is for is the component's to say, so any with a color for its value counts. */
export function referenceStyles(text: string): { declarations: string[]; markup: string[] } {
  const declarations: string[] = []
  const markup: string[] = []
  for (const [opening] of text.matchAll(USE_OPENING))
    for (const [, color] of opening.matchAll(COLOR_ATTRIBUTE)) declarations.push(`color:${color}`)
  eachOverrides(text, NAMES_STYLE, (parts) =>
    eachPart(parts, (part) => {
      for (const [name, value] of Object.entries(part.style ?? {})) if (value) declarations.push(`${name}:${value}`)
      for (const value of Object.values(part.use?.props ?? {}))
        if (COLOR.test(value)) declarations.push(`color:${value}`)
      for (const content of [part.html, part.slot]) if (typeof content === 'string') markup.push(content)
    }),
  )
  return { declarations, markup }
}

/** The instances a frame's text places itself, by component: its references with what their
 *  overrides put in them, and any instance written out (one of a deleted component, or in a frame
 *  not stored as references yet). What a component's own template nests is not among them: that is
 *  the definition's to say (`nestingOf`), and changes with it. */
export function placedCounts(text: string, defs: readonly ComponentDef[]): Map<string, number> {
  const counts = referenceCounts(text, defs)
  const written = instanceTags(text)
  if (!written.length) return counts
  const shown = new Map(defs.map((def) => [def.id, def]))
  const nested = new Set([...new Set(written.map(({ id }) => id))].flatMap((id) => nestedKeys(shown.get(id), defs)))
  for (const { id, part } of written) {
    /* the template it stands in names this component for this part: the template put it there */
    if (shown.has(id) && !nested.has(`${part} ${id}`)) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

const TAG_ATTRIBUTE = /\s+([^\s=>/]+)(?:="([^"]*)")?/y
/* a "<" in the values of one tag's attributes, as text stored by an older parser has them */
const MAX_ANGLES = 50

/** The instances written out in a document, each with the part of a template it stands for: read
 *  from their tags as the pipeline writes them, never a parse. */
function instanceTags(text: string): { id: string; part: string | undefined }[] {
  const found: { id: string; part: string | undefined }[] = []
  for (let at = text.indexOf(INSTANCE_MARKER); at !== -1; at = text.indexOf(INSTANCE_MARKER, at + 1)) {
    const attributes = tagAround(text, at)
    const id = attributes?.get(DOOP_ATTR.instance)
    if (id !== undefined) found.push({ id, part: attributes?.get(DOOP_ATTR.part) })
  }
  return found
}

/** The attributes of the tag that has one at `at`. None where that is in the text of a paragraph. */
function tagAround(text: string, at: number): Map<string, string> | undefined {
  let open = at
  for (let tries = 0; tries < MAX_ANGLES && open > 0; tries++) {
    open = text.lastIndexOf('<', open - 1)
    const name = /<[a-z][^\s>/]*/iy
    name.lastIndex = Math.max(open, 0)
    if (!name.test(text)) continue
    const attributes = new Map<string, string>()
    let reaches = false
    TAG_ATTRIBUTE.lastIndex = name.lastIndex
    for (let match = TAG_ATTRIBUTE.exec(text); match; match = TAG_ATTRIBUTE.exec(text)) {
      reaches ||= match.index === at
      attributes.set(match[1] ?? '', match[2] ?? '')
    }
    if (reaches) return attributes
  }
}

/** The nested instances of a template, each as its part key and the component it names. Not those
 *  it puts in a nested instance's slot: an instance keeps that content as its own. */
function nestedKeys(def: ComponentDef | undefined, defs: readonly ComponentDef[]): string[] {
  return [...(def ? partsOfShared(def.template) : [])].flatMap(([key, { isUse, el }]) => {
    const nested = isUse && findComponent(defs, attrOf(el, 'component') ?? '')
    return nested ? [`${key} ${nested.id}`] : []
  })
}

/** The components whose templates put `id` inside them, however deep: where a frame holds one
 *  of these, its instances of `id` are only in its rendered form. */
export function componentsNesting(defs: readonly ComponentDef[], id: string): Set<string> {
  return nestingOf(defs).above(id)
}

/** Which of these components are built from which. */
export function nestingOf(defs: readonly ComponentDef[]) {
  // Build from this command's definitions. A rollback or replacement
  // never leaves an actor with a cached edge to a speculative component.
  const graph = new DependencyIndex()
  for (const def of defs) graph.replace(def.id, String(def.rev), referenceCounts(def.template, defs))
  return {
    /** the components whose own template puts `id` in them */
    directlyAbove: (id: string): readonly string[] => [...(graph.consumers(id)?.keys() ?? [])],
    /** those, and the ones built from them, however deep */
    above: (id: string) => above(graph, id),
  }
}

function above(graph: DependencyIndex, id: string): Set<string> {
  const nesting = new Set<string>()
  const pending = [id]
  while (pending.length) {
    const target = pending.pop()!
    for (const parent of graph.consumers(target)?.keys() ?? []) {
      if (parent === id || nesting.has(parent)) continue
      nesting.add(parent)
      pending.push(parent)
    }
  }
  return nesting
}

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

/** A component in use, by id or name. A deleted one is not found here. */
export function activeComponent(store: FrameWriteStore, ref: string): ComponentDef | undefined {
  const def = contextFor(store).find(ref)
  return isDeleted(def) ? undefined : def
}

/** A soft-deleted component, by id or name (a name an active component has means that one). */
export function deletedComponent(store: FrameWriteStore, ref: string): ComponentDef | undefined {
  const def = contextFor(store).find(ref)
  return isDeleted(def) ? def : undefined
}

export function requireComponent(store: FrameWriteStore, ref: string): ComponentDef {
  const def = contextFor(store).find(ref)
  if (def && !isDeleted(def)) return def
  if (def)
    fail(
      `“${def.name}” was deleted from this canvas. Its instances keep their look but no longer follow it. Restore it first (restore_component) to use or change it.`,
    )
  const names = activeComponents(store.components()).map((candidate) => candidate.name)
  fail(`no component “${ref}” on this canvas${names.length ? ` — it has: ${names.join(', ')}` : ''}`)
}

/** A frame of this canvas with its HTML as memory holds it. */
function requireFrame(store: InstanceCommandStore, frameId: string): Frame {
  const fields = store.frame(frameId)
  const html = fields && store.readHtml(frameId)
  if (!fields || html === undefined) fail(`no frame ${frameId} on this canvas`)
  return { ...fields, html }
}

function validName(store: ComponentCommandStore, name: string, except?: string): string {
  const clean = name.replace(/["<>]/g, '').trim().slice(0, MAX_COMPONENT_NAME)
  if (!clean) fail('a component needs a name')
  /* a deleted component does not hold its name: restoring it finds another if it must */
  const taken = activeComponents(store.components()).some(
    (def) => def.id !== except && def.name.toLowerCase() === clean.toLowerCase(),
  )
  if (taken) fail(`this canvas already has a component named “${clean}” — update it, or pick another name`)
  return clean
}

/** The name itself when none of these components has it, else "<name> (library)",
 *  "<name> (library 2)", … so two imports of a shared name stay apart. */
export function freeNameIn(defs: readonly ComponentDef[], name: string, label = 'library'): string {
  const names = new Set(activeComponents(defs).map((def) => def.name.toLowerCase()))
  if (!names.has(name.toLowerCase())) return name
  for (let n = 1; ; n++) {
    /* the suffix always fits: a name at the limit is shortened to make room, then checked */
    const suffix = n === 1 ? ` (${label})` : ` (${label} ${n})`
    const candidate = `${name.slice(0, MAX_COMPONENT_NAME - suffix.length).trimEnd()}${suffix}`
    if (!names.has(candidate.toLowerCase())) return candidate
  }
}

export function validProps(props: unknown): ComponentProp[] {
  if (props === undefined) return []
  if (!Array.isArray(props)) fail('props must be a list')
  return props.map((given: unknown) => {
    if (!isRecord(given)) fail('each prop must be an object with a name')
    const raw = given as Partial<ComponentProp>
    if (raw.options !== undefined && !Array.isArray(raw.options))
      fail(`prop “${String(raw.name)}”: options must be a list of values`)
    if (raw.type !== undefined && typeof raw.type !== 'string')
      fail(`prop “${String(raw.name)}” has unknown type “${String(raw.type)}”`)
    if (!isPropName(raw.name))
      fail(
        `prop name “${String(raw?.name)}” must be lowercase letters, digits and hyphens, and not one <doop-use> keeps for itself (component, id, class, style, overrides, slot, data-doop-*)`,
      )
    const type = raw.type ?? (raw.options?.length ? 'enum' : 'text')
    if (!PROP_TYPES.includes(type)) fail(`prop “${raw.name}” has unknown type “${String(type)}”`)
    if (type === 'enum' && !raw.options?.length) fail(`enum prop “${raw.name}” needs options`)
    return {
      name: raw.name,
      type,
      ...(raw.default !== undefined
        ? { default: String(raw.default) }
        : type === 'enum'
          ? { default: raw.options![0]! }
          : {}),
      ...(raw.options?.length ? { options: raw.options.map(String) } : {}),
      ...(raw.description ? { description: String(raw.description).slice(0, 300) } : {}),
    }
  })
}

/* ------------------------------------------------------------------ */
/* Creating                                                            */
/* ------------------------------------------------------------------ */

export interface CreateFromElement {
  name: string
  description?: string
  props?: ComponentProp[]
  code?: ComponentCode
  frameId: string
  /** a data-doop-id, or an element path */
  element: string
  autoProps?: boolean
}

/** Community copies are ordinary local components, with no update source. */
export function communityCopy(defs: readonly ComponentDef[], origin: NonNullable<ComponentDef['communityOrigin']>) {
  return defs.find(
    (def) =>
      !isDeleted(def) &&
      def.communityOrigin?.canvasId === origin.canvasId &&
      def.communityOrigin.componentId === origin.componentId,
  )
}

export interface CreateFromHtml {
  /** Supplied only by the server, from a listed canvas. */
  community?: { origin: NonNullable<ComponentDef['communityOrigin']>; head: string[]; reuse: string[] }
  name: string
  description?: string
  props?: ComponentProp[]
  code?: ComponentCode
  html: string
  css?: string
  width?: number
  height?: number
  autoProps?: boolean
}

export interface CreateResult {
  component: ComponentDef
  /** props named for the author, from what each element is: worth a look, and a rename */
  inferred: string[]
}

export function checkCapacity(store: ComponentCommandStore) {
  if (activeComponents(store.components()).length >= MAX_COMPONENTS)
    fail(`a canvas holds at most ${MAX_COMPONENTS} components`)
}

/** An element named by its data-doop-id, whatever wrote it (Doop stamps six characters, an
 *  agent may write "me3-tabbar"), else by an element path (`body > main > section:nth-of-type(2)`). */
function findElement(doc: Tree.Document, element: string): Element | undefined {
  const stack: Tree.ChildNode[] = [...doc.childNodes]
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (!isElement(node)) continue
    if (attrOf(node, DOOP_ATTR.id) === element) return node
    pushAll(stack, node.childNodes)
  }
  return resolveElement(doc, element)
}

function withinInstance(el: Element): boolean {
  for (
    let node: Tree.ParentNode | null = el.parentNode;
    node && isElement(node as Element);
    node = (node as Element).parentNode
  ) {
    if (attrOf(node as Element, DOOP_ATTR.instance) !== undefined) return true
  }
  return false
}

/** A component made from an element already in a frame: the element becomes its main. */
export function createFromElement(store: ComponentCommandStore, input: CreateFromElement): CreateResult {
  checkCapacity(store)
  const name = validName(store, input.name)
  const props = validProps(input.props)
  const frame = requireFrame(store, input.frameId)
  const located = locate(frame.html, input.element)
  if (!located) fail(`no element “${input.element}” in frame ${frame.id} — use a data-doop-id from get_frame`)
  const { el } = located
  if (['html', 'head', 'body'].includes(el.tagName)) fail('pick an element inside the page, not the whole document')
  if (attrOf(el, DOOP_ATTR.component)) fail('that element is already a component’s main')
  if (attrOf(el, DOOP_ATTR.instance))
    fail('that element is an instance — detach it first to make a new component from it')
  if (withinInstance(el)) fail('that element sits inside an instance — edit its main, or detach the instance first')

  const def = blankComponent(() => nextComponentId(store), {
    name,
    description: clip(input.description),
    props,
    code: input.code,
    by: store.by,
  })
  /* one unit: a write that fails leaves no main-less component holding the name */
  const inferred = store.unit(() => {
    store.saveComponent(def)
    setAttr(el, DOOP_ATTR.component, def.id)
    stampParts(el)
    const bound = input.autoProps !== false && !hasBindings(el) ? inferBindings(el) : []
    const html = splice(frame.html, [{ start: located.start, end: located.end, text: serializeOuter(el) }])
    store.writeFrame(frame.id, { html })
    store.log(`made “${requireComponent(store, def.id).name}” a component`)
    return bound
  })
  return { component: requireComponent(store, def.id), inferred }
}

const clip = (text: string | undefined) => text?.slice(0, MAX_COMPONENT_DESCRIPTION)

function hasBindings(el: Element): boolean {
  /* on a <doop-use> it binds nothing, so it is no sign the author named their props */
  if (el.tagName === USE_TAG) return false
  if (attrOf(el, DOOP_ATTR.prop) !== undefined) return true
  return kidsOf(el).some(hasBindings)
}

function locate(html: string, element: string) {
  const doc = parseHtml(html, { sourceCodeLocationInfo: true })
  const el = findElement(doc, element)
  const location = el?.sourceCodeLocation
  return el && location ? { el, start: location.startOffset, end: location.endOffset } : undefined
}

/** The room a main's frame leaves around the component on every side. */
const MAIN_PADDING = 24

function mainFrameDoc(def: ComponentDef, root: string, rawCss: string): string {
  return `<!doctype html>
<html>
<head>
${def.head.join('\n')}
<style ${DOOP_ATTR.componentSource}="${def.id}">
${rawCss}
</style>
</head>
<body style="margin:0;padding:${MAIN_PADDING}px;background:transparent">
${tableScaffold(root)(root)}
</body>
</html>`
}

function singleRoot(html: string): Element {
  const roots = kidsOf(rootFragment(html.trim())).filter((el) => el.tagName !== 'style' && el.tagName !== 'script')
  if (roots.length === 1) return roots[0]!
  const wrapper = kidsOf(parseHtmlFragment(`<div>${html.trim()}</div>`))[0]
  if (!wrapper) fail('html must hold an element')
  return wrapper
}

/** A new design with nowhere to live yet: its main goes on the Components page, as a frame of its own. */
export function createFromHtml(store: ComponentCommandStore, input: CreateFromHtml): CreateResult {
  checkCapacity(store)
  if (store.agent) refuseUnclosedTemplate(input.html)
  const copy = input.community
  const defs = store.components()
  if (
    copy &&
    (communityCopy(defs, copy.origin) || copy.reuse.some((id) => !defs.some((def) => def.id === id && !isDeleted(def))))
  )
    fail('Components on this canvas changed. Reopen the picker and try again.')
  const name = validName(store, copy ? freeNameIn(defs, input.name, 'Community') : input.name)
  const def = blankComponent(() => nextComponentId(store), {
    name,
    description: clip(input.description),
    props: validProps(input.props),
    code: input.code,
    by: store.by,
  })
  if (copy) {
    def.communityOrigin = copy.origin
    def.head = copy.head
  }
  /* nothing of a create that fails stays: the definition, the Components page it may have
     made and the main's frame are undone together (the unit the caller runs this as) */
  store.saveComponent(def)
  const root = singleRoot(input.html)
  const inferred = input.autoProps !== false && !hasBindings(root) ? inferBindings(root) : []
  setAttr(root, DOOP_ATTR.component, def.id)
  writeNewMain(store, def, serializeOuter(root), input.css ?? '', input.width, input.height)
  const component = requireComponent(store, def.id)
  /* the component is made: a note that cannot be worked out within budget is left out */
  if (input.css) store.optional(() => reportUnmatchedCss(store, component, input.css!))
  store.log(`created component “${name}”`)
  return { component, inferred }
}

/** One entry of `create-components`: made, or refused with why. */
export type CreatedEntry =
  | { ok: true; component: ComponentDef; inferred: string[] }
  | { ok: false; name: string; error: string }

/** The components a new main names in a <doop-use> that resolved to nothing, by the name it gave. */
function missingNested(store: ComponentCommandStore, def: ComponentDef): string[] {
  if (!def.mainFrameId) return []
  const refs = store
    .issuesOf(def.mainFrameId)
    .filter((issue) => issue.code === 'unknown_component')
    .map((issue) => /“([^”]*)”/.exec(issue.message)?.[1] ?? '')
  return [...new Set(refs)]
}

/**
 * `create-components`: each entry its own unit, so a refused one leaves nothing behind and the
 * rest go on, as create_components always made them. A <doop-use> naming nothing renders as
 * nothing: saved, the entry would lose that part for good, so it is refused (undone with its
 * unit) and can be sent again once that one exists. Anything but a `ComponentError` (the work
 * budget above all) rejects the whole command. `after` runs right after each entry is made,
 * before the next (what create_components read there).
 */
export function createComponentsIn<T extends CreatedEntry>(
  store: ComponentCommandStore,
  entries: readonly CreateFromHtml[],
  after: (made: Extract<CreatedEntry, { ok: true }>, entry: CreateFromHtml) => T = (made) => made as T,
): (T | Extract<CreatedEntry, { ok: false }>)[] {
  /* A Community selection is one edit. A refused parent must not strand its children. */
  if (entries[0]?.community)
    return store.unit(() =>
      entries.map((entry) => {
        const made = createFromHtml(store, entry)
        const issue = store
          .issuesOf(made.component.mainFrameId!)
          .find((issue) =>
            [
              'unknown_component',
              'deleted_component',
              'unknown_prop',
              'invalid_prop_value',
              'nesting_cycle',
              'too_deep',
              'empty_template',
            ].includes(issue.code),
          )
        if (issue) fail(`Could not copy “${made.component.name}”. ${issue.message}`)
        return after({ ok: true, ...made }, entry)
      }),
    )
  const refused: string[] = []
  return entries.map((entry) => {
    try {
      const made = store.unit(() => {
        const created = createFromHtml(store, entry)
        const missing = missingNested(store, created.component)
        if (missing.length)
          fail(
            `it nests ${missing.map((ref) => (ref ? `“${ref}”` : 'a <doop-use> that could not be read')).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not a component on this canvas${refused.length ? ' (an entry this call refused, or one never made)' : ''}; nothing was made for it`,
          )
        return created
      })
      return after({ ok: true, component: made.component, inferred: made.inferred }, entry)
    } catch (error) {
      if (!(error instanceof ComponentError || error instanceof WriteRefusedError)) throw error
      refused.push(entry.name)
      return { ok: false as const, name: entry.name, error: error.message }
    }
  })
}

const MAX_SELECTORS_NAMED = 8

/** CSS handed over for a component that could not be read, or whose selectors name nothing in the
 *  main as it stands: said in the result of the call that passed them. Those rules are kept (the CSS
 *  written for a component is its own, scoped to its instances), so this is a hint at a typo, not a loss. */
function reportUnmatchedCss(store: ComponentCommandStore, def: ComponentDef, css: string) {
  const html = def.mainFrameId ? store.readHtml(def.mainFrameId) : undefined
  const main =
    html === undefined
      ? undefined
      : findMarked(html, DOOP_ATTR.component).find((found) => attrOf(found.el, DOOP_ATTR.component) === def.id)
  if (!def.mainFrameId || !main) return
  const unread = unreadCss(css)
  if (unread) {
    store.issue(def.mainFrameId, {
      code: 'css_not_read',
      message: `the CSS for “${def.name}” could not be read past: ${unread}. Rules from there on may be missing or wrong. Look for a quote, brace, bracket or comment that is not closed or not escaped, or text outside a rule; get_component shows the CSS as stored.`,
    })
  }
  const variants = def.props.filter((prop) => prop.type === 'enum').map((prop) => `data-${prop.name}`)
  const { kept, dropped } = sortUnmatched(unmatchedSelectors(css, main.el, variants), main.el, variants)
  const listed = (selectors: string[]) => {
    const more = selectors.length - MAX_SELECTORS_NAMED
    return `${selectors.slice(0, MAX_SELECTORS_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
  }
  if (dropped.length) {
    store.issue(def.mainFrameId, {
      code: 'css_not_kept',
      message: `these CSS rules name nothing in “${def.name}” and were not kept: ${listed(dropped)}. A component keeps the rules for its own elements, and the ones starting at one of them for a state it is not in yet or an element a script adds. To restyle a component nested in it, start the selector at one of its own elements (.card .btn), which applies inside this component only; to restyle that component everywhere, update_component it instead.`,
    })
  }
  if (kept.length) {
    store.issue(def.mainFrameId, {
      code: 'css_unmatched',
      message: `these CSS rules name nothing in “${def.name}” as its main stands, and were kept for a state it is not in yet or an element a script adds: ${listed(kept)}. If neither, check them for a typo.`,
    })
  }
}

/** A new main for a component, on the Components page in a frame of its own. `width` and
 *  `height` are the component's own size, as an agent states it: the frame adds its padding
 *  around them, so a 360px card is not pushed out of a 360px frame. */
export function writeNewMain(
  store: ComponentCommandStore,
  def: ComponentDef,
  root: string,
  rawCss: string,
  width = 480 - 2 * MAIN_PADDING,
  height = 240 - 2 * MAIN_PADDING,
): Frame {
  /* one unit: when the main cannot be written, its empty frame (and a Components page made
     for it) does not stay behind */
  return store.unit(() => {
    const pageId = store.componentsPage()
    const frame = newFrame(store, {
      name: def.name,
      pageId,
      width: width + 2 * MAIN_PADDING,
      height: height + 2 * MAIN_PADDING,
      html: '',
    })
    if (!frame) fail('canvas not found')
    return store.writeFrame(frame.id, { html: mainFrameDoc(def, root, rawCss) }) ?? frame
  })
}

/* ------------------------------------------------------------------ */
/* Updating                                                            */
/* ------------------------------------------------------------------ */

export interface UpdateInput {
  name?: string
  description?: string
  props?: ComponentProp[]
  code?: ComponentCode | null
  html?: string
  css?: string
  /** a library pull only: the stylesheet and font tags its revision relies on */
  head?: string[]
  find?: string
  replace?: string
  expectedRev?: number
  /** a name or description change does not move the revision: these refuse a write over one */
  expectedName?: string
  expectedDescription?: string
}

type Propagation = { status: 'queued' | 'deferred' | 'none'; frames: number }

export interface UpdateResult {
  component: ComponentDef
  /** what the change reaches: the instances that follow it, the frames they are in */
  impact: {
    instances: number
    frames: { id: string; name: string; instances: number; approved: boolean }[]
    approvals_affected: number
  }
  /** How the change reaches the instances in `impact.frames`:
   *  `queued` renders the frames in memory again in the background, a frame per tick (a
   *  frame stores a reference to the component, so it is written only where what it stores
   *  changed too; one not in memory is rendered from the component when it is read);
   *  `deferred` means the server has propagation switched off and each frame in memory
   *  follows on its own next write; `none` means nothing instances render from changed. */
  propagation?: Propagation
}

/** How an update reaches the instances, asked of the host it was written on; `before`: the definition until then. */
export function propagationOf(store: ComponentCommandStore, before: ComponentDef, impact: UpdateResult['impact']) {
  const after = requireComponent(store, before.id)
  const frames = impact.frames.filter((frame) => frame.id !== after.mainFrameId).length
  if (store.propagationPending(before.id)) return { status: 'queued' as const, frames }
  const moved = after.rev !== before.rev && store.deferPropagation
  return moved ? { status: 'deferred' as const, frames } : { status: 'none' as const, frames: 0 }
}

/** Carry over part keys so overrides on instances survive an agent resending the main. */
function alignedRoot(html: string, def: ComponentDef): Element {
  const root = singleRoot(html)
  alignParts(root, parseTemplateRoot(def.template))
  setAttr(root, DOOP_ATTR.component, def.id)
  return root
}

function nextHtml(def: ComponentDef, input: UpdateInput): string | undefined {
  if (input.find !== undefined) {
    const count = def.template.split(input.find).length - 1
    if (count === 0)
      fail(
        def.rawCss.includes(input.find)
          ? 'find text is in the CSS, and find + replace works on the template only — pass the whole changed stylesheet as css (get_component returns the current one)'
          : 'find text is not in the template — read it with get_component. find + replace works on the template markup only; CSS is replaced whole through css',
      )
    if (count > 1) fail(`find text occurs ${count} times — include more context so it matches once`)
    const html = def.template.replace(input.find, input.replace ?? '')
    if (newInlineData(html, def.template).length) fail('A replacement cannot add base64 data. Use an asset URL.')
    return slotsAsEdited(html, def.template)
  }
  return input.html === undefined ? undefined : slotsAsEdited(input.html, def.template)
}

/** A component changed: its template by find and replace or whole, its styles, name,
 *  description, props or code. One unit, as the caller runs
 *  it: a refusal anywhere in it, the work budget included, undoes the name, props and revision
 *  saved along with the main's write. */
export function updateComponentIn(store: ComponentCommandStore, ref: string, input: UpdateInput): UpdateResult {
  const def = requireComponent(store, ref)
  if (def.source?.library)
    fail(
      `“${def.name}” comes from the workspace library on canvas ${def.source.canvasId}: change it there and publish, then sync_component here. For one instance that must differ, use update_instances.`,
    )
  if (input.expectedRev !== undefined && input.expectedRev !== def.rev)
    fail(
      `component “${def.name}” is at revision ${def.rev}, not ${input.expectedRev} — someone changed it; read it again`,
    )
  if (input.expectedName !== undefined && input.expectedName !== def.name)
    fail(`component “${def.name}” was renamed from “${input.expectedName}” — someone changed it; read it again`)
  if (input.expectedDescription !== undefined && input.expectedDescription !== (def.description ?? ''))
    fail(`component “${def.name}” has a new description — someone changed it; read it again`)
  const html = nextHtml(def, input)
  /* the template as it would stand (a find + replace applied) */
  if (html !== undefined && store.agent) refuseUnclosedTemplate(html)
  const nextRoot = html !== undefined ? alignedRoot(html, def) : undefined
  const usage = store.usage(def.id)
  const impact: UpdateResult['impact'] = {
    instances: usage.instances,
    frames: usage.frames,
    approvals_affected: usage.frames.filter((frame) => frame.approved).length,
  }

  const nextProps = input.props !== undefined ? validProps(input.props) : undefined
  const previousRoot = parseTemplateRoot(def.template)
  /* a whole rewrite only: a find + replace edits the stored template, bindings and all, as asked */
  const carried =
    nextRoot && input.find === undefined
      ? carryBindings(nextRoot, previousRoot, (prop) => !nextProps || nextProps.some((p) => p.name === prop))
      : []
  const propsChanged = nextProps !== undefined && JSON.stringify(nextProps) !== JSON.stringify(def.props)
  const writesMain = nextRoot !== undefined || input.css !== undefined || input.props !== undefined
  const root = writesMain ? (nextRoot ?? alignedRoot(def.template, def)) : undefined
  const meta: ComponentDef = {
    ...(propsChanged ? bumpRevision(def, store.by, store.now()) : def),
    ...(input.name !== undefined ? { name: validName(store, input.name, def.id) } : {}),
    ...(input.description !== undefined ? { description: clip(input.description) ?? '' } : {}),
    ...(nextProps ? { props: nextProps } : {}),
    ...(input.head ? { head: input.head } : {}),
    updatedAt: store.now(),
    updatedBy: store.by,
  }
  if (input.code === null) delete meta.code
  else if (input.code !== undefined) meta.code = input.code
  store.saveComponent(meta)

  if (root) {
    const write = () => writeMain(store, meta, root, input.css, input.head ? def.head : undefined)
    /* the props above opened a revision: the main's write is the rest of it, not another */
    if (propsChanged) withinRevision(store.canvasId, def.id, write)
    else write()
  } else store.broadcast(requireComponent(store, def.id))
  /* new defaults change what instances render even when the main's markup did not move */
  if (propsChanged) store.queuePropagation([requireComponent(store, def.id)])
  if (input.name !== undefined && def.mainFrameId && store.frame(def.mainFrameId)?.name === def.name) {
    store.writeFrame(def.mainFrameId, { name: meta.name })
  }
  /* the update has landed: a note that cannot be worked out within budget is left out,
     never turned into a refusal of what is already done */
  if (input.css) store.optional(() => reportUnmatchedCss(store, requireComponent(store, def.id), input.css!))
  store.optional(() =>
    reportBindings(store, requireComponent(store, def.id), {
      carried,
      wanted: nextProps
        ? nextProps.filter((prop) => BOUND_TYPES.has(prop.type)).map((prop) => prop.name)
        : boundProps(previousRoot),
      instances: usage.instances,
    }),
  )
  store.log(`updated component “${meta.name}”`)
  return {
    component: requireComponent(store, def.id),
    impact,
    propagation: propagationOf(store, def, impact),
  }
}

/* the prop types a data-doop-prop fills; an enum lives on the root, a boolean in data-doop-if */
const BOUND_TYPES = new Set<string>(['text', 'image', 'link'])

const quotedList = (names: readonly string[]) => names.map((name) => `“${name}”`).join(', ')

/**
 * What a rewrite did to the props its instances fill, said in the result of the call: the bindings
 * carried over from the old main (`carryBindings`), and the props that are bound to nothing now,
 * from those `props` lists or, with no `props`, those the old main bound. An unbound prop is dropped
 * from the definition, so every instance shows the main's own content there; its value stays on the
 * instances and is shown again once the prop is bound again.
 */
function reportBindings(
  store: ComponentCommandStore,
  def: ComponentDef,
  { carried, wanted, instances }: { carried: string[]; wanted: string[]; instances: number },
) {
  if (!def.mainFrameId) return
  if (carried.length) {
    store.issue(def.mainFrameId, {
      code: 'binding_carried',
      message: `the new markup for “${def.name}” left out the data-doop-prop of ${quotedList(carried)}: it was carried over from the old main to the element in the same place, so instances keep their values. get_component shows where it went; write data-doop-prop in the markup to say where a prop goes, or data-doop-prop="" on an element to bind nothing there.`,
    })
  }
  const kept = new Set(def.props.map((prop) => prop.name))
  const lost = [...new Set(wanted)].filter((name) => !kept.has(name))
  if (!lost.length) return
  const one = lost.length === 1
  const used = instances
    ? `, so its ${instances === 1 ? '1 instance shows' : `${instances} instances show`} the main's own content in its place`
    : ''
  store.issue(def.mainFrameId, {
    code: 'prop_unbound',
    message: `“${def.name}” has no ${one ? 'prop' : 'props'} ${quotedList(lost)} after this update: no element of its markup binds ${one ? 'it' : 'them'} with data-doop-prop (data-doop-if only shows or hides an element)${used}. Values instances set are kept and come back once bound again: put data-doop-prop="${lost[0]}" on the element that shows it and update_component again, or leave ${one ? 'it' : 'them'} out of props to drop ${one ? 'it' : 'them'} for good.`,
  })
}

const leadingTagOf = (markup: string) => /<([a-z][\w-]*)/i.exec(markup)?.[1]?.toLowerCase() ?? 'element'

/** Put new markup in the main's place, or give the component a new main if it lost it. */
function writeMain(
  store: ComponentCommandStore,
  def: ComponentDef,
  root: Element,
  css: string | undefined,
  replacedHead?: string[],
) {
  const frameHtml = def.mainFrameId && store.frame(def.mainFrameId) ? store.readHtml(def.mainFrameId) : undefined
  const rendered = serializeOuter(root)
  const located =
    frameHtml === undefined
      ? undefined
      : findMarked(frameHtml, DOOP_ATTR.component).find((found) => attrOf(found.el, DOOP_ATTR.component) === def.id)
  if (frameHtml === undefined || !located || !def.mainFrameId) {
    writeNewMain(store, def, rendered, css ?? def.rawCss)
    return
  }
  /* a main that becomes a table part gets a table around it where it stands; one that stops being
     one cannot stay in the row that holds it */
  const parent = located.el.parentNode && 'tagName' in located.el.parentNode ? located.el.parentNode.tagName : 'body'
  let text = rendered
  if (!fitsIn(rendered, parent)) {
    /* outside any table a new table can go where the main stood; inside one it would break it */
    if (isTablePart(rendered) && !isTableContext(parent)) text = tableScaffold(rendered)(rendered)
    else
      fail(
        `the main of “${def.name}” sits inside a <${parent}>, which cannot hold a <${leadingTagOf(rendered)}>: keep a root a <${parent}> can hold (it is a <${located.el.tagName}> now), or move the main out of the table first`,
      )
  }
  let html = splice(frameHtml, [{ start: located.start, end: located.end, text }])
  if (css !== undefined) html = withSourceCss(html, def.id, css)
  if (replacedHead) html = withHeadTags(html, replacedHead, def.head)
  store.writeFrame(def.mainFrameId, { html })
}

/** The main's frame is where a component's head tags are read from, so that is where new ones go. */
function withHeadTags(html: string, previous: string[], next: string[]): string {
  let out = html
  for (const tag of previous) if (!next.includes(tag)) out = out.replace(tag, '')
  const missing = next.filter((tag) => !out.includes(tag))
  if (!missing.length) return out
  return placeInHead(out, `${missing.join('\n')}\n`, 'end')
}

function withSourceCss(html: string, id: string, css: string): string {
  const block = `<style ${DOOP_ATTR.componentSource}="${id}">\n${css}\n</style>`
  const existing = firstBlock(html, 'style', new RegExp(`\\b${DOOP_ATTR.componentSource}="${id}"`, 'i'))
  if (existing) return html.slice(0, existing.start) + block + html.slice(existing.end)
  return placeInHead(html, `${block}\n`, 'end')
}

/** A component put back to one of its earlier revisions, as a new revision. */
export function restoreComponentVersionIn(store: ComponentCommandStore, ref: string, rev: number): UpdateResult {
  const def = requireComponent(store, ref)
  const snapshot = def.history.find((entry) => entry.rev === rev)
  if (!snapshot) {
    const kept = def.history.map((entry) => entry.rev).join(', ')
    fail(`revision ${rev} of “${def.name}” is not kept${kept ? ` — kept: ${kept}` : ''}`)
  }
  return store.unit(() =>
    updateComponentIn(store, def.id, {
      html: snapshot.template,
      css: snapshot.rawCss,
      head: snapshot.head,
      props: snapshot.props,
    }),
  )
}

/* ------------------------------------------------------------------ */
/* Deleting and restoring                                              */
/* ------------------------------------------------------------------ */

export interface DeleteResult {
  deleted: string
  component_id: string
  instances_kept: number
  frames: number
}

/**
 * Delete a component, softly: the definition is kept and marked deleted, and NO frame is
 * written. Its instances keep the markup they have, byte for byte, and stop following
 * anything; new uses are refused; a component built from it keeps rendering as it did. The
 * main's markup stays where it is, frozen (an edit to it is an edit to that frame only).
 * `restoreComponentIn` undoes it. Cutting the instances loose is its own act.
 */
export function deleteComponentIn(store: ComponentCommandStore, ref: string): DeleteResult {
  const already = deletedComponent(store, ref)
  if (already) fail(`“${already.name}” is already deleted — restore_component brings it back`)
  const def = requireComponent(store, ref)
  const usage = store.usage(def.id)
  const deleted: ComponentDef = { ...def, status: 'deleted', deletedAt: store.now(), deletedBy: store.by }
  store.saveComponent(deleted)
  store.broadcast(deleted)
  /* its instances keep the markup they have, and a frame holding a reference to it would be
     rendered from whatever its nested components are when next read: each frame using it is
     kept again, its instances of a deleted component written out (shared/frameRest.ts) */
  store.storeAgain(usage.frames.map((frame) => frame.id))
  const kept = usage.instances
  store.log(
    `deleted component “${def.name}”${kept ? `; ${kept} instance${kept === 1 ? ' keeps its' : 's keep their'} look` : ''}`,
  )
  return { deleted: def.name, component_id: def.id, instances_kept: kept, frames: usage.frames.length }
}

export interface RestoreResult {
  component: ComponentDef
  /** `kept`: its main was still on the canvas; `written`: a new main was made from the
   *  definition; `none`: it comes from a workspace library and has no main here */
  main: 'kept' | 'written' | 'none'
}

/** Bring a deleted component back. Its instances were never changed, so they follow it again
 *  as they are. The main is the markup that still carries its marker if any does (edits made
 *  to it while the component was deleted become a new revision, like any edit of a main);
 *  otherwise a main is written from the kept definition. One unit, as the caller runs it:
 *  when no main can be written (the work budget) it stays deleted, not half back. */
export function restoreComponentIn(store: ComponentCommandStore, ref: string): RestoreResult {
  const def = deletedComponent(store, ref)
  if (!def) {
    const active = activeComponent(store, ref)
    fail(
      active
        ? `“${active.name}” is not deleted, so there is nothing to restore`
        : `no deleted component “${ref}” on this canvas`,
    )
  }
  checkCapacity(store)
  const candidates = def.mainFrameId ? [def.mainFrameId, ...store.frameIds()] : store.frameIds()
  const home = candidates.find((frameId) => store.frameHoldsMain(frameId, def.id))
  /* the main is written as it is: one that cannot be read on this canvas is never written empty */
  const homeHtml = home === undefined || def.source?.library ? undefined : store.readHtml(home)
  if (home !== undefined && !def.source?.library && homeHtml === undefined)
    fail(`the main of “${def.name}” (frame ${home}) cannot be read on this canvas, so it was not restored`)
  const { status: _status, deletedAt: _deletedAt, deletedBy: _deletedBy, ...kept } = def
  const active: ComponentDef = {
    ...kept,
    /* its name may have been given to another component since */
    name: freeNameIn(store.components(), def.name, 'restored'),
    mainFrameId: home ?? null,
    updatedAt: store.now(),
    updatedBy: store.by,
  }
  if (active.communityOrigin && communityCopy(store.components(), active.communityOrigin)) delete active.communityOrigin
  store.saveComponent(active)
  let main: RestoreResult['main'] = 'none'
  if (active.source?.library) main = 'none'
  else if (home !== undefined && homeHtml !== undefined) {
    /* an ordinary write of the frame as it is: the main is read again, so what it holds
       now and the definition agree, and a difference reaches the instances */
    store.writeFrame(home, { html: homeHtml })
    main = 'kept'
  } else {
    writeMain(store, active, alignedRoot(active.template, active), undefined)
    main = 'written'
  }
  const component = requireComponent(store, def.id)
  store.broadcast(component)
  store.log(`restored component “${component.name}”`)
  return { component, main }
}

/* ------------------------------------------------------------------ */
/* Instances                                                           */
/* ------------------------------------------------------------------ */

type InstancePosition = 'append' | 'prepend' | 'before' | 'after'

export interface InsertInput {
  frameId: string
  component: string
  props?: Record<string, string>
  /** inside or beside this element (a data-doop-id or selector); the page body when unset */
  target?: string
  position?: InstancePosition
}

function useFor(def: ComponentDef, props: Record<string, string> | undefined, instanceId = ''): string {
  const state = { instanceId, componentId: def.id, rev: renderRevOf(def), overrides: props ? { props } : {} }
  return useMarkup(def.name, state, def, undefined)
}

/** An instance of a component placed in a frame, and its id when that can be read back. */
export function insertInstanceIn(
  store: InstanceCommandStore,
  input: InsertInput,
): { frame: Frame; instanceId: string } {
  const def = requireComponent(store, input.component)
  const frame = requireFrame(store, input.frameId)
  const markup = useFor(def, input.props)
  const position = input.position ?? 'append'
  const html = insertAt(frame.html, markup, input.target, position)
  const before = new Set(instanceIds(frame.html))
  const next = store.writeFrame(frame.id, { html })
  if (!next) fail('frame not found')
  /* the instance is placed: if its id cannot be read back within budget, get_frame has it */
  const instanceId = store.optional(() => instanceIds(next.html).find((id) => !before.has(id))) ?? ''
  return { frame: next, instanceId }
}

function instanceIds(html: string): string[] {
  return findMarked(html, DOOP_ATTR.instance).flatMap((found) => attrOf(found.el, DOOP_ATTR.id) ?? [])
}

function insertAt(html: string, markup: string, target: string | undefined, position: InstancePosition): string {
  if (target) {
    const doc = parseHtml(html, { sourceCodeLocationInfo: true })
    const el = findElement(doc, target)
    const location = el?.sourceCodeLocation
    if (!location) fail(`no element “${target}” in this frame — use a data-doop-id from get_frame`)
    if (position === 'before')
      return splice(html, [{ start: location.startOffset, end: location.startOffset, text: markup }])
    if (position === 'after')
      return splice(html, [{ start: location.endOffset, end: location.endOffset, text: markup }])
    if (!location.startTag) fail('that element has no source tag to insert into')
    if (position === 'prepend')
      return splice(html, [{ start: location.startTag.endOffset, end: location.startTag.endOffset, text: markup }])
    const at = location.endTag?.startOffset ?? location.endOffset
    return splice(html, [{ start: at, end: at, text: markup }])
  }
  const body = bodySlots(html)
  const at = (position === 'prepend' ? body.openEnd : undefined) ?? body.close ?? html.length
  return splice(html, [{ start: at, end: at, text: markup }])
}

export interface InstanceChange {
  instanceId: string
  /** merged over current props; "" clears one back to the component's value */
  props?: Record<string, string>
  /** merged per part: { "<part key>": { style: { color: "red" }, text: "…", hidden: true } } */
  overrides?: Record<string, PartOverride>
  /** true clears everything; a list clears those parts */
  reset?: boolean | string[]
  detach?: boolean
}

function applyChange(state: InstanceOverrides, change: InstanceChange): InstanceOverrides {
  let parts = { ...state.parts }
  let props = { ...state.props }
  if (change.reset === true) {
    parts = {}
    props = {}
  } else if (Array.isArray(change.reset)) for (const key of change.reset) delete parts[key]
  for (const [name, value] of Object.entries(change.props ?? {})) {
    if (value === '') delete props[name]
    else props[name] = value
  }
  for (const [key, part] of Object.entries(change.overrides ?? {})) parts[key] = { ...parts[key], ...part }
  return {
    ...(Object.keys(props).length ? { props } : {}),
    ...(Object.keys(parts).length ? { parts } : {}),
  }
}

function validateProps(def: ComponentDef, props: Record<string, string> | undefined) {
  for (const [name, value] of Object.entries(props ?? {})) {
    const prop = def.props.find((candidate) => candidate.name === name)
    if (!prop)
      fail(`${def.name} has no prop “${name}” — it has ${def.props.map((p) => p.name).join(', ') || 'no props'}`)
    if (value !== '' && prop.type === 'enum' && prop.options?.length && !prop.options.includes(value))
      fail(`${def.name}: "${value}" is not a value of ${name} — use ${prop.options.join(' | ')}`)
  }
}

/** Every instance of one component in this markup cut loose with its look, nested ones and
 *  ones without an id included: the background queue's detach turn (server/canvas/components/componentActions.ts
 *  `detachInFrame`), and `detachComponents` of `change-instances` on any host. */
function detachAllOf(html: string, def: ComponentDef): { html: string; count: number } {
  let next = html
  let count = 0
  for (;;) {
    const found = findAllMarked(next, DOOP_ATTR.instance).filter((el) => attrOf(el.el, DOOP_ATTR.instance) === def.id)
    if (!found.length) return { html: count ? withDetachedCss(next, def) : next, count }
    const batch = innermost(found)
    count += batch.length
    next = splice(
      next,
      batch.map((located) => ({ start: located.start, end: located.end, text: detachedMarkup(located.el, def) })),
    )
  }
}

/** Instances in one frame changed in one write however many change, so the whole batch is one
 *  undo step: props, overrides, resets, detaching. `detachComponents`: every instance of these
 *  components in the frame cut loose first, by component (a detach-all's turn), whether or not
 *  it carries an id; `detached` counts them. */
export function changeInstancesIn(
  store: InstanceCommandStore,
  frameId: string,
  changes: readonly InstanceChange[],
  detachComponents: readonly string[] = [],
): { frame: Frame; missing: string[]; detached?: number } {
  const pending = new Map<string, InstanceChange>()
  for (const change of changes) {
    if (pending.has(change.instanceId))
      fail(`Instance “${change.instanceId}” occurs twice. Combine all its changes in one entry.`)
    pending.set(change.instanceId, change)
  }
  const frame = requireFrame(store, frameId)
  const ctx = contextFor(store)
  const seen = new Set<string>()
  let html = frame.html
  let detached = 0
  for (const id of detachComponents) {
    const def = ctx.find(id)
    if (!def) continue
    const cut = detachAllOf(html, def)
    html = cut.html
    detached += cut.count
  }
  /* innermost first, a pass at a time: a change inside an instance is read back by the one around it */
  while (pending.size) {
    const found = findAllMarked(html, DOOP_ATTR.instance).filter((el) => pending.has(attrOf(el.el, DOOP_ATTR.id) ?? ''))
    if (!found.length) break
    // A legacy row can contain two distinct instances with the same ID.
    const targets = new Set<string>()
    for (const { el } of found) {
      const id = attrOf(el, DOOP_ATTR.id)!
      if (targets.has(id)) fail(`Multiple instances have ID “${id}”. Give each one a unique ID before editing.`)
      targets.add(id)
    }
    const edits: { start: number; end: number; text: string }[] = []
    const detached: ComponentDef[] = []
    for (const located of innermost(found)) {
      const id = attrOf(located.el, DOOP_ATTR.id) ?? ''
      const change = pending.get(id)!
      pending.delete(id)
      seen.add(id)
      const def = ctx.find(attrOf(located.el, DOOP_ATTR.instance)!)
      if (change.detach) {
        if (def) detached.push(def)
        edits.push({ start: located.start, end: located.end, text: detachedMarkup(located.el, def) })
        continue
      }
      if (!def) continue
      if (isDeleted(def))
        fail(
          `“${def.name}” was deleted, so this instance no longer follows anything and cannot take props or overrides. Restore the component (restore_component), or detach the instance and edit it as plain markup.`,
        )
      const state = readInstance(located.el, ctx.atRev(def.id, Number(attrOf(located.el, DOOP_ATTR.rev))) ?? def, ctx)
      if (!state) continue
      validateProps(def, change.props)
      const refusal = nestedPartRefusal(def, change.overrides, ctx)
      if (refusal) fail(refusal)
      const rendered = renderInstance(def, def, applyChange(state.overrides, change), id, { ctx, stack: [] })
      if (!rendered) continue
      /* below another instance, this root is that instance's part */
      const part = attrOf(located.el, DOOP_ATTR.part)
      if (part) setAttr(rendered, DOOP_ATTR.part, part)
      edits.push({ start: located.start, end: located.end, text: serializeOuter(rendered) })
    }
    html = detached.reduce(withDetachedCss, splice(html, edits))
  }
  if (store.agent) refuseUnclosedUses(ctx.issues)
  const next = html !== frame.html ? store.writeFrame(frame.id, { html }) : frame
  if (!next) fail('frame not found')
  return {
    frame: next,
    missing: changes.map((change) => change.instanceId).filter((id) => !seen.has(id)),
    ...(detachComponents.length ? { detached } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* The commands                                                        */
/* ------------------------------------------------------------------ */

/** The component commands as a host that keeps the canvas takes them. `by` is the writer's
 *  name; `ids` the ids the command writes under (`CommandIds`). `libraryChecked`: the sender
 *  has resolved what the canvas's workspace libraries publish of the names the command needs,
 *  so a name the canvas lacks is unknown; without it, a host that cannot take components up
 *  from a library refuses a command that names one it lacks (actors/actorComponentStore.ts). */
export type ComponentCommand = (
  | { type: 'create-component'; from: ({ kind: 'html' } & CreateFromHtml) | ({ kind: 'element' } & CreateFromElement) }
  | { type: 'create-components'; entries: CreateFromHtml[] }
  | { type: 'update-component'; component: string; input: UpdateInput }
  | { type: 'delete-component'; component: string }
  | { type: 'restore-component'; component: string }
  | { type: 'restore-component-version'; component: string; rev: number }
  | { type: 'insert-instance'; input: InsertInput }
  | { type: 'change-instances'; frameId: string; changes: InstanceChange[]; detachComponents?: string[] }
) & { by: string; ids?: CommandIds; libraryChecked?: boolean; agent?: boolean }

type ComponentCommandType = ComponentCommand['type']

const COMPONENT_COMMAND_TYPES: readonly string[] = [
  'create-component',
  'create-components',
  'update-component',
  'delete-component',
  'restore-component',
  'restore-component-version',
  'insert-instance',
  'change-instances',
] satisfies ComponentCommandType[]

/** What a command came to: what the server's entry answers of it, data only. */
export type ComponentOutcome =
  | { type: 'create-component'; created: CreateResult }
  | { type: 'create-components'; entries: CreatedEntry[] }
  | { type: 'update-component'; result: UpdateResult }
  | { type: 'delete-component'; result: DeleteResult }
  | { type: 'restore-component'; result: RestoreResult }
  | { type: 'insert-instance'; frame: Frame; instanceId: string }
  | { type: 'change-instances'; frame: Frame; missing: string[]; detached?: number }

/** Run a component command over a store, as the server's local host runs it, its element ids
 *  and part keys drawn from the stream its ids seed. A refusal is a `ComponentError` thrown out
 *  of here; nothing is rolled back here: whoever runs it runs it in a transaction. The command
 *  is one already checked where it arrived (`checkComponentCommand`). */
export function runComponentCommand(store: ComponentCommandStore, command: ComponentCommand): ComponentOutcome {
  return withIdStream(store.ids.seed, () => runChecked(store, command))
}

function runChecked(store: ComponentCommandStore, command: ComponentCommand): ComponentOutcome {
  switch (command.type) {
    case 'create-component': {
      const { from } = command
      if (from.kind === 'html') {
        const { kind: _kind, ...input } = from
        return { type: command.type, created: store.unit(() => createFromHtml(store, input)) }
      }
      const { kind: _kind, ...input } = from
      return { type: command.type, created: store.unit(() => createFromElement(store, input)) }
    }
    case 'create-components':
      return { type: command.type, entries: createComponentsIn(store, command.entries) }
    case 'update-component':
      return {
        type: command.type,
        result: store.unit(() => updateComponentIn(store, command.component, command.input)),
      }
    case 'restore-component-version':
      return {
        type: 'update-component',
        result: restoreComponentVersionIn(store, command.component, command.rev),
      }
    case 'delete-component':
      return { type: command.type, result: store.unit(() => deleteComponentIn(store, command.component)) }
    case 'restore-component':
      return { type: command.type, result: store.unit(() => restoreComponentIn(store, command.component)) }
    case 'insert-instance':
      return { type: command.type, ...store.unit(() => insertInstanceIn(store, command.input)) }
    case 'change-instances':
      return {
        type: command.type,
        ...store.unit(() => changeInstancesIn(store, command.frameId, command.changes, command.detachComponents)),
      }
  }
}

/* ------------------------------------------------------------------ */
/* A command's shape, checked where it arrives                         */
/* ------------------------------------------------------------------ */

function text(value: unknown, what: string, required = true) {
  if (value === undefined && !required) return
  if (typeof value !== 'string' || (required && !value)) throw new InvalidCommandError(`${what} is not a string`)
}

function idList(value: unknown, what: string) {
  if (value === undefined) return
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && id))
    throw new InvalidCommandError(`${what} is not a list of ids`)
}

function checkHtmlInput(input: unknown, what: string) {
  if (!isRecord(input)) throw new InvalidCommandError(`${what} is not an object`)
  if (typeof input.name !== 'string') throw new InvalidCommandError(`${what} has no name`)
  if (typeof input.html !== 'string') throw new InvalidCommandError(`${what} has no html`)
  text(input.css, `${what}.css`, false)
  for (const size of ['width', 'height'] as const)
    if (input[size] !== undefined && !Number.isFinite(input[size]))
      throw new InvalidCommandError(`${what}.${size} is not a finite number`)
}

function checkElementInput(input: unknown, what: string) {
  if (!isRecord(input)) throw new InvalidCommandError(`${what} is not an object`)
  if (typeof input.name !== 'string') throw new InvalidCommandError(`${what} has no name`)
  text(input.frameId, `${what}.frameId`)
  text(input.element, `${what}.element`)
}

/** The ids a command writes under, as they arrive (`CommandIds`): absent, or an object of id
 *  lists, a page id and a seed. Every command that takes them checks them here. */
export function checkCommandIds(ids: unknown): asserts ids is CommandIds | undefined {
  if (ids === undefined) return
  if (!isRecord(ids)) throw new InvalidCommandError('ids is not an object')
  idList(ids.components, 'ids.components')
  idList(ids.frames, 'ids.frames')
  text(ids.page, 'ids.page', false)
  text(ids.seed, 'ids.seed', false)
}

/** A component command as it arrives (over the network, as JSON): one of these, of its shape,
 *  or an `InvalidCommandError` saying what is wrong, before anything is read or written. What
 *  an agent may get wrong inside it (a prop, a name, a position) is the command's to refuse. */
export function checkComponentCommand(command: unknown): asserts command is ComponentCommand {
  if (!isRecord(command)) throw new InvalidCommandError('not an object')
  if (typeof command.by !== 'string') throw new InvalidCommandError('no writer')
  if (command.libraryChecked !== undefined && typeof command.libraryChecked !== 'boolean')
    throw new InvalidCommandError('libraryChecked is not a boolean')
  if (command.agent !== undefined && typeof command.agent !== 'boolean')
    throw new InvalidCommandError('agent is not a boolean')
  checkCommandIds(command.ids)
  switch (command.type) {
    case 'create-component': {
      const from = command.from
      if (!isRecord(from)) throw new InvalidCommandError('create-component has no source')
      if (from.kind === 'html') return checkHtmlInput(from, 'from')
      if (from.kind === 'element') return checkElementInput(from, 'from')
      throw new InvalidCommandError('from is neither html nor an element')
    }
    case 'create-components':
      if (!Array.isArray(command.entries)) throw new InvalidCommandError('create-components has no entries')
      command.entries.forEach((entry, at) => checkHtmlInput(entry, `entries[${at}]`))
      return
    case 'update-component':
      text(command.component, 'component')
      if (!isRecord(command.input)) throw new InvalidCommandError('update-component has no input')
      return
    case 'delete-component':
    case 'restore-component':
      return text(command.component, 'component')
    case 'restore-component-version':
      text(command.component, 'component')
      if (!Number.isInteger(command.rev)) throw new InvalidCommandError('rev is not a whole number')
      return
    case 'insert-instance':
      if (!isRecord(command.input)) throw new InvalidCommandError('insert-instance has no input')
      text(command.input.frameId, 'input.frameId')
      text(command.input.component, 'input.component')
      return
    case 'change-instances':
      text(command.frameId, 'frameId')
      if (!Array.isArray(command.changes) || !command.changes.every((change) => isRecord(change)))
        throw new InvalidCommandError('change-instances has no list of changes')
      if (
        command.detachComponents !== undefined &&
        (!Array.isArray(command.detachComponents) || !command.detachComponents.every((id) => typeof id === 'string'))
      )
        throw new InvalidCommandError('detachComponents is not a list of component ids')
      return
  }
  throw new InvalidCommandError(`unknown type ${String(command.type)}`)
}

/** Is this one of these commands (by its type alone)? */
export function isComponentCommand(command: { type?: unknown }): boolean {
  return COMPONENT_COMMAND_TYPES.includes(command.type as string)
}
