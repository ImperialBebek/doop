import { sha256 } from '@noble/hashes/sha2.js'
import { serializeOuter } from 'parse5'
import { indexOfAscii } from '../asciiSearch.ts'
import {
  MAX_INSTANCE_DEPTH,
  MAX_NESTING_DEPTH,
  USE_TAG,
  conditionHolds,
  isDeleted,
  renderRevOf,
  parseBindings,
  parseCondition,
  parseStyle,
  serializeStyle,
  stableJson,
  type ComponentDef,
  type InstanceOverrides,
  type PartOverride,
} from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { newElementId } from '../elementId.ts'
import { opaqueRanges } from '../htmlTokens.ts'
import { type Revision, type EngineContext, UnrenderableUse } from './context.ts'
import { reviveLostUses } from './lostUses.ts'
import { TAG_NAME, persistedParts } from './overrides.ts'
import { parseHtmlFragment } from './parsers.ts'
import { setChildrenFromHtml } from './tableMarkup.ts'
import { parseTemplateRoot } from './templates.ts'
import {
  type Element,
  type ChildNode,
  isElement,
  attrOf,
  setAttr,
  elementKids,
  setText,
  childContainer,
} from './tree.ts'
import { foldNestedParts, stateFromUseAttrs, overridesFromUseAttrs } from './useAttrs.ts'
import { type UseSpan, tagWalker, nextUse, componentRefIn, unclosedIssue, stuckUse } from './useScan.ts'

interface RenderOptions {
  ctx: EngineContext
  /** Detect cycles in the template. Instance-supplied content starts a fresh stack. */
  stack: string[]
  /** Count all nesting, including slot content that resets the template stack. */
  depth?: number
  /** Reconciliation reads slots and nested instances separately from the DOM. */
  shallow?: boolean
  ownerId?: string
  /** Legacy templates derive IDs by position among the owner's keyless instances. */
  keyless?: { count: number }
}

const encoder = new TextEncoder()

/** Nested IDs must survive re-renders without consuming IDs from the command's stream. */
export function nestedInstanceId(ownerId: string, place: string): string {
  const digest = sha256(encoder.encode(`${ownerId}:${place}`))
  return Array.from(digest.subarray(0, 6), (byte) => ELEMENT_ID_CHARS[byte % ELEMENT_ID_CHARS.length]).join('')
}

const ELEMENT_ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

function propValue(def: Revision, overrides: InstanceOverrides, name: string): string | undefined {
  return overrides.props?.[name] ?? def.props.find((prop) => prop.name === name)?.default
}

function applyBindings(el: Element, def: Revision, overrides: InstanceOverrides) {
  const raw = attrOf(el, DOOP_ATTR.prop)
  if (raw === undefined) return
  setAttr(el, DOOP_ATTR.prop, null)
  for (const { target, prop } of parseBindings(raw, el.tagName)) {
    const value = overrides.props?.[prop]
    if (value === undefined) continue
    if (target === null) setText(el, value)
    else if (target.startsWith('style.') || target.startsWith('--')) {
      const styles = parseStyle(attrOf(el, 'style'))
      styles.set(target.startsWith('--') ? target : target.slice('style.'.length), value)
      setAttr(el, 'style', serializeStyle(styles))
    } else setAttr(el, target, value)
  }
  void def
}

function applyPartOverride(el: Element, part: PartOverride) {
  if (part.tag && TAG_NAME.test(part.tag)) {
    el.tagName = part.tag
    el.nodeName = part.tag
  }
  for (const [name, value] of Object.entries(part.attrs ?? {})) setAttr(el, name, value)
  if (part.style && Object.keys(part.style).length) {
    const styles = parseStyle(attrOf(el, 'style'))
    for (const [name, value] of Object.entries(part.style)) {
      if (value === null) styles.delete(name)
      else styles.set(name, value)
    }
    setAttr(el, 'style', styles.size ? serializeStyle(styles) : null)
  }
  if (part.text !== undefined) setText(el, part.text)
}

function renderNode(el: Element, def: Revision, overrides: InstanceOverrides, options: RenderOptions) {
  const kept: ChildNode[] = []
  for (const child of el.childNodes) {
    if (!isElement(child)) {
      kept.push(child)
      continue
    }
    const key = attrOf(child, DOOP_ATTR.part)
    const part = key ? overrides.parts?.[key] : undefined
    const condition = attrOf(child, DOOP_ATTR.if)
    if (condition !== undefined) {
      const parsed = parseCondition(condition)
      if (parsed && !conditionHolds(parsed, propValue(def, overrides, parsed.prop))) continue
      setAttr(child, DOOP_ATTR.if, null)
    }
    if (part?.hidden) continue
    if (child.tagName === USE_TAG) {
      if (options.shallow) {
        kept.push(child)
        continue
      }
      const rendered = renderUseElement(child, part, options, key)
      if (rendered) {
        rendered.parentNode = el
        kept.push(rendered)
      }
      continue
    }
    renderPart(child, def, overrides, part, options)
    kept.push(child)
  }
  el.childNodes = kept
}

