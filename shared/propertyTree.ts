import { isRecord } from './isRecord.ts'
import { isDeleted, isHollow, MAX_NESTING_DEPTH, renderRevOf, type WireComponentDef } from './components.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { isElementId } from './elementId.ts'
import { propertyPath, type PropertyPosition } from './propertyPath.ts'
import { visiblePropertySlots } from './propertySlots.ts'
import { propertySwaps } from './propertySwaps.ts'
import type { PropertyTemplate } from './propertyTemplate.ts'

type Node = { tagName: string; childNodes: { length: number } }
type Reader<T> = (node: T, key: string) => string | null | undefined

/** Index the immutable rendered document once. Keep references to its own
 * nodes only. Definitions and edit eligibility can change independently. */
export function propertyTree<T extends Node>(
  instances: Iterable<T>,
  slots: Iterable<T>,
  attr: Reader<T>,
  parent: (node: T) => T | null | undefined,
) {
  const ids = new Map<string, T | null>()
  const owners = new Map<T, T>()
  const children = new Map<T, T[]>()
  const fills = new Map<T, T[]>()
  function containing(node: T) {
    for (let p = parent(node); p; p = parent(p)) if (attr(p, DOOP_ATTR.instance) != null) return p
  }
  function add(map: Map<T, T[]>, owner: T, node: T) {
    const list = map.get(owner)
    if (list) list.push(node)
    else map.set(owner, [node])
  }
  for (const node of instances) {
    const id = attr(node, DOOP_ATTR.id)
    if (id) ids.set(id, ids.has(id) ? null : node)
    const owner = containing(node)
    if (owner) {
      owners.set(node, owner)
      add(children, owner, node)
    }
  }
  for (const slot of slots) {
    const owner = attr(slot, DOOP_ATTR.instance) != null ? slot : containing(slot)
    if (owner) add(fills, owner, slot)
  }
  const ownerOf = (node: T) => owners.get(node)

  return function resolve(
    target: string,
    definition: (id: string) => WireComponentDef | undefined,
    elements: (def: WireComponentDef) => readonly T[],
    templateOf: (owner: T) => PropertyTemplate,
    reset?: Map<T, string[]>,
    verify?: Parameters<typeof propertyPath<T>>[1]['verify'],
  ): PropertyPosition | undefined {
    const selected = ids.get(target)
    if (!selected || attr(selected, DOOP_ATTR.component) != null) return
    const chain: T[] = []
    for (let node: T | undefined = selected; node; node = ownerOf(node)) {
      if (chain.length >= MAX_NESTING_DEPTH) return
      chain.push(node)
    }
    for (let p = parent(selected); p; p = parent(p)) if (attr(p, DOOP_ATTR.component) != null) return
    // A reset reconstructs every assignment below the selection. Ordinary
    // edits only need the ancestors and their immediate placement markers.
    const scope = new Set(chain.reverse())
    if (reset) {
      const stack = [selected]
      while (stack.length) {
        for (const child of children.get(stack.pop()!) ?? []) {
          scope.add(child)
          stack.push(child)
        }
      }
    }
    const nodes = new Set<T>()
    const ownedSlots: T[] = []
    for (const node of scope) {
      nodes.add(node)
      for (const child of children.get(node) ?? []) nodes.add(child)
      for (const slot of fills.get(node) ?? []) ownedSlots.push(slot)
    }
    const local = [...nodes]
    const placed = visiblePropertySlots(local, ownedSlots, attr, parent, definition, elements, scope)
    if (!placed) return
    const swapped = propertySwaps(local, attr, ownerOf, templateOf, placed, scope)
    if (!swapped) return
    const path = { attr, ownerOf, definition, templateOf, placed, swapped, verify }
    const occupied = new Set<string>()
    let result: PropertyPosition | undefined
    for (const node of local) {
      const id = attr(node, DOOP_ATTR.id)
      if (!isElementId(id) || ids.get(id) !== node) return
      if (!scope.has(node) && placed.has(node)) continue
      const def = definition(attr(node, DOOP_ATTR.instance) ?? '')
      if (!def || isHollow(def) || isDeleted(def) || Number(attr(node, DOOP_ATTR.rev)) !== renderRevOf(def)) return
      const owner = ownerOf(node)
      const props = attr(node, DOOP_ATTR.props)
      if (owner && props != null) {
        try {
          const values: unknown = JSON.parse(props)
          if (
            !isRecord(values) ||
            !Object.keys(values).length ||
            Object.entries(values).some(
              ([name, value]) => typeof value !== 'string' || !def.props.some((p) => p.name === name),
            )
          )
            return
        } catch {
          return
        }
      }
      if (owner && !placed.has(node)) {
        const part = attr(node, DOOP_ATTR.part)
        if (!part) return
        const position = JSON.stringify([attr(owner, DOOP_ATTR.id), part])
        const use = templateOf(owner)?.children.get(part)
        if (!use || occupied.has(position) || (use !== def.id && !swapped.has(node))) return
        occupied.add(position)
      }
      if (
        node === selected ||
        (reset &&
          scope.has(node) &&
          !chain.includes(node) &&
          (props != null ||
            attr(node, DOOP_ATTR.inherited) != null ||
            attr(node, DOOP_ATTR.overrides) != null ||
            swapped.has(node)))
      ) {
        const position = propertyPath(node, path)
        if (!position) return
        if (position.configured) reset?.set(node, position.configured.inherited)
        if (node === selected) result = position
      }
    }
    return result
  }
}
