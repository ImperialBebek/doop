import { serialize, serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import {
  MAX_NESTING_DEPTH,
  USE_TAG,
  renderRevOf,
  parseStyle,
  type InstanceOverrides,
  type PartOverride,
} from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { isElementId, newElementId } from '../elementId.ts'
import { findAllMarked } from './marked.ts'
import type { Revision, EngineContext, InstanceState } from './context.ts'
import { JSON_OBJECT, asPartRecord, clean, pruneOverrides } from './overrides.ts'
import { templateRootShared, partsOfShared, slotsOf } from './templates.ts'
import { type Element, isElement, attrOf } from './tree.ts'

const hasRootKinds = (part: PartOverride) => !!part.attrs || !!part.style || part.tag !== undefined

function nestedTarget(
  use: Element,
  part: PartOverride,
  ctx: EngineContext,
): { def: Revision; rootKey: string | undefined } | undefined {
  const def = part.swap ? ctx.find(part.swap) : ctx.find(attrOf(use, 'component') ?? '')
  if (!def) return undefined
  const root = templateRootShared(def.template)
  return { def, rootKey: root ? attrOf(root, DOOP_ATTR.part) : undefined }
}

export function normalizedAssignments(overrides: InstanceOverrides, def: Revision, ctx: EngineContext) {
  const folded = foldNestedParts(overrides, def, ctx)
  return pruneOverrides(folded, partsOfShared(def.template), def, overrides.props)
}

/** Store overrides on the nested root so they survive a re-render and a subsequent read of the marker. */
export function foldNestedParts(
  overrides: InstanceOverrides,
  revision: Revision,
  ctx: EngineContext,
): InstanceOverrides {
  const entries = Object.entries(overrides.parts ?? {}).filter(([, part]) => part && hasRootKinds(part))
  if (!entries.length) return overrides
  const templateParts = partsOfShared(revision.template)
  let parts: Record<string, PartOverride> | undefined
  for (const [key, part] of entries) {
    const info = templateParts.get(key)
    if (!info?.isUse) continue
    const target = nestedTarget(info.el, part, ctx)
    if (!target?.rootKey) continue
    const { attrs, style, tag, ...rest } = part
    const base = part.use ?? (part.swap ? {} : overridesFromUseAttrs(info.el, target.def, ctx))
    const root = base.parts?.[target.rootKey] ?? {}
    const merged: PartOverride = {
      ...root,
      ...(attrs ? { attrs: { ...root.attrs, ...attrs } } : {}),
      ...(style ? { style: { ...root.style, ...style } } : {}),
      ...(tag !== undefined ? { tag } : {}),
    }
    parts ??= { ...overrides.parts }
    parts[key] = { ...rest, use: { ...base, parts: { ...base.parts, [target.rootKey]: merged } } }
  }
  return parts ? { ...overrides, parts } : overrides
}

export function nestedPartRefusal(
  def: Revision,
  parts: Record<string, PartOverride> | undefined,
  ctx: EngineContext,
  stack: string[] = [],
): string | undefined {
  if (!parts || stack.includes(def.id) || stack.length >= MAX_NESTING_DEPTH) return undefined
  const templateParts = partsOfShared(def.template)
  for (const [key, part] of Object.entries(parts)) {
    const info = templateParts.get(key)
    if (!info?.isUse || !part || typeof part !== 'object') continue
    const target = nestedTarget(info.el, part, ctx)
    if (!target) continue
    const name = target.def.name
    const content = (['text', 'html', 'slot'] as const).filter((kind) => part[kind] !== undefined)
    if (content.length)
      return `part “${key}” of ${def.name} is a nested “${name}” instance, whose content is ${name}’s own, so ${content.join(', ')} cannot be set on it. Override an element inside it through "use": { "parts": { "<part key from get_component ${name}>": { … } } } or set its props through "use": { "props": { … } }; attrs, style and tag on “${key}” itself land on ${name}’s root element.`
    if (hasRootKinds(part) && !target.rootKey)
      return `part “${key}” of ${def.name} is a nested “${name}” instance whose root element has no part key, so attrs, style and tag cannot be set on it. Save ${name} again with update_component, which keys it, then retry.`
    const inner = nestedPartRefusal(target.def, part.use?.parts, ctx, [...stack, def.id])
    if (inner) return inner
  }
  return undefined
}

/* A template binding on a nested use would become a literal attribute on the child's root. */
const TEMPLATE_ONLY_ATTRS: Record<string, string> = {
  [DOOP_ATTR.prop]:
    'a component cannot pass its props on to a component inside it. Give that one fixed values (label="…"), or put an element with data-doop-slot there and let each instance supply its own <doop-use>',
  [DOOP_ATTR.if]: 'put it on an element wrapped around the <doop-use>',
  [DOOP_ATTR.slot]: 'put it on an element wrapped around the <doop-use>, which is then the slot’s default content',
  [DOOP_ATTR.slotSuggest]: 'it belongs on the element that carries data-doop-slot',
}

export function previousEnumValues(prior: string) {
  let instances: Map<string, Element | null> | undefined
  return (id: string, component: string, prop: string) => {
    if (!instances) {
      instances = new Map()
      for (const { el } of findAllMarked(prior, DOOP_ATTR.instance)) {
        const key = attrOf(el, DOOP_ATTR.id)
        if (key) instances.set(key, instances.has(key) ? null : el)
      }
    }
    const el = instances.get(id)
    if (!el || attrOf(el, DOOP_ATTR.instance) !== component) return
    const value = JSON_OBJECT(attrOf(el, DOOP_ATTR.props))[prop]
    return typeof value === 'string' ? value : undefined
  }
}

export function validateEnumValues(props: Record<string, string>, def: Revision, ctx: EngineContext, id?: string) {
  if (ctx.enumValues === 'stored') return
  for (const { name, type, options } of def.props) {
    if (type !== 'enum' || !options?.length || !Object.hasOwn(props, name)) continue
    const value = props[name]
    if (value === undefined || options.includes(value)) continue
    const previous = isElementId(id) ? ctx.enumValues?.(id, def.id, name) : undefined
    if (value === previous) continue
    ctx.issues.push({
      code: 'invalid_prop_value',
      message: `${def.name}: "${value}" is not a value of ${name} — use ${options.join(' | ')}`,
    })
    if (previous === undefined) delete props[name]
    else props[name] = previous
  }
}

export function stateFromUseAttrs(use: Element, def: Revision, ctx: EngineContext): InstanceState {
  const overrides = overridesFromUseAttrs(use, def, ctx)
  const rawId = attrOf(use, 'id') ?? attrOf(use, DOOP_ATTR.id)
  if (overrides.props) validateEnumValues(overrides.props, def, ctx, rawId)
  return {
    instanceId: isElementId(rawId) ? rawId : newElementId(),
    componentId: def.id,
    rev: renderRevOf(def),
    overrides: clean(overrides),
  }
}

/** Reading overrides must never consume an ID. Doing so would shift every subsequent ID in the command. */
export function overridesFromUseAttrs(use: Element, def: Revision, ctx: EngineContext): InstanceOverrides {
  const props: Record<string, string> = {}
  const parts = Object.create(null) as Record<string, PartOverride>
  const root = templateRootShared(def.template)
  const rootKey = root ? attrOf(root, DOOP_ATTR.part) : undefined
  const addRoot = (patch: PartOverride) => {
    if (!rootKey) return
    const existing = parts[rootKey] ?? {}
    parts[rootKey] = {
      ...existing,
      ...patch,
      ...(patch.attrs ? { attrs: { ...existing.attrs, ...patch.attrs } } : {}),
    }
  }
  for (const attr of use.attrs) {
    const name = attr.name
    if (name === 'component' || name === 'id' || name === DOOP_ATTR.part || name === DOOP_ATTR.id) continue
    const instead = TEMPLATE_ONLY_ATTRS[name]
    if (instead) {
      ctx.issues.push({
        code: 'ignored_attribute',
        message: `${name} on <${USE_TAG} component="${def.name}"> does nothing and was dropped: ${instead}.`,
      })
      continue
    }
    if (name === 'overrides') {
      const written = asPartRecord(JSON_OBJECT(attr.value))
      const refusal = nestedPartRefusal(def, written, ctx)
      if (refusal) ctx.issues.push({ code: 'ignored_attribute', message: `overrides: ${refusal}` })
      Object.assign(parts, written)
      continue
    }
    if (name === 'style') {
      addRoot({ style: Object.fromEntries(parseStyle(attr.value)) })
      continue
    }
    if (name === 'class') {
      addRoot({ attrs: { class: [root ? attrOf(root, 'class') : '', attr.value].filter(Boolean).join(' ') } })
      continue
    }
    const prop = def.props.find((candidate) => candidate.name === name)
    if (prop) {
      props[name] = attr.value
      continue
    }
    if (name.startsWith('data-') || name.startsWith('aria-')) {
      addRoot({ attrs: { [name]: attr.value } })
      continue
    }
    ctx.issues.push({
      code: 'unknown_prop',
      message: `${def.name} has no prop “${name}” — it has ${def.props.map((p) => p.name).join(', ') || 'no props'}`,
    })
  }
  assignSlots(use, def, parts)
  return clean({ props, parts })
}

/** Resolve by stored key before name. Only unkeyed content may fall back to the first slot. */
export function assignSlots(use: Element, def: Revision, parts: Record<string, PartOverride>) {
  const slots = slotsOf(def.template)
  if (!slots.length) return
  const byName = new Map(slots.map(([key, name]) => [name, key]))
  const fallback = slots[0]![0]
  const keys = new Set(byName.values())
  const slotOf = (name: string, stored: string | undefined) => {
    if (stored !== undefined && keys.has(stored)) return stored
    return byName.get(name) ?? (stored === undefined ? fallback : undefined)
  }
  const unnamed: string[] = []
  for (const child of use.childNodes) {
    if (isElement(child)) {
      const slotName = attrOf(child, 'slot')
      if (slotName !== undefined) {
        const key = slotOf(slotName, attrOf(child, DOOP_ATTR.slotKey))
        if (key === undefined) continue
        const content = child.tagName === 'template' ? serialize(child) : serializeOuterWithoutSlot(child)
        const existing = parts[key]?.slot
        parts[key] = { ...parts[key], slot: existing ? `${existing}${content}` : content }
        continue
      }
      unnamed.push(serializeOuter(child))
    } else if (child.nodeName === '#text' && (child as Tree.TextNode).value.trim()) {
      unnamed.push((child as Tree.TextNode).value)
    }
  }
  if (unnamed.length) {
    const existing = parts[fallback]?.slot
    parts[fallback] = { ...parts[fallback], slot: `${existing ?? ''}${unnamed.join('')}` }
  }
}

/* The original element may belong to a cached template. */
function serializeOuterWithoutSlot(el: Element): string {
  return serializeOuter({ ...el, attrs: el.attrs.filter((attr) => attr.name !== 'slot') } as Element)
}
