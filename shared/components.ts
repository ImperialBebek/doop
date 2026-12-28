/**
 * Components: one design used in many places. A component's main is an ordinary
 * element in a frame, marked `data-doop-component`. An instance is that markup
 * written out in full in the frame that uses it, marked `data-doop-instance`, so
 * everything that reads frame HTML (the iframe, exports, screenshots, comments,
 * the Layers panel) needs no idea components exist. Agents read and write the
 * short form, `<doop-use component="Button" label="Buy"></doop-use>`, and it is
 * also how a frame's row keeps an instance at rest (server/canvas/frames/frameRest.ts).
 * See .context/reference/component-model.md.
 */

import { sameMarkup } from './attrAngles.ts'
import { DOOP_ATTR_PREFIX } from './doopAttrs.ts'

export const USE_TAG = 'doop-use'
export const MAX_COMPONENTS = 500
export const MAX_COMPONENT_HISTORY = 20
export const MAX_COMPONENT_NAME = 80
export const MAX_COMPONENT_DESCRIPTION = 1000
/** templates inside templates: a component inside itself is refused, and so is a chain this long */
export const MAX_NESTING_DEPTH = 8
/** instances inside instances however they got there, slot content included: the render stops here */
export const MAX_INSTANCE_DEPTH = 32
/** the most a component's preview sheet grows to a side: an image model takes 8000px at most */
export const MAX_PREVIEW_SIDE = 7000
/** what a preview sheet posts to the page showing it, with the size it laid out at */
export const PREVIEW_SIZE_MESSAGE = 'doop:preview-size'

export const PROP_TYPES = ['text', 'image', 'link', 'enum', 'boolean'] as const
type ComponentPropType = (typeof PROP_TYPES)[number]

export interface ComponentProp {
  /** lowercase, since it doubles as an HTML attribute on `<doop-use>` */
  name: string
  type: ComponentPropType
  /** enum and boolean only: text-like defaults are the template's own content */
  default?: string
  /** enum only */
  options?: string[]
  description?: string
}

/** The writer needs both sides of a reversible edit to be valid. A
 * stale variant or a missing default needs the compatible editor. */
export function choiceDefault(prop: ComponentProp, assigned: string | undefined) {
  const valid = (value: string) =>
    prop.type === 'enum'
      ? prop.options?.includes(value)
      : prop.type === 'boolean' && (value === 'true' || value === 'false')
  if (prop.default !== undefined && valid(prop.default) && (assigned === undefined || valid(assigned)))
    return prop.default
}

export interface ComponentSlot {
  name: string
  /** component names or ids a person or agent should reach for; guidance, not a limit */
  suggested: string[]
}

/** Where this component lives in code: the handoff for an agent turning a design into a repo's own components. */
export interface ComponentCode {
  /** source file or package, `src/components/ui/button.tsx` or `@acme/ui` */
  path?: string
  /** export name, `Button` */
  name?: string
  /** free-form usage or a prop mapping */
  snippet?: string
}

export interface ComponentSnapshot {
  rev: number
  /** the revision this state last changed what an instance is rendered from (see
   *  `ComponentDef.renderRev`); absent means `rev` */
  renderRev?: number
  template: string
  rawCss: string
  head: string[]
  props: ComponentProp[]
  savedAt: number
  savedBy: string
}