function renderPart(
  el: Element,
  def: Revision,
  overrides: InstanceOverrides,
  part: PartOverride | undefined,
  options: RenderOptions,
) {
  applyBindings(el, def, overrides)
  setAttr(el, DOOP_ATTR.slotSuggest, null)
  if (part) applyPartOverride(el, part)
  const isSlot = attrOf(el, DOOP_ATTR.slot) !== undefined
  const content = (html: string) => expandOverride(html, options.ctx, options.depth)
  if (part?.html !== undefined) {
    setChildrenFromHtml(el, options.shallow ? part.html : content(part.html))
    return
  }
  if (isSlot) {
    if (options.shallow) childContainer(el).childNodes = []
    else if (part?.slot !== undefined) setChildrenFromHtml(el, content(part.slot))
    else renderNode(el, def, overrides, options)
    return
  }
  if (part?.text !== undefined) return
  renderNode(el, def, overrides, options)
}

function renderUseElement(
  use: Element,
  part: PartOverride | undefined,
  options: RenderOptions,
  outerKey: string | undefined,
): Element | undefined {
  const swapped = part?.swap ? options.ctx.find(part.swap) : undefined
  const ref = attrOf(use, 'component') ?? ''
  const nested = swapped ?? options.ctx.find(ref)
  if (!nested) {
    options.ctx.issues.push({ code: 'unknown_component', message: `no component “${ref}” on this canvas` })
    if (options.ctx.lost) throw new UnrenderableUse(ref, 'a component its template is built from is missing')
    return undefined
  }
  // A local edit of a configured child owns only its explicit fields. Legacy
  // assignments and swaps still replace the whole use, including absent props.
  let state = part?.use ?? (swapped ? {} : overridesFromUseAttrs(use, nested, options.ctx))
  let inherited: string[] | undefined
  if (part?.inheritProps === true && part.use && !swapped) {
    const defaults = overridesFromUseAttrs(use, nested, options.ctx)
    const local = part.use.props ?? {}
    inherited = Object.keys(defaults.props ?? {}).filter((key) => !Object.hasOwn(local, key))
    state = { ...part.use, props: { ...defaults.props, ...local } }
    /* Keep parent slot fills when only a prop or style changes locally. */
    if (defaults.parts) {
      const parts = { ...state.parts }
      for (const [key, { slot }] of Object.entries(defaults.parts)) {
        if (slot !== undefined) parts[key] = { slot, ...parts[key] }
      }
      state.parts = parts
    }
  }
  const id = attrOf(use, DOOP_ATTR.id) ?? nestedIdOf(options, outerKey)
  const rendered = renderInstance(nested, nested, state, id, options)
  if (!rendered && options.ctx.lost)
    throw new UnrenderableUse(nested.name, 'a component its template is built from renders nothing')
  if (rendered && outerKey) setAttr(rendered, DOOP_ATTR.part, outerKey)
  if (rendered && inherited) {
    // Preserve equal-valued pins. Even an empty list distinguishes a local
    // assignment from an older replacement when the parent changes later.
    setAttr(rendered, DOOP_ATTR.inherited, stableJson(inherited.sort()))
  }
  return rendered
}

function nestedIdOf(options: RenderOptions, outerKey: string | undefined): string {
  if (!options.ownerId) return ''
  if (outerKey) return nestedInstanceId(options.ownerId, outerKey)
  const keyless = options.keyless ?? { count: 0 }
  return nestedInstanceId(options.ownerId, `#${keyless.count++}`)
}

function markRoot(root: Element, def: Revision, instanceId: string, overrides: InstanceOverrides) {
  setAttr(root, DOOP_ATTR.instance, def.id)
  /* CSS-only changes leave the instance's markup revision unchanged. */
  setAttr(root, DOOP_ATTR.rev, String(renderRevOf(def)))
  setAttr(root, DOOP_ATTR.id, instanceId)
  for (const prop of def.props) {
    if (prop.type !== 'enum') continue
    const value = propValue(def, overrides, prop.name)
    if (value !== undefined) setAttr(root, `data-${prop.name}`, value)
  }
  const props = overrides.props ?? {}
  setAttr(root, DOOP_ATTR.props, Object.keys(props).length ? stableJson(props) : null)
  const persisted = persistedParts(overrides.parts)
  setAttr(root, DOOP_ATTR.overrides, Object.keys(persisted).length ? stableJson(persisted) : null)
}

