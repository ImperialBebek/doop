import { serializeOuter } from 'parse5'
import { USE_TAG } from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { randomId, randomBytes } from '../elementId.ts'
import { pushAll } from '../pushAll.ts'
import type { EngineContext } from './context.ts'
import { useElementFor } from './readInstance.ts'
import { rootFragment } from './tableMarkup.ts'
import { type Element, isElement, attrOf, setAttr, elementKids } from './tree.ts'

const PART_ALPHABET = 'abcdefghijklmnopqrstuvwxyz'

function newPartKey(taken: Set<string>): string {
  for (;;) {
    const key = randomId(4, PART_ALPHABET, randomBytes)
    if (!taken.has(key)) {
      taken.add(key)
      return key
    }
  }
}

/** Even style and script elements need keys. An unmatched child can turn an unchanged save into an HTML override. */
export function stampParts(root: Element): boolean {
  const taken = new Set<string>()
  let changed = false
  const visit = (el: Element) => {
    const key = attrOf(el, DOOP_ATTR.part)
    if (!key || taken.has(key)) {
      setAttr(el, DOOP_ATTR.part, newPartKey(taken))
      changed = true
    } else taken.add(key)
    /* A nested instance owns its internal keys. */
    if (attrOf(el, DOOP_ATTR.instance)) return
    for (const child of elementKids(el)) visit(child)
  }
  visit(root)
  return changed
}

export function templateFromMain(main: Element, ctx: EngineContext): string {
  const clone = elementKids(rootFragment(serializeOuter(main)))[0]
  if (!clone) return ''
  setAttr(clone, DOOP_ATTR.component, null)
  const walk = (node: Element) => {
    setAttr(node, DOOP_ATTR.id, null)
    compactKeepingParts(node, ctx)
    for (const child of elementKids(node)) if (child.tagName !== USE_TAG) walk(child)
  }
  walk(clone)
  return serializeOuter(clone)
}

function compactKeepingParts(node: Element, ctx: EngineContext) {
  node.childNodes = node.childNodes.map((child) =>
    isElement(child) && attrOf(child, DOOP_ATTR.instance) ? useElementFor(child, ctx, node, true, true) : child,
  )
}

/** Slot fills live under part keys. Reserve explicit keys first, then the keys of
 *  uniquely named slots, before a sibling at the slot's old position can take them. */
export function alignParts(next: Element, previous: Element | undefined) {
  if (!previous) return
  const elements = templateElements(next)
  const written = new Set<string>()
  for (const el of elements) {
    const key = attrOf(el, DOOP_ATTR.part)
    if (key) written.add(key)
  }
  const slots = uniqueSlots(elements)
  if (slots.size) {
    const oldSlots = uniqueSlots(templateElements(previous))
    for (const [name, slot] of slots) {
      const old = oldSlots.get(name)
      if (slot && old) carryPartKey(slot, old, written)
    }
  }
  alignWith(next, previous, written)
}

function isNestedInstance(el: Element) {
  return el.tagName === USE_TAG || !!attrOf(el, DOOP_ATTR.instance)
}

function uniqueSlots(elements: Element[]) {
  const slots = new Map<string, Element | undefined>()
  for (const el of elements) {
    const name = attrOf(el, DOOP_ATTR.slot)
    if (name && !isNestedInstance(el)) slots.set(name, slots.has(name) ? undefined : el)
  }
  return slots
}

function carryPartKey(next: Element, previous: Element, written: Set<string>) {
  if (attrOf(next, DOOP_ATTR.part)) return
  const key = attrOf(previous, DOOP_ATTR.part)
  if (!key || written.has(key)) return
  setAttr(next, DOOP_ATTR.part, key)
  written.add(key)
}

/** Reserve explicit keys first so inserting a keyless sibling cannot steal another part's overrides. */
function alignWith(next: Element, previous: Element | undefined, written: Set<string>) {
  if (!previous || next.tagName !== previous.tagName) return
  carryPartKey(next, previous, written)
  if (isNestedInstance(next) || isNestedInstance(previous)) return
  const oldKids = elementKids(previous)
  const oldByKey = new Map<string, Element>()
  for (const kid of oldKids) {
    const key = attrOf(kid, DOOP_ATTR.part)
    if (key) oldByKey.set(key, kid)
  }
  const free = oldKids.filter((kid) => {
    const key = attrOf(kid, DOOP_ATTR.part)
    return !key || !written.has(key)
  })
  const seenOfTag = new Map<string, number>()
  for (const kid of elementKids(next)) {
    const key = attrOf(kid, DOOP_ATTR.part)
    if (key) {
      alignWith(kid, oldByKey.get(key), written)
      continue
    }
    const index = seenOfTag.get(kid.tagName) ?? 0
    seenOfTag.set(kid.tagName, index + 1)
    alignWith(kid, free.filter((candidate) => candidate.tagName === kid.tagName)[index], written)
  }
}

/** A nested instance counts as one part. Its descendants belong to a different template. */
export function templateElements(root: Element): Element[] {
  const order: Element[] = []
  const stack: Element[] = [root]
  for (let el = stack.pop(); el; el = stack.pop()) {
    order.push(el)
    if (!isNestedInstance(el)) pushAll(stack, elementKids(el).reverse())
  }
  return order
}