export interface ComponentDef {
  id: string
  name: string
  description: string
  /** compact main markup: the root and every element keyed, nested instances as `<doop-use>` */
  template: string
  /** scoped to the instance root; goes in the head of every frame using this */
  css: string
  /** the same rules unscoped: what a regenerated main's own stylesheet holds */
  rawCss: string
  /** stylesheet and font tags the design relies on */
  head: string[]
  props: ComponentProp[]
  slots: ComponentSlot[]
  rev: number
  /** the newest revision at which what an instance is rendered from (the template and the
   *  props) last changed. A revision of the rules alone (stylesheet, head tags) raises
   *  `rev` and leaves this: every revision from `renderRev` to `rev` renders the same
   *  markup, an instance is marked with `renderRev`, and it is behind only when its mark
   *  is older. Absent means `rev`. Set by the store on every save (`store.saveComponent`). */
  renderRev?: number
  /** the frame whose element is the main; null once that element is gone */
  mainFrameId: string | null
  code?: ComponentCode
  /** imported from a library canvas: pulled on request, never pushed. `library`
   *  marks a link to a workspace library's published snapshot: such a component
   *  has no main here, and is changed on its library canvas. */
  source?: { canvasId: string; componentId: string; rev: number; library?: true }
  /** Identifies an independent copy for subsequent Community selections. Never followed for updates. */
  communityOrigin?: { canvasId: string; componentId: string }
  /** recent earlier states, newest last: rollback and three-way merge of stale saves */
  history: ComponentSnapshot[]
  /** `deleted` is a soft delete: the definition is kept and frozen, its instances keep
   *  their markup and stop following it, new uses are refused, and it can be restored.
   *  Absent means active. */
  status?: 'active' | 'deleted'
  deletedAt?: number
  deletedBy?: string
  createdAt: number
  updatedAt: number
  updatedBy: string
}

/** A definition as browsers and the native apps get it (room `init`, `component` messages,
 *  REST): without its earlier revisions, which only the server merges against. The editor
 *  reads them on request: `GET /api/canvases/:id/components/:componentId/revisions`. */
export type WireComponentDef = Omit<ComponentDef, 'history' | 'communityOrigin'>

export function wireComponent(def: ComponentDef): WireComponentDef {
  const { history: _history, communityOrigin: _origin, ...wire } = def
  return wire
}

/** A canvas as a browser gets it: its components without their earlier revisions. */
export function withWireComponents<C extends { components?: ComponentDef[] }>(
  canvas: C,
): Omit<C, 'components'> & { components?: WireComponentDef[] } {
  const { components, ...rest } = canvas
  return components ? { ...rest, components: components.map(wireComponent) } : rest
}

/** The revision an instance of this state is marked with: where its markup last changed. */
export function renderRevOf(state: { rev: number; renderRev?: number }): number {
  return state.renderRev ?? state.rev
}

/**
 * A fault of whatever holds the canvas (its storage could not be read), which can surface in
 * the middle of the engine's work: a canvas actor reads a definition's earlier states when
 * the engine first asks for them. It is not a failure of any markup. Every place that turns
 * a failed render into placeholders, or leaves instances as they were, lets it through, so
 * it fails the call it happened in and nobody is shown a lost component for it.
 */
export class HostFault extends Error {}

/**
 * The definition a reference means: the one with that id, else, by name (whatever its case),
 * the one that is not deleted, else, of several deleted ones under the name, the first made
 * (`createdAt`, then id). The one rule everywhere a reference is resolved, in the engine,
 * the write pipeline and on the server, so they cannot disagree. It goes by what the
 * definitions say, never by where they stand in the list: holders of a canvas's components
 * list them differently (the server's memory as they were added, and by name once it has
 * been restarted; a canvas actor by its rows), and must all read the same one. A canvas
 * has at most one definition that is not deleted under a name, so the last clause only
 * decides between deleted ones: a reference to one of those is refused in a write, and on
 * a read of stored HTML, which still renders it, it names its component by id.
 */
export function findComponent<
  T extends { id: string; name: string; status?: ComponentDef['status']; createdAt?: number },
>(defs: readonly T[], ref: string): T | undefined {
  const byId = defs.find((def) => def.id === ref)
  if (byId) return byId
  const wanted = ref.trim().toLowerCase()
  const named = defs.filter((def) => def.name.toLowerCase() === wanted)
  const live = named.find((def) => !isDeleted(def))
  if (live) return live
  return named.reduce<T | undefined>((first, def) => {
    if (!first) return def
    const made = (def.createdAt ?? 0) - (first.createdAt ?? 0)
    return made < 0 || (made === 0 && def.id < first.id) ? def : first
  }, undefined)
}

