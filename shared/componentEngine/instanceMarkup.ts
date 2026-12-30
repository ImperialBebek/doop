import { USE_TAG, stableJson, type PartOverride } from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { isElementId } from '../elementId.ts'
import { withoutSlotKeys } from '../slotKeys.ts'
import type { Revision, InstanceState } from './context.ts'
import { type PartInfo, partsOfShared } from './templates.ts'
import { attrOf } from './tree.ts'

export function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

function attrText(name: string, value: string): string {
  return ` ${name}="${escapeAttr(value)}"`
}

/** Stored references retain slot keys across renames. References written by name omit those internal keys. */
export function instanceMarkup(
  name: string,
  state: InstanceState,
  def: Revision | undefined,
  part: string | undefined,
  /** Preserve element IDs inside a frame's main. Stored templates must leave IDs for each instance to supply. */
  withId = false,
): string {
  const rest: Record<string, PartOverride> = {}
  const slotChildren: string[] = []
  const slotParts = def ? partsOfShared(def.template) : new Map<string, PartInfo>()
  for (const [key, override] of Object.entries(state.overrides.parts ?? {})) {
    const { slot, ...others } = override
    if (slot !== undefined) {
      const el = slotParts.get(key)?.el
      const slotName = (el && attrOf(el, DOOP_ATTR.slot)) ?? key
      slotChildren.push(slotFill(slotName, key, slot))
    }
    if (Object.keys(others).length) rest[key] = others
  }
  let tag = `<${USE_TAG}${attrText('component', name)}`
  if (part) tag += attrText(DOOP_ATTR.part, part)
  if ((!part || withId) && isElementId(state.instanceId)) tag += attrText('id', state.instanceId)
  for (const [prop, value] of Object.entries(state.overrides.props ?? {}).sort(([a], [b]) => a.localeCompare(b)))
    tag += attrText(prop, value)
  if (Object.keys(rest).length) tag += attrText('overrides', stableJson(rest))
  const markup = `${tag}>${slotChildren.join('')}</${USE_TAG}>`
  return name === state.componentId ? markup : withoutSlotKeys(markup)
}

export function slotFill(name: string, key: string | undefined, content: string): string {
  return `<template${attrText('slot', name)}${key ? attrText(DOOP_ATTR.slotKey, key) : ''}>${content}</template>`
}