/** The revision supplies the markup and marker, even when the current definition is newer. */
export function renderInstance(
  def: Pick<ComponentDef, 'id'> & Partial<ComponentDef>,
  revision: Revision,
  overrides: InstanceOverrides,
  instanceId: string,
  options: RenderOptions,
): Element | undefined {
  if (options.stack.includes(revision.id) || options.stack.length >= MAX_NESTING_DEPTH) {
    options.ctx.issues.push({
      code: 'nesting_cycle',
      message: `component “${revision.name}” cannot contain itself; that nested copy was skipped`,
    })
    return undefined
  }
  const depth = options.depth ?? 0
  if (depth >= MAX_INSTANCE_DEPTH) {
    options.ctx.issues.push({
      code: 'too_deep',
      message: `instances are nested more than ${MAX_INSTANCE_DEPTH} deep; the copy of “${revision.name}” below that was skipped`,
    })
    return undefined
  }
  const root = parseTemplateRoot(revision.template)
  if (!root) {
    options.ctx.issues.push({
      code: 'empty_template',
      message: `component “${revision.name}” has no markup in its main, so its instance rendered nothing. Give it markup with update_component html.`,
    })
    return undefined
  }
  const id = instanceId || newElementId()
  const inner: RenderOptions = {
    ...options,
    stack: [...options.stack, revision.id],
    depth: depth + 1,
    ownerId: id,
    keyless: { count: 0 },
  }
  const state = foldNestedParts(overrides, revision, options.ctx)
  const key = attrOf(root, DOOP_ATTR.part)
  renderPart(root, revision, state, key ? state.parts?.[key] : undefined, inner)
  markRoot(root, revision, id, state)
  return root
}

interface ExpandOptions {
  final?: boolean
  maxChars?: number
  onUse?: (use: { start: number; end: number }, rendered: { start: number; end: number }) => void
}

export function expandUses(
  html: string,
  ctx: EngineContext,
  stack: string[] = [],
  depth = 0,
  { final = false, maxChars = Infinity, onUse }: ExpandOptions = {},
): string {
  /* Retry unresolved references on the next storage read. */
  if (ctx.lost) html = reviveLostUses(html)
  if (indexOfAscii(html, `<${USE_TAG}`) === -1) return html
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  const next = (from: number) => nextUse(html, from, opaque, insideTag, final)
  let out = ''
  let cursor = 0
  for (let span = next(0); span; span = next(cursor)) {
    out += html.slice(cursor, span.start)
    if (span.unclosed) ctx.issues.push(unclosedIssue(componentRefIn(html.slice(span.start, span.openEnd))))
    const from = out.length
    out += expandOne(html, span, ctx, stack, depth)
    onUse?.(span, { start: from, end: out.length })
    // A stale browser definition can be much larger than the one which
    // produced the digest. Stop before rendering the remaining placements.
    if (out.length > maxChars) throw new RangeError('Oversized component expansion')
    cursor = span.end
  }
  const stuck = final ? stuckUse(html, cursor, opaque) : undefined
  if (stuck !== undefined) ctx.issues.push(unclosedIssue(stuck))
  if (out.length + html.length - cursor > maxChars) throw new RangeError('Oversized component expansion')
  return out + html.slice(cursor)
}

/** Even while streaming, later chunks cannot complete a reference inside an already closed slot or override. */
function expandOverride(html: string, ctx: EngineContext, depth: number | undefined): string {
  const from = ctx.issues.length
  const out = expandUses(html, ctx, [], depth, { final: true })
  for (const issue of ctx.issues.slice(from)) if (issue.code === 'unclosed_use') issue.inOverride = true
  return out
}

function expandOne(html: string, span: UseSpan, ctx: EngineContext, stack: string[], depth: number): string {
  const openTag = html.slice(span.start, span.openEnd + 1).replace(/\/>$/, '>')
  const inner = span.selfClosing ? '' : html.slice(span.openEnd + 1, span.closeStart)
  const use = elementKids(parseHtmlFragment(`${openTag}${inner}</${USE_TAG}>`))[0]
  const lost = (ref: string, why: string) => ctx.lost?.(html.slice(span.start, span.end), ref, why) ?? ''
  if (!use) {
    ctx.issues.push({ code: 'unknown_component', message: `a <${USE_TAG}> could not be read, so it was left out` })
    return lost('', 'the reference could not be read')
  }
  const ref = attrOf(use, 'component') ?? ''
  const def = ctx.find(ref)
  if (!def) {
    ctx.issues.push({ code: 'unknown_component', message: `no component “${ref}” on this canvas` })
    return lost(ref, 'no such component on this canvas')
  }
  /* Stored references and keyed template parts can predate deletion. Reject only new placements. */
  if (isDeleted(def) && attrOf(use, DOOP_ATTR.part) === undefined && !ctx.lost) {
    ctx.issues.push({
      code: 'deleted_component',
      message: `“${def.name}” was deleted from this canvas, so it was not placed. Restore it (restore_component) to use it again, or use another component.`,
    })
    return ''
  }
  const state = stateFromUseAttrs(use, def, ctx)
  let root: Element | undefined
  try {
    root = renderInstance(def, def, state.overrides, state.instanceId, { ctx, stack, depth })
  } catch (error) {
    if (!(error instanceof UnrenderableUse) || !ctx.lost) throw error
    return lost(ref, error.why)
  }
  if (!root) return lost(ref, 'the component renders nothing')
  /* The parent owns this key. Reusing the child's root key would give sibling instances identical keys. */
  setAttr(root, DOOP_ATTR.part, attrOf(use, DOOP_ATTR.part) ?? null)
  return serializeOuter(root)
}