/** Do two states of a component render the same instance markup? */
export function rendersSame(
  a: Pick<ComponentDef, 'template' | 'props'>,
  b: Pick<ComponentDef, 'template' | 'props'>,
): boolean {
  return (
    sameMarkup(a.template, b.template) && (a.props === b.props || JSON.stringify(a.props) === JSON.stringify(b.props))
  )
}

/** Set a definition's `renderRev` as it is saved: where it stood when this state renders
 *  what the one it replaces did, else this revision. Decided where a definition is saved (the server's store, a canvas
 *  actor's: actors/actorWriteStore.ts), the one place every save passes, since a revision is opened before its content is known (`bumpRevision`,
 *  then the main's write). The definition is the caller's own fresh object. */
export function markRenderRev(def: ComponentDef, replaced: ComponentDef | undefined) {
  const carried = replaced ? (rendersSame(replaced, def) ? renderRevOf(replaced) : def.rev) : renderRevOf(def)
  if (carried < def.rev) def.renderRev = carried
  else delete def.renderRev
}

/** What a component rendered from at the revision an instance is marked with: the
 *  definition itself when that revision renders as it does now, else the kept state
 *  whose span of revisions (`renderRev`..`rev`) holds the mark. Rules-only revisions use
 *  up kept history without moving a mark out of reach: a span is found by any of its
 *  revisions. Undefined when no kept state covers it. */
export function stateAtRev<D extends Pick<ComponentDef, 'rev' | 'renderRev' | 'template' | 'props' | 'history'>>(
  def: D,
  rev: number,
): D | (Pick<ComponentSnapshot, 'template' | 'props'> & { rev: number }) | undefined {
  if (rev > def.rev) return undefined
  if (rev >= renderRevOf(def)) return rev === renderRevOf(def) ? def : { rev, template: def.template, props: def.props }
  const kept = def.history.find((entry) => renderRevOf(entry) <= rev && rev <= entry.rev)
  return kept ? { rev, template: kept.template, props: kept.props } : undefined
}

export function isDeleted(def: Pick<ComponentDef, 'status'> | undefined): boolean {
  return def?.status === 'deleted'
}

/** A definition with no markup: a row that lost its content (an older write landing last,
 *  2026-11-11). Nothing can be rendered from it, so its instances are left exactly as they
 *  are, stylesheet included, until its main is written again and gives it back its markup. */
export function isHollow(def: Pick<ComponentDef, 'template'> | undefined): boolean {
  return def !== undefined && !def.template.trim()
}

/** The components of a canvas that are in use: everything but the soft-deleted. */
export function activeComponents<T extends Pick<ComponentDef, 'status'>>(defs: readonly T[] | undefined): T[] {
  return (defs ?? []).filter((def) => !isDeleted(def))
}

/** A component as its workspace library last published it. Canvases in the
 *  workspace use this snapshot, never the library canvas's live definition, so
 *  work in progress there reaches nobody until it is published. */
export interface LibraryComponent {
  /** the library canvas */
  canvasId: string
  id: string
  name: string
  description: string
  template: string
  css: string
  rawCss: string
  head: string[]
  props: ComponentProp[]
  slots: ComponentSlot[]
  code?: ComponentCode
  /** nested components this one is built from that come from ANOTHER library,
   *  by component id → that library's canvas: recorded at publish time, so a
   *  canvas taking this up follows the same library the publisher did. Ones
   *  from this same library are not listed. */
  nested?: Record<string, string>
  /** this publication's version: the library canvas's revision when taken, raised
   *  past the last publication's when a change left that revision alone */
  rev: number
  publishedAt: number
  publishedBy: string
}

/** What publishing would do to one component of a library canvas. */
export type LibraryChange = 'new' | 'changed' | 'unchanged' | 'removed'

