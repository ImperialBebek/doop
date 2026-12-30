import { defaultTreeAdapter, serialize, serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { sameMarkup } from '../attrAngles.ts'
import {
  USE_TAG,
  inheritedNames,
  parseStyle,
  stableJson,
  type InstanceOverrides,
  type PartOverride,
} from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { pushAll } from '../pushAll.ts'
import type { Revision, EngineContext, InstanceState } from './context.ts'
import { readMarker, clean, comparableOverrides, TAG_NAME, mergeInto, pruneOverrides } from './overrides.ts'
import { parseHtmlFragment } from './parsers.ts'
import { nestedInstanceId, renderInstance } from './render.ts'
import { fragmentIn } from './tableMarkup.ts'
import { templateRootShared, type PartInfo, partsOfShared } from './templates.ts'
import {
  type Element,
  type ChildNode,
  type ParentNode,
  isElement,
  attrOf,
  setAttr,
  elementKids,
  directText,
  childContainer,
  cloneNode,
} from './tree.ts'
import { overridesFromUseAttrs, assignSlots } from './useAttrs.ts'
import { instanceMarkup } from './instanceMarkup.ts'

function compactChildren(el: ParentNode, ctx: EngineContext): string {
  const clone = fragmentIn(serialize(el), isElement(el) ? el.tagName : undefined)
  compactInTree(clone, ctx)
  return serialize(clone)
}

function compactInTree(node: ParentNode, ctx: EngineContext, onUse?: (child: Element, use: Element) => void) {
  node.childNodes = node.childNodes.map((child) => {
    if (!isElement(child)) return child
    if (attrOf(child, DOOP_ATTR.instance)) {
      const use = useElementFor(child, ctx, node, false)
      if (isElement(use)) onUse?.(child, use)
      return use
    }
    compactInTree(child, ctx, onUse)
    return child
  })
}

/* Stored references use IDs to survive component renames. */
export function useElementFor(
  el: Element,
  ctx: EngineContext,
  parent: ParentNode,
  inTemplate: boolean,
  reconcile = false,
): ChildNode {
  const html = useTagFor(el, ctx, inTemplate, true, reconcile)
  const use = elementKids(parseHtmlFragment(html))[0]
  if (!use) return el
  use.parentNode = parent
  return use
}

function cloneContent(el: Element): Tree.DocumentFragment {
  const fragment = defaultTreeAdapter.createDocumentFragment()
  fragment.childNodes = childContainer(el).childNodes.map((child) => cloneNode(child, fragment))
  return fragment
}

/** The marker omits slot contents and visible nested state. Recover those from the DOM before diffing. */
export function readInstance(el: Element, def: Revision | undefined, ctx: EngineContext): InstanceState | undefined {
  const state = readMarker(el)
  if (!state) return undefined
  if (!def) return state
  const parts = partsOfShared(def.template)
  const merged: Record<string, PartOverride> = { ...state.overrides.parts }
  /* A nested root carries its parent's part key. Look up its own key in the template. */
  const rootKey = attrOf(templateRootShared(def.template) ?? el, DOOP_ATTR.part)
  const readSlot = (key: string, slot: Element, fallback: Element) => {
    /* Cloning avoids re-parsing the same subtree at every nesting level. */
    const clone = cloneContent(slot)
    const inherited = new Map<Element, string>()
    compactInTree(clone, ctx, (child, use) => {
      const part = attrOf(child, DOOP_ATTR.part)
      if (part && attrOf(child, DOOP_ATTR.id) === nestedInstanceId(state.instanceId, part)) inherited.set(use, part)
    })
    const inner = serialize(clone)
    // Compare generated children in template form. Explicit fills keep
    // their own IDs even when they have the same props as the default.
    if (inherited.size) {
      for (const [use, part] of inherited) {
        const id = use.attrs.find((a) => a.name === 'id')
        if (id) Object.assign(id, { name: DOOP_ATTR.part, value: part })
      }
      if (serialize(clone) === serialize(fallback)) return
    }
    merged[key] = { ...merged[key], slot: inner }
  }
  const root = rootKey ? parts.get(rootKey) : undefined
  if (rootKey && root?.isSlot) {
    readSlot(rootKey, el, root.el)
    return { ...state, overrides: clean({ ...state.overrides, parts: merged }) }
  }
  const stack = elementKids(el)
  for (let child = stack.pop(); child; child = stack.pop()) {
    const key = attrOf(child, DOOP_ATTR.part)
    const info = key ? parts.get(key) : undefined
    if (key && info?.isUse && attrOf(child, DOOP_ATTR.instance)) {
      const nestedDef = ctx.atRev(attrOf(child, DOOP_ATTR.instance)!, Number(attrOf(child, DOOP_ATTR.rev)) || 0)
      const nested = readInstance(child, nestedDef, ctx)
      if (nested) {
        /* Recording template defaults as overrides would block subsequent edits to the parent. */
        const { use: _template, swap: _swap, inheritProps: _inheritProps, ...rest } = merged[key] ?? {}
        const swap = swappedFrom(info.el, nested, ctx)
        const assignment = nestedAssignment(child, info.el, nested, swap, { ...ctx, issues: [] })
        if (assignment) merged[key] = { ...rest, ...(swap ? { swap } : {}), ...assignment }
        else if (Object.keys(rest).length) merged[key] = rest
        else delete merged[key]
      }
      continue
    }
    if (attrOf(child, DOOP_ATTR.instance)) continue
    if (key && info?.isSlot) {
      readSlot(key, child, info.el)
      continue
    }
    pushAll(stack, elementKids(child))
  }
  return { ...state, overrides: clean({ ...state.overrides, parts: merged }) }
}

const INTERNAL_ATTRS = new Set<string>([
  DOOP_ATTR.instance,
  DOOP_ATTR.rev,
  DOOP_ATTR.props,
  DOOP_ATTR.inherited,
  DOOP_ATTR.overrides,
  DOOP_ATTR.part,
])

const isTracked = (name: string) => !INTERNAL_ATTRS.has(name) && !name.startsWith('data-v-')

function diffStyle(
  base: Element,
  incoming: Element,
  info: PartInfo | undefined,
  state: InstanceOverrides,
  into: PartOverride,
) {
  const before = parseStyle(attrOf(base, 'style'))
  const after = parseStyle(attrOf(incoming, 'style'))
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const value = after.get(name)
    if (before.get(name) === value) continue
    const prop = info?.styleProps.get(name)
    if (prop && value !== undefined) (state.props ??= {})[prop] = value
    else (into.style ??= {})[name] = value ?? null
  }
}

