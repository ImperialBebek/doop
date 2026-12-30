import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { USE_TAG, parseBindings } from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { pushAll } from '../pushAll.ts'
import { rootFragment } from './tableMarkup.ts'
import { type Element, attrOf, elementKids, cloneNode } from './tree.ts'

/* Cache one parse per template. Clone before rendering so one instance cannot change the next. */
const MAX_KEPT_TEMPLATES = 1000

const MAX_KEPT_TEMPLATE_CHARS = 16_000_000

const keptTemplates = new Map<string, { root: Element | undefined; parts?: Map<string, PartInfo> }>()

let keptTemplateChars = 0

function keptTemplate(template: string) {
  const kept = keptTemplates.get(template)
  if (kept) {
    /* Reinsert cache hits because eviction follows insertion order. */
    keptTemplates.delete(template)
    keptTemplates.set(template, kept)
    return kept
  }
  const entry: { root: Element | undefined; parts?: Map<string, PartInfo> } = {
    root: elementKids(rootFragment(template))[0],
  }
  if (template.length > MAX_KEPT_TEMPLATE_CHARS) return entry
  keptTemplates.set(template, entry)
  keptTemplateChars += template.length
  for (const oldest of keptTemplates.keys()) {
    if (keptTemplates.size <= MAX_KEPT_TEMPLATES && keptTemplateChars <= MAX_KEPT_TEMPLATE_CHARS) break
    keptTemplates.delete(oldest)
    keptTemplateChars -= oldest.length
  }
  return entry
}

export function forgetKeptTemplates() {
  keptTemplates.clear()
  keptTemplateChars = 0
}

/** Returns a mutable copy. */
export function parseTemplateRoot(template: string): Element | undefined {
  const root = keptTemplate(template).root
  if (!root) return undefined
  const holder = { nodeName: '#document-fragment', childNodes: [] } as unknown as Tree.DocumentFragment
  const copy = cloneNode(root, holder)
  holder.childNodes.push(copy)
  return copy
}

/** Shared by all instances. Never mutate this tree. */
export function templateRootShared(template: string): Element | undefined {
  return keptTemplate(template).root
}

export interface PartInfo {
  el: Element
  textProp?: string
  attrProps: Map<string, string>
  styleProps: Map<string, string>
  isSlot: boolean
  isUse: boolean
}

export function partsOf(template: string): Map<string, PartInfo> {
  return partsBelow(parseTemplateRoot(template))
}

/** The map and its elements are shared across instances. Treat both as read-only. */
export function partsOfShared(template: string): Map<string, PartInfo> {
  const kept = keptTemplate(template)
  return (kept.parts ??= partsBelow(kept.root))
}

export function slotsOf(template: string): [key: string, name: string][] {
  return [...partsOfShared(template)].flatMap(([key, { el, isSlot }]) =>
    isSlot ? [[key, attrOf(el, DOOP_ATTR.slot) ?? '']] : [],
  )
}

function partsBelow(root: Element | undefined): Map<string, PartInfo> {
  const parts = new Map<string, PartInfo>()
  if (!root) return parts
  const stack: Element[] = [root]
  for (let el = stack.pop(); el; el = stack.pop()) {
    const key = attrOf(el, DOOP_ATTR.part)
    if (key) {
      const info: PartInfo = {
        el,
        attrProps: new Map(),
        styleProps: new Map(),
        isSlot: attrOf(el, DOOP_ATTR.slot) !== undefined,
        isUse: el.tagName === USE_TAG,
      }
      for (const { target, prop } of parseBindings(attrOf(el, DOOP_ATTR.prop) ?? '', el.tagName)) {
        if (target === null) info.textProp = prop
        else if (target.startsWith('style.')) info.styleProps.set(target.slice('style.'.length), prop)
        else if (target.startsWith('--')) info.styleProps.set(target, prop)
        else info.attrProps.set(target, prop)
      }
      parts.set(key, info)
    }
    pushAll(stack, elementKids(el))
  }
  return parts
}
