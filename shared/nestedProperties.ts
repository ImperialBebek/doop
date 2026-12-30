import { z } from 'zod'
import { attrOf, directText, isElement, kidsOf, parseTemplateRoot, templateElements } from './componentEngine.ts'
import type { PropertyOwner } from './componentRuntime.ts'
import { MAX_NESTING_DEPTH, isPropName, stableJson, type ComponentDef, type WireComponentDef } from './components.ts'
import { propertyTemplate, isStoredPart, type PropertyTemplate, type StoredPart } from './propertyTemplate.ts'

export interface Assignment {
  props?: Record<string, string>
  parts?: NestedProperties
}
export interface NestedProperties {
  [part: string]:
    | { swap?: string; use: Assignment; inheritProps?: true }
    | (StoredPart & { swap?: never; use?: never; inheritProps?: never })
}

// Bound the parser itself. An untrusted overrides string must never
// reach recursive validation or serialization at arbitrary depth.
const key = z
  .string()
  .min(1)
  .refine((part) => !(part in Object.prototype))
const props = z.record(z.string().refine(isPropName), z.string()).refine((data) => Object.keys(data).length > 0)
function assignments(remaining: number): z.ZodType<NestedProperties> {
  const local = z.custom<StoredPart>(isStoredPart)
  const use = z.strictObject({
    props: props.optional(),
    parts: (remaining ? assignments(remaining - 1) : z.never()).optional(),
  })
  const child = z.strictObject({ swap: z.string().min(1).optional(), inheritProps: z.literal(true).optional(), use })
  return z.record(key, remaining ? z.union([local, child]) : local).refine((data) => Object.keys(data).length > 0)
}
const overrides = assignments(MAX_NESTING_DEPTH - 1)
export const savedAssignment = z.strictObject({ props: props.optional(), parts: overrides.optional() })

export function htmlPropertyTemplate(def: ComponentDef, definition: (id: string) => WireComponentDef | undefined) {
  const root = parseTemplateRoot(def.template)
  if (!root) return
  return propertyTemplate(
    templateElements(root),
    attrOf,
    (el) => (el.parentNode && isElement(el.parentNode) ? el.parentNode : undefined),
    (el) => el.attrs.map((attr) => attr.name),
    definition,
    (el) => (kidsOf(el).length ? undefined : directText(el)),
  )
}

/** Accept only the lossless form written by instanceMarkup. Re-encoding must
 * never silently remove extra fields or collapse duplicate JSON keys. */
export function readNestedProperties(
  raw: string,
  component: string,
  templateOf: (id: string) => PropertyTemplate,
  swaps: Map<string, Set<string>>,
) {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return
  }
  const result = overrides.safeParse(data)
  if (!result.success || stableJson(result.data) !== raw) return
  if (validParts(component, result.data, templateOf, swaps)) return result.data
}

export function validParts(
  component: string,
  parts: NestedProperties,
  templateOf: (id: string) => PropertyTemplate,
  swaps: Map<string, Set<string>>,
) {
  function valid(id: string, parts: NestedProperties): boolean {
    const template = templateOf(id)
    if (!template) return false
    for (const [part, value] of Object.entries(parts)) {
      const { use, swap } = value
      if (!use) {
        if (!template.accepts(part, value)) return false
        continue
      }
      const original = template.editable.get(part)
      if (!original || original === swap || (!swap && !use.props && !use.parts)) return false
      if (swap && value.inheritProps) return false
      if (template.configured.has(part) && !value.inheritProps) return false
      if (swap) {
        const targets = swaps.get(id) ?? new Set<string>()
        targets.add(swap)
        swaps.set(id, targets)
      }
      if (use.parts && !valid(swap ?? original, use.parts)) return false
    }
    return true
  }
  return valid(component, parts)
}

/** Only mutate the parsed override tree. Prune an empty branch on the
 * way back up, keeping siblings, owner assignments and even empty swaps. */
export function writeAssignment(
  parts: NestedProperties,
  path: readonly PropertyOwner[],
  templateOf: (id: string) => PropertyTemplate,
  change: (target: Assignment) => void,
) {
  function update(target: Assignment, index: number) {
    const step = path[index]
    if (!step) {
      change(target)
    } else {
      const branch = (target.parts ??= {})
      const configured = templateOf(step.componentId)?.configured.has(step.part)
      const { swap, use } = (branch[step.part] ??= configured ? { inheritProps: true, use: {} } : { use: {} })
      if (!use) throw new Error('Expected a validated child position')
      update(use, index + 1)
      if (!swap && !use.props && !use.parts) delete branch[step.part]
    }
    if (target.parts && !Object.keys(target.parts).length) delete target.parts
    if (target.props && !Object.keys(target.props).length) delete target.props
  }
  const root: Assignment = { parts }
  update(root, 0)
  return root.parts && stableJson(root.parts)
}