function diffAttrs(
  base: Element,
  incoming: Element,
  info: PartInfo | undefined,
  def: Revision,
  isRoot: boolean,
  state: InstanceOverrides,
  into: PartOverride,
) {
  const names = new Set([...base.attrs, ...incoming.attrs].map((attr) => attr.name))
  for (const name of names) {
    if (!isTracked(name) || name === 'style') continue
    if (isRoot && name === DOOP_ATTR.id) continue
    const before = attrOf(base, name)
    const after = attrOf(incoming, name)
    if (before === after) continue
    const enumProp =
      isRoot && name.startsWith('data-')
        ? def.props.find((prop) => prop.type === 'enum' && `data-${prop.name}` === name)
        : undefined
    if (enumProp && after !== undefined) (state.props ??= {})[enumProp.name] = after
    else if (info?.attrProps.has(name) && after !== undefined) (state.props ??= {})[info.attrProps.get(name)!] = after
    else (into.attrs ??= {})[name] = after ?? null
  }
}

function canonicalInner(el: Element): string {
  const clone = fragmentIn(serialize(el), el.tagName)
  const strip = (node: ParentNode) => {
    for (const child of node.childNodes) {
      if (!isElement(child)) continue
      setAttr(child, DOOP_ATTR.part, null)
      strip(child)
    }
  }
  strip(clone)
  return serialize(clone).replace(/\s+/g, ' ').trim()
}