/** One template element's overrides on one instance. A value of null removes what the template set. */
export interface PartOverride {
  attrs?: Record<string, string | null>
  style?: Record<string, string | null>
  /** the element rendered as another tag: a `<button>` turned into an `<a>` */
  tag?: string
  text?: string
  /** children replaced wholesale: an edit no finer override can hold */
  html?: string
  hidden?: boolean
  /** a slot's content, compact */
  slot?: string
  /** a nested instance's own state */
  use?: InstanceOverrides
  /** The child holds local differences over the props and slot fills assigned by its parent.
   * Older use records replace the entire child assignment. */
  inheritProps?: true
  /** a nested instance shown as another component than the template's (Figma's instance swap):
   *  that component's id. `use` is then that component's state. */
  swap?: string
}

export interface InstanceOverrides {
  props?: Record<string, string>
  parts?: Record<string, PartOverride>
}

export const COMPONENT_ISSUE_CODES = [
  'unknown_component',
  'deleted_component',
  'unknown_prop',
  'invalid_prop_value',
  'nesting_cycle',
  'unknown_main',
  'instance_removed',
  'too_deep',
  'library_ambiguous',
  'ignored_attribute',
  'css_not_kept',
  'css_unmatched',
  'css_not_read',
  'empty_template',
  'unclosed_use',
  'binding_carried',
  'prop_unbound',
] as const
export type ComponentIssueCode = (typeof COMPONENT_ISSUE_CODES)[number]

/** Something an agent should hear about instead of finding out from a screenshot. */
export interface ComponentIssue {
  code: ComponentIssueCode
  message: string
  /** `unclosed_use`: the component the open tag names, as written */
  component?: string
  /** `unclosed_use` in slot or override content, which is whole: no later stream chunk closes it */
  inOverride?: boolean
}

/** Names passed through from the containing template in an expanded instance. */
export function inheritedNames(raw: string): string[] | undefined {
  try {
    const names: unknown = JSON.parse(raw)
    if (Array.isArray(names) && names.every(isPropName)) return names
  } catch {
    // An unrecognized marker cannot prove inheritance.
  }
}

const PROP_NAME = /^[a-z][a-z0-9-]{0,39}$/
/* a prop doubles as an attribute on `<doop-use>`, and these already mean something there */
const RESERVED_PROP_NAMES = new Set(['component', 'id', 'class', 'style', 'overrides', 'slot'])

export function isPropName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    PROP_NAME.test(value) &&
    !RESERVED_PROP_NAMES.has(value) &&
    !value.startsWith(DOOP_ATTR_PREFIX)
  )
}

/** `Primary Button!` → `primary-button`: what a label becomes as a prop. */
export function toPropName(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 40)
  return isPropName(slug) ? slug : 'value'
}

export type Condition = { prop: string; equals?: string; negate: boolean }

export function parseCondition(value: string): Condition | null {
  const text = value.trim()
  const match = /^(!?)([a-z][a-z0-9-]*)(?:(!?=)(.*))?$/.exec(text)
  if (!match) return null
  const [, bang, prop, operator, equals] = match
  if (!prop) return null
  if (operator) return { prop, equals: (equals ?? '').trim(), negate: operator === '!=' }
  return { prop, negate: bang === '!' }
}

export function conditionHolds(condition: Condition, value: string | undefined): boolean {
  const holds = condition.equals !== undefined ? value === condition.equals : value !== undefined && value !== 'false'
  return condition.negate ? !holds : holds
}

export interface Binding {
  /** the attribute, `style.<property>` or `--custom-property` a prop fills; null for the text */
  target: string | null
  prop: string
}

/** What a bare binding (`data-doop-prop="photo"`) fills on an element that holds no text:
 *  an image's source, a field's value. Elsewhere a bare binding is the text. */
const BARE_TARGET = new Map([
  ['img', 'src'],
  ['source', 'src'],
  ['video', 'src'],
  ['audio', 'src'],
  ['iframe', 'src'],
  ['embed', 'src'],
  ['input', 'value'],
])

/** The bindings in a data-doop-prop value. Pass the element's tag so a bare name on an <img>
 *  binds its src: as text it would fill nothing, and the prop would silently do nothing. */
