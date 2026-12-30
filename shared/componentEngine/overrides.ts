import { comparableMarkup } from '../attrAngles.ts'
import { parseStyle, type InstanceOverrides, type PartOverride } from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { isElementId, newElementId } from '../elementId.ts'
import type { Revision, InstanceState } from './context.ts'
import type { PartInfo } from './templates.ts'
import { type Element, attrOf, directText } from './tree.ts'

export const JSON_OBJECT = (value: string | undefined): Record<string, unknown> => {
  if (!value) return {}
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function asStringRecord(value: Record<string, unknown>): Record<string, string> {
  const record: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) if (typeof entry === 'string') record[key] = entry
  return record
}

/** Treat null in untrusted JSON as a removed override. */
export function asPartRecord(value: Record<string, unknown>): Record<string, PartOverride> {
  const record: Record<string, PartOverride> = {}
  for (const [key, entry] of Object.entries(value))
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) record[key] = entry as PartOverride
  return record
}

export const TAG_NAME = /^[a-z][a-z0-9-]*$/

/** Read slot content and visible nested state from the DOM to avoid duplicating them in the marker. */
export function persistedParts(parts: InstanceOverrides['parts']): Record<string, PartOverride> {
  const kept: Record<string, PartOverride> = {}
  for (const [key, part] of Object.entries(parts ?? {})) {
    /* A hidden nested part has no DOM to read back until it is shown again. */
    if (!part) continue
    const { slot: _slot, ...saved } = part
    if (saved.hidden && saved.use) {
      kept[key] = saved
      continue
    }
    const { use: _use, inheritProps: _inheritProps, ...rest } = saved
    if (Object.keys(rest).length) kept[key] = rest
  }
  return kept
}

export function readMarker(el: Element): InstanceState | undefined {
  const componentId = attrOf(el, DOOP_ATTR.instance)
  if (!componentId) return undefined
  const props = asStringRecord(JSON_OBJECT(attrOf(el, DOOP_ATTR.props)))
  const parts = asPartRecord(JSON_OBJECT(attrOf(el, DOOP_ATTR.overrides)))
  const id = attrOf(el, DOOP_ATTR.id)
  return {
    instanceId: isElementId(id) ? id : newElementId(),
    componentId,
    rev: Number(attrOf(el, DOOP_ATTR.rev)) || 0,
    overrides: clean({ props, parts }),
  }
}

export function clean(overrides: InstanceOverrides): InstanceOverrides {
  const out: InstanceOverrides = {}
  if (overrides.props && Object.keys(overrides.props).length) out.props = overrides.props
  if (overrides.parts && Object.keys(overrides.parts).length) out.parts = overrides.parts
  return out
}

export function comparableOverrides(overrides: InstanceOverrides): InstanceOverrides {
  if (!overrides.parts) return overrides
  const parts: Record<string, PartOverride> = {}
  for (const [key, part] of Object.entries(overrides.parts)) {
    parts[key] = {
      ...part,
      ...(part.html !== undefined ? { html: comparableMarkup(part.html) } : {}),
      ...(part.slot !== undefined ? { slot: comparableMarkup(part.slot) } : {}),
      ...(part.use ? { use: comparableOverrides(part.use) } : {}),
    }
  }
  return { ...overrides, parts }
}

export function mergeInto(
  state: InstanceOverrides,
  key: string,
  part: PartOverride,
  extra: {
    slot?: string | undefined
    use?: InstanceOverrides | undefined
    inheritProps?: true | undefined
    swap?: string | undefined
  } = {},
) {
  const parts = (state.parts ??= {})
  const merged: PartOverride = { ...parts[key] }
  if (part.attrs) merged.attrs = { ...merged.attrs, ...part.attrs }
  if (part.style) merged.style = { ...merged.style, ...part.style }
  if (part.tag !== undefined) merged.tag = part.tag
  if (part.text !== undefined) merged.text = part.text
  if (part.html !== undefined) {
    merged.html = part.html
    delete merged.text
  }
  if (part.hidden !== undefined) merged.hidden = part.hidden
  if ('slot' in extra) {
    if (extra.slot === undefined) delete merged.slot
    else merged.slot = extra.slot
  }
  if ('use' in extra) {
    if (extra.inheritProps) merged.inheritProps = true
    else delete merged.inheritProps
    if (extra.use === undefined) delete merged.use
    else merged.use = extra.use
  }
  if ('swap' in extra) {
    if (extra.swap === undefined) delete merged.swap
    else merged.swap = extra.swap
  }
  if (Object.keys(merged).length) parts[key] = merged
  else delete parts[key]
}

/** Preserve declared props even when equal to the default. An inline edit
 * inferred from the DOM still clears an override when edited back to its default. */
export function pruneOverrides(
  overrides: InstanceOverrides,
  parts: Map<string, PartInfo>,
  def: Revision,
  assigned: InstanceOverrides['props'],
  parentUse?: Element,
): InstanceOverrides {
  const out: InstanceOverrides = {}
  const props: Record<string, string> = {}
  for (const [name, value] of Object.entries(overrides.props ?? {})) {
    // A configured child's own default can still differ from the parent.
    // Leave that decision to nestedAssignment after the inline edit is read.
    if (assigned?.[name] === value || (parentUse && attrOf(parentUse, name) !== undefined)) {
      props[name] = value
      continue
    }
    const prop = def.props.find((candidate) => candidate.name === name)
    if (prop?.default !== undefined && prop.default === value) continue
    if (prop && (prop.type === 'text' || prop.type === 'image' || prop.type === 'link')) {
      if (templateValueOf(name, parts) === value) continue
    }
    props[name] = value
  }
  if (Object.keys(props).length) out.props = props
  const kept: Record<string, PartOverride> = {}
  for (const [key, part] of Object.entries(overrides.parts ?? {})) {
    const info = parts.get(key)
    const next: PartOverride = { ...part }
    if (info) {
      if (next.attrs) {
        const attrs = Object.entries(next.attrs).filter(([name, value]) => (attrOf(info.el, name) ?? null) !== value)
        if (attrs.length) next.attrs = Object.fromEntries(attrs)
        else delete next.attrs
      }
      if (next.style) {
        const template = parseStyle(attrOf(info.el, 'style'))
        const styles = Object.entries(next.style).filter(([name, value]) => (template.get(name) ?? null) !== value)
        if (styles.length) next.style = Object.fromEntries(styles)
        else delete next.style
      }
      if (next.text !== undefined && next.text === directText(info.el)) delete next.text
      if (next.tag !== undefined && next.tag === info.el.tagName) delete next.tag
      if (next.hidden === false) delete next.hidden
    }
    if (Object.keys(next).length) kept[key] = next
  }
  if (Object.keys(kept).length) out.parts = kept
  return out
}

export function templateValueOf(prop: string, parts: Map<string, PartInfo>): string | undefined {
  for (const info of parts.values()) {
    if (info.textProp === prop) return directText(info.el)
    for (const [target, name] of info.attrProps) if (name === prop) return attrOf(info.el, target)
    for (const [target, name] of info.styleProps)
      if (name === prop) return parseStyle(attrOf(info.el, 'style')).get(target)
  }
  return undefined
}