function diffPart(
  base: Element,
  incoming: Element,
  key: string,
  parts: Map<string, PartInfo>,
  def: Revision,
  isRoot: boolean,
  state: InstanceOverrides,
  ctx: EngineContext,
) {
  const info = parts.get(key)
  const into: PartOverride = {}
  if (base.tagName !== incoming.tagName && TAG_NAME.test(incoming.tagName)) into.tag = incoming.tagName
  diffAttrs(base, incoming, info, def, isRoot, state, into)
  diffStyle(base, incoming, info, state, into)

  const existing = state.parts?.[key]
  if (info?.isSlot && existing?.html === undefined) {
    const inner = existing?.slot
    const same =
      inner === undefined || inner.replace(/\s+/g, ' ') === compactChildren(info.el, ctx).replace(/\s+/g, ' ')
    mergeInto(state, key, into, { slot: same ? undefined : inner })
    return
  }
  if (existing?.html !== undefined) {
    if (canonicalInner(base) !== canonicalInner(incoming)) {
      const inner = compactChildren(incoming, ctx)
      /* Older serializers escaped attribute values differently. Ignore equivalent markup. */
      if (!sameMarkup(inner, existing.html)) into.html = inner
    }
    mergeInto(state, key, into)
    return
  }

  const baseKids = elementKids(base)
  const incomingKids = elementKids(incoming)
  if (baseKids.length === 0 && incomingKids.length === 0) {
    const before = directText(base)
    const after = directText(incoming)
    if (before !== after) {
      if (info?.textProp) (state.props ??= {})[info.textProp] = after
      else into.text = after
    }
    mergeInto(state, key, into)
    return
  }

  const baseKeys = baseKids.map((kid) => attrOf(kid, DOOP_ATTR.part))
  const incomingKeys = incomingKids.map((kid) => attrOf(kid, DOOP_ATTR.part))
  const baseSet = new Set(baseKeys)
  const keysKnown = incomingKeys.every((kidKey) => kidKey && baseSet.has(kidKey))
  let order = 0
  const inOrder = incomingKeys.every((kidKey) => {
    const at = baseKeys.indexOf(kidKey, order)
    if (at === -1) return false
    order = at + 1
    return true
  })
  if (!keysKnown || !inOrder || directText(base) !== directText(incoming)) {
    /* Keep structural edits local to this part so the rest of the instance still follows the component. */
    into.html = compactChildren(incoming, ctx)
    mergeInto(state, key, into)
    return
  }
  mergeInto(state, key, into)
  for (const baseKid of baseKids) {
    const kidKey = attrOf(baseKid, DOOP_ATTR.part)
    if (!kidKey) continue
    const match = incomingKids.find((kid) => attrOf(kid, DOOP_ATTR.part) === kidKey)
    if (!match) {
      mergeInto(state, kidKey, { hidden: true })
      continue
    }
    if (baseKid.tagName === USE_TAG) {
      diffNested(match, kidKey, parts, state, ctx)
      continue
    }
    diffPart(baseKid, match, kidKey, parts, def, false, state, ctx)
  }
}

function diffNested(
  incoming: Element,
  key: string,
  parts: Map<string, PartInfo>,
  state: InstanceOverrides,
  ctx: EngineContext,
) {
  const use = parts.get(key)?.el
  if (!use) return
  const reconciled = reconcileInstance(
    incoming,
    ctx,
    attrOf(incoming, DOOP_ATTR.inherited) === undefined ? undefined : use,
  )
  if (!reconciled) return
  const swap = swappedFrom(use, reconciled, ctx)
  const assignment = nestedAssignment(incoming, use, reconciled, swap, ctx)
  mergeInto(state, key, {}, { use: assignment?.use, inheritProps: assignment?.inheritProps, swap })
}

/** Only an inherited value still matching the template can be omitted. An
 * inline edit to an inherited binding becomes a pin during reconciliation. */