export function parseBindings(value: string, tagName?: string): Binding[] {
  const bare = (tagName && BARE_TARGET.get(tagName.toLowerCase())) ?? null
  const bindings: Binding[] = []
  for (const piece of value.split(',')) {
    const text = piece.trim()
    if (!text) continue
    const at = text.lastIndexOf(':')
    const prop = (at === -1 ? text : text.slice(at + 1)).trim()
    if (!isPropName(prop)) continue
    bindings.push({ target: at === -1 ? bare : text.slice(0, at).trim().toLowerCase(), prop })
  }
  return bindings
}

/** The inspector and agent reader must agree about which single binding
 * supplies the inherited value. Never infer an image from an iframe src. */
export function directBindings<T extends { tagName: string }>(
  props: readonly ComponentProp[],
  elements: Iterable<T>,
  marker: (element: T) => string | null | undefined,
) {
  const types = new Map(props.map(({ name, type }) => [name, type]))
  const result = new Map<string, { element: T; target: string | null }>()
  const seen = new Set<string>()
  for (const element of elements) {
    const tag = element.tagName.toLowerCase()
    const bindings = parseBindings(marker(element) ?? '', tag)
    if (!bindings.length) continue
    const counts = new Map<string | null, number>()
    for (const { target } of bindings) counts.set(target, (counts.get(target) ?? 0) + 1)
    for (const { prop, target } of bindings) {
      if (seen.has(prop)) {
        result.delete(prop)
        continue
      }
      seen.add(prop)
      if (counts.get(target) !== 1) continue
      const type = types.get(prop)
      if (
        (type === 'text' && target === null) ||
        (type === 'link' && tag === 'a' && target === 'href') ||
        (type === 'image' && tag === 'img' && target === 'src')
      ) {
        result.set(prop, { element, target })
      }
    }
  }
  return result
}

/** `a: b; c: url(x;y)` → an ordered map, leaving semicolons in parens and quotes alone. */
export function parseStyle(value: string | undefined): Map<string, string> {
  const styles = new Map<string, string>()
  if (!value) return styles
  let depth = 0
  let quote = ''
  let start = 0
  const add = (end: number) => {
    const piece = value.slice(start, end)
    const colon = piece.indexOf(':')
    if (colon <= 0) return
    const name = piece.slice(0, colon).trim()
    const body = piece.slice(colon + 1).trim()
    if (name && body) styles.set(name.startsWith('--') ? name : name.toLowerCase(), body)
  }
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (quote) {
      if (char === quote && value[i - 1] !== '\\') quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ';' && depth === 0) {
      add(i)
      start = i + 1
    }
  }
  add(value.length)
  return styles
}

export function serializeStyle(styles: Map<string, string>): string {
  return [...styles].map(([name, value]) => `${name}: ${value}`).join('; ')
}

/** Key-sorted JSON: identical state serializes identically, so an unchanged instance writes nothing. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const record = entry as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    )
  })
}

/** The one-line signature agents scan: `Button(label: text, tone: primary|ghost = primary) slots: icon`. */
export function componentSignature(def: Pick<ComponentDef, 'name' | 'props' | 'slots'>): string {
  const props = def.props.map((prop) => {
    const type = prop.type === 'enum' ? (prop.options ?? []).join('|') : prop.type
    return `${prop.name}: ${type}${prop.default !== undefined ? ` = ${prop.default}` : ''}`
  })
  const slots = def.slots.length ? ` slots: ${def.slots.map((slot) => slot.name).join(', ')}` : ''
  return `${def.name}(${props.join(', ')})${slots}`
}

/** A component whose main was in a frame that is gone: its main is now `mainFrameId` (another
 *  frame carrying its marker) or none, so the catalog never hands out a frame that is gone. A
 *  change to the definition, not a new revision. */
export function releasedMain(def: ComponentDef, mainFrameId: string | null, now: number, by: string): ComponentDef {
  return { ...def, mainFrameId, updatedAt: now, updatedBy: by }
}

// Structural edits can replace rich content. Require the observed definition
// set, including hidden swaps that are absent from the visible subtree.
export function definitionVersions(defs: readonly Pick<ComponentDef, 'id' | 'rev'>[]) {
  return defs.map(({ id, rev }) => ({ id, rev })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
