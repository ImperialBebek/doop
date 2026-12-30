import { isRecord } from './isRecord.ts'
import type { PropertyTemplate } from './propertyTemplate.ts'
import {
  inheritedNames,
  stableJson,
  MAX_NESTING_DEPTH,
  isDeleted,
  isHollow,
  renderRevOf,
  type WireComponentDef,
} from './components.ts'
import type { PropertyEdit, PropertyOwner } from './componentRuntime.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { isElementId } from './elementId.ts'

export type PropertyPosition = Pick<PropertyEdit, 'parent'> & {
  /** Kept separate from the command. Reset reveals the parent's defaults. */
  configured?: { defaults: Record<string, string>; inherited: string[] }
}

/** Walk out to the saved reference. Only an unbroken chain of editable
 * template positions can carry a nested assignment. Independently placed
 * children retain the chain of slots that locates their saved reference. */
export function propertyPath<T extends object>(
  target: T,
  {
    attr,
    ownerOf,
    definition,
    templateOf,
    placed,
    swapped,
    verify,
  }: {
    attr: (node: T, key: string) => string | null | undefined
    ownerOf: (node: T) => T | null | undefined
    definition: (id: string) => WireComponentDef | undefined
    templateOf: (owner: T) => PropertyTemplate
    placed: ReadonlyMap<T, { part: string; slotName: string }>
    swapped: ReadonlySet<T>
    verify?: (owner: T, step: PropertyOwner, child: T, inSlot: boolean) => boolean
  },
): PropertyPosition | undefined {
  let configured: PropertyPosition['configured']
  function validRoot(node: T) {
    const part = attr(node, DOOP_ATTR.part)
    return part == null || (!!part && templateOf(node)?.rootPart === part)
  }
  const path: PropertyOwner[] = []
  let child = target
  for (let owner = ownerOf(child); owner; owner = ownerOf(child)) {
    if (path.length >= MAX_NESTING_DEPTH - 1) return
    const slot = placed.get(child)
    const part = slot?.part ?? attr(child, DOOP_ATTR.part)
    const instanceId = attr(owner, DOOP_ATTR.id)
    const componentId = attr(owner, DOOP_ATTR.instance)
    const def = componentId && definition(componentId)
    if (
      !part ||
      !isElementId(instanceId) ||
      !def ||
      def.id !== componentId ||
      isHollow(def) ||
      isDeleted(def) ||
      Number(attr(owner, DOOP_ATTR.rev)) !== renderRevOf(def)
    )
      return
    const step = { instanceId, componentId, revision: def.rev, part }
    if (verify && !verify(owner, step, child, !!slot)) return
    if (slot) {
      path.push({ ...step, slotName: slot.slotName })
      child = owner
      continue
    }
    if (path.at(-1)?.slotName) return
    const template = templateOf(owner)
    const original = template?.editable.get(part)
    if (!original || (original !== attr(child, DOOP_ATTR.instance) && !swapped.has(child))) return
    const defaults = template?.configured.get(part)
    if (defaults) {
      const raw = attr(child, DOOP_ATTR.inherited)
      const inherited = raw == null ? Object.keys(defaults) : inheritedNames(raw)
      // No marker means an untouched placement. A legacy replacement may
      // have omitted props deliberately, so never guess at its assignments.
      // A child configured only with slot content has no props marker.
      const props = attr(child, DOOP_ATTR.props) ?? '{}'
      if (!inherited) return
      if (raw == null) {
        if (props !== stableJson(defaults)) return
      } else {
        try {
          const values: unknown = JSON.parse(props)
          if (!isRecord(values)) return
          if (inherited.some((name) => !Object.hasOwn(defaults, name) || values[name] !== defaults[name])) return
          if (Object.keys(defaults).some((name) => typeof values[name] !== 'string')) return
        } catch {
          return
        }
      }
      if (child === target) configured = { defaults, inherited }
    }
    path.push(step)
    child = owner
  }
  if (!validRoot(child)) return
  const [parent, ...through] = path.reverse()
  if (!parent) return {}
  return { parent: through.length ? { ...parent, through } : parent, ...(configured && { configured }) }
}