function nestedAssignment(
  el: Element,
  use: Element,
  nested: InstanceState,
  swap: string | undefined,
  ctx: EngineContext,
) {
  const raw = attrOf(el, DOOP_ATTR.inherited)
  if (!swap && raw !== undefined) {
    const names = inheritedNames(raw)
    if (names) {
      const props = { ...nested.overrides.props }
      for (const name of names) if (props[name] === attrOf(use, name)) delete props[name]
      // readInstance reads rendered slot HTML back out of the DOM. Leave
      // inherited fills on the parent so future template edits still flow through.
      const parts = { ...nested.overrides.parts }
      const def = ctx.find(nested.componentId)
      if (def?.slots.length) {
        const fills: Record<string, PartOverride> = {}
        assignSlots(use, def, fills)
        for (const [key, part] of Object.entries(parts)) {
          if (part.slot === undefined) continue
          const info = partsOfShared(def.template).get(key)
          if (!info?.isSlot || !sameMarkup(part.slot, fills[key]?.slot ?? serialize(info.el))) continue
          const { slot: _inherited, ...rest } = part
          if (Object.keys(rest).length) parts[key] = rest
          else delete parts[key]
        }
      }
      const local = clean({ parts, props })
      if (local.props || local.parts) return { use: local, inheritProps: true as const }
      return
    }
  }
  if (swap || !isTemplateUse(use, nested, ctx)) return { use: nested.overrides }
}

function isTemplateUse(use: Element, nested: InstanceState, ctx: EngineContext): boolean {
  const def = ctx.find(nested.componentId)
  const defaults = def ? overridesFromUseAttrs(use, def, ctx) : {}
  const written = stableJson(defaults)
  const read = stableJson(nested.overrides)
  if (written === read) return true
  /* A change in serialization alone must not pin inherited content. */
  return stableJson(comparableOverrides(defaults)) === stableJson(comparableOverrides(nested.overrides))
}

function swappedFrom(use: Element, nested: InstanceState, ctx: EngineContext): string | undefined {
  const template = ctx.find(attrOf(use, 'component') ?? '')
  if (!template || template.id === nested.componentId) return undefined
  return nested.componentId
}

/**
 * Diff against the rendered revision so a stale save cannot turn newer template changes into overrides. Without
 * that revision, recover what the marker and DOM still describe and skip the diff.
 */
export function reconcileInstance(el: Element, ctx: EngineContext, parentUse?: Element): InstanceState | undefined {
  const marker = readMarker(el)
  if (!marker) return undefined
  const revision = ctx.atRev(marker.componentId, marker.rev)
  const current = ctx.find(marker.componentId)
  const known = revision ?? current
  if (!known) return marker
  const read = readInstance(el, known, ctx) ?? marker
  if (!revision) return read
  const parts = partsOfShared(revision.template)
  const base = renderInstance(revision, revision, marker.overrides, marker.instanceId, {
    ctx,
    stack: [],
    shallow: true,
  })
  if (!base) return read
  const state: InstanceOverrides = {
    ...(read.overrides.props ? { props: { ...read.overrides.props } } : {}),
    ...(read.overrides.parts ? { parts: { ...read.overrides.parts } } : {}),
  }
  const rootKey = attrOf(base, DOOP_ATTR.part)
  const templateKey = attrOf(templateRootShared(revision.template)!, DOOP_ATTR.part)
  if (rootKey || templateKey) {
    const key = templateKey ?? rootKey!
    setAttr(base, DOOP_ATTR.part, key)
    diffPart(base, el, key, parts, revision, true, state, ctx)
  }
  return { ...read, overrides: pruneOverrides(state, parts, revision, marker.overrides.props, parentUse) }
}

/** Reconcile when saving a main so edits inside nested instances reach its template in the same write. */
export function useTagFor(
  el: Element,
  ctx: EngineContext,
  inTemplate = false,
  byId = false,
  reconcile = false,
  withId = false,
): string {
  const marker = readMarker(el)
  if (!marker) return serializeOuter(el)
  const def = ctx.find(marker.componentId)
  const revision = ctx.atRev(marker.componentId, marker.rev) ?? def
  const state = (reconcile ? reconcileInstance(el, ctx) : undefined) ?? readInstance(el, revision, ctx) ?? marker
  const ref = byId ? marker.componentId : (def?.name ?? marker.componentId)
  return instanceMarkup(ref, state, revision, inTemplate ? attrOf(el, DOOP_ATTR.part) : undefined, withId)
}
