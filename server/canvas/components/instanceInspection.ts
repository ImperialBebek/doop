import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import {
  attrOf,
  kidsOf,
  parseHtml,
  parseTemplateRoot,
  templateElements,
  isElement,
  nestedInstanceId,
  partsOf,
  readInstance,
  templateValueOf,
  type EngineContext,
  type Located,
} from '../../../shared/componentEngine.ts'
import { overrideChanges } from '../../../shared/overrideChanges.ts'
import { plainSlotText } from '../../../shared/propertySlots.ts'
import { keyed } from '../../../shared/schemaFields.ts'
import { fieldAssignment, partFieldKey } from '../../../shared/componentPropertyCommand.ts'
import { observePartField } from '../../../shared/partFields.ts'
import { isLocalPart, isStoredPart } from '../../../shared/propertyTemplate.ts'
import { propertyTree } from '../../../shared/propertyTree.ts'
import type { PropertyOwner } from '../../../shared/componentRuntime.ts'
import { htmlPropertyTemplate } from '../../../shared/nestedProperties.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { isElementId } from '../../../shared/elementId.ts'
import {
  definitionVersions,
  MAX_NESTING_DEPTH,
  USE_TAG,
  choiceDefault,
  directBindings,
  isDeleted,
  isHollow,
  renderRevOf,
  stableJson,
  type ComponentDef,
} from '../../../shared/components.ts'
import type { Frame } from '../../../shared/types.ts'

/**
 * The instances of a frame as an agent inspects them before it edits one: a list of them, or a binding that says what
 * the agent saw of one, which the edit hands back (server/agents/agentPropertyEdits.ts). Pure, so that a worker can do it for
 * a large frame (server/canvas/frames/frameChange/readFrame.ts).
 */

export const inspectInstances = z
  .strictObject({
    offset: z.int().nonnegative().optional(),
    reset_instance: z.literal(true).optional(),
    detach_instance: z.literal(true).optional(),
    edit_overrides: z.literal(true).optional(),
    reset_slot_owner: z.literal(true).optional(),
    swap_to: z.string().min(1).optional(),
    instance_id: z.string().optional(),
    property: z.string().min(1).optional(),
    part: z.string().min(1).optional(),
    field: partFieldKey.optional(),
    slot: z.string().min(1).optional(),
  })
  .describe(
    'List linked instances 20 at a time. Supply instance_id with a property or a plain text slot. Use part with field set to "text" or {"style":"color"} to inspect a local override, or part alone to reset it. Use swap_to with a replacement component ID for a keyed child. Use edit_overrides=true only for rich slots. Use reset_instance=true, reset_slot_owner=true or detach_instance=true to inspect the corresponding operation.',
  )

export type Inspection = z.infer<typeof inspectInstances>

/** What an agent asked to inspect, or why that cannot be asked. */
export function readInspection(
  raw: unknown,
): { asked: Inspection; error?: undefined } | { asked?: undefined; error: string } {
  const { data: asked } = inspectInstances.safeParse(raw)
  if (!asked) return { error: 'Invalid inspect_instances options.' }
  if (asked.field && !asked.part) return { error: 'Supply a part key with field.' }
  return { asked }
}

export const ownerBinding = z.strictObject({
  instance_id: z.string(),
  component_id: z.string(),
  revision: z.int().nonnegative(),
  part: z.string(),
  slot_name: z.string().min(1).optional(),
})
const parentBinding = ownerBinding.extend({
  through: z
    .array(ownerBinding)
    .min(1)
    .max(MAX_NESTING_DEPTH - 2)
    .optional(),
})

function describeOwner({ instanceId, componentId, revision, part, slotName }: PropertyOwner) {
  return {
    instance_id: instanceId,
    component_id: componentId,
    revision,
    part,
    ...(slotName && { slot_name: slotName }),
  }
}

const observation = z.strictObject({
  parent: parentBinding.optional(),
  canvas_id: z.string(),
  frame_id: z.string(),
  instance_id: z.string(),
  component_id: z.string(),
  revision: z.int().nonnegative(),
  version: z.int().nonnegative(),
  request_id: z.string(),
})

const binding = observation.extend({
  property: z.string(),
  assignment: z.string().nullable(),
  value: z.string().nullable(),
})

export const instanceDetach = observation
  .omit({ parent: true })
  .describe(
    'Copy the binding from inspect_instances with detach_instance=true. Detach an outer instance while keeping its contents and linked children. Send it alone.',
  )

export const overrideEdit = z
  .strictObject({
    binding: observation.omit({ parent: true }).extend({ definitions: overrideChanges.shape.definitions }),
    parts: overrideChanges.shape.parts,
  })
  .describe(
    'Copy the edit_overrides binding. Use only returned slot keys. A slot replaces all contents including placed children. A null value restores the default fill. Send alone.',
  )
export const slotOwnerReset = observation
  .omit({ parent: true })
  .describe(
    'Copy the binding from inspect_instances with reset_slot_owner=true. Clears all slot contents, placed children and other assignments on an outer instance. Send it alone.',
  )

export const instanceReset = observation
  .extend({ overrides_json: z.string() })
  .describe(
    'Copy the binding from inspect_instances with reset_instance=true. Clears assignments inside this instance, including nested edits. Keeps its placement.',
  )

export const childSwap = instanceReset
  .extend({
    parent: parentBinding,
    replacement: z.strictObject({ component_id: z.string(), revision: z.int().nonnegative() }),
  })
  .describe(
    'Copy the complete binding from inspect_instances with swap_to. Replaces a keyed child with the new component at its defaults. Check overrides_json for edits that will be removed.',
  )

export const partReset = observation
  .extend({
    part: z.string().min(1),
    override: z.strictObject({
      text: z.string().optional(),
      style: keyed(z.string().nullable()).optional(),
    }),
  })
  .describe('Copy the complete binding from inspect_instances with part. Reset just that part to the template.')

export const slotEdit = z.strictObject({
  binding: observation
    .omit({ parent: true })
    .extend({ part: z.string().min(1), slot: z.string().min(1), value: z.string() })
    .describe('Copy the complete binding from inspect_instances with slot.'),
  next: z.string().describe('Plain text. Use the template text to resume inheritance.'),
})

export const partEdit = z.strictObject({
  binding: observation
    .extend({
      part: z.string().min(1),
      field: partFieldKey,
      assignment: fieldAssignment,
      value: z.string().nullable(),
    })
    .describe('Copy the complete binding from inspect_instances with part and field.'),
  next: fieldAssignment.describe(
    'Use {"kind":"literal","value":"..."} for text or one CSS value, {"kind":"inherit"} for the template value, or {"kind":"remove"} to remove an inline template declaration.',
  ),
})

export const propertyEdit = z.strictObject({
  binding: binding.describe('Copy the complete binding from inspect_instances. Retry with the same binding and value.'),
  next: z
    .string()
    .nullable()
    .describe(
      'A label or URL (including an empty string), a declared variant or the string "true" or "false". Use null to inherit.',
    ),
})

/** How many instances one answer lists, and one edit may change. */
export const batchSize = 20

function ownerOf(el: Located['el']) {
  for (let node = el.parentNode; node && isElement(node); node = node.parentNode)
    if (attrOf(node, DOOP_ATTR.instance) !== undefined) return node
}

function listedPosition(el: Located['el']) {
  for (let node = el.parentNode; node && isElement(node); node = node.parentNode) {
    if (attrOf(node, DOOP_ATTR.instance) !== undefined) break
    const name = attrOf(node, DOOP_ATTR.slot)
    if (name) return { part: attrOf(node, DOOP_ATTR.part), slot_name: name }
  }
  return { part: attrOf(el, DOOP_ATTR.part) }
}

/** Inspect actual attributes, including inside inert template fragments.
 * Like the writer we reject mixed markup anywhere, but only live instances
 * belong in the agent's paginated list. Text and URLs can spell any marker. */
function inspectReferences(html: string) {
  const refs: Located[] = []
  const slots: Tree.Element[] = []
  let mixed = false
  const doc = parseHtml(html, { sourceCodeLocationInfo: true })
  const stack = kidsOf(doc).map((el) => ({ el, inert: false }))
  while (stack.length) {
    const { el, inert } = stack.pop()!
    if (attrOf(el, DOOP_ATTR.slot) !== undefined) slots.push(el)
    if (
      el.tagName === USE_TAG ||
      (attrOf(el, DOOP_ATTR.overrides) !== undefined && attrOf(el, DOOP_ATTR.instance) === undefined) ||
      attrOf(el, DOOP_ATTR.lostUse) !== undefined
    )
      mixed = true
    if (attrOf(el, DOOP_ATTR.instance) !== undefined) {
      const location = el.sourceCodeLocation
      if (inert || !location) mixed = true
      else refs.push({ el, start: location.startOffset, end: location.endOffset })
    }
    const content = 'content' in el ? (el as Tree.Template).content : undefined
    for (const child of kidsOf(content ?? el)) stack.push({ el: child, inert: inert || !!content })
  }
  return { refs: refs.sort((a, b) => a.start - b.start), slots, mixed }
}

/** The list or the binding, or why there is none. */
export type Inspected = ReturnType<typeof inspectInstancesIn>

/** What an inspection reads: one frame, and what the canvas has for it. */
export interface InspectedFrame {
  frame: Pick<Frame, 'id' | 'canvasId' | 'updatedAt'>
  html: string
  components: readonly ComponentDef[]
  ctx: EngineContext
  /** who writes the canvas, which names the requests it takes */
  writer: string
}

/** The frame is already authorized and loaded, and what is asked is checked (`readInspection`).
 * Compact HTML hides ordinary occurrence IDs. Keep discovery separate
 * from markup and never generate a target for a missing ID. */
export function inspectInstancesIn({ frame, html, components, ctx, writer }: InspectedFrame, asked: Inspection) {
  const {
    offset = 0,
    instance_id: id,
    property,
    part,
    field,
    slot,
    reset_instance,
    detach_instance,
    reset_slot_owner,
    edit_overrides,
    swap_to,
  } = asked
  const { refs, slots, mixed } = inspectReferences(html)
  if (
    id === undefined &&
    property === undefined &&
    part === undefined &&
    !slot &&
    !reset_instance &&
    !detach_instance &&
    !reset_slot_owner &&
    !edit_overrides &&
    !swap_to
  ) {
    return {
      instances: refs.slice(offset, offset + batchSize).map(({ el }) => {
        const component = attrOf(el, DOOP_ATTR.instance)!
        const key = attrOf(el, DOOP_ATTR.id)
        const owner = ownerOf(el)
        const ownerId = owner && attrOf(owner, DOOP_ATTR.id)
        return {
          ...(owner ? { parent_instance_id: isElementId(ownerId) ? ownerId : null, ...listedPosition(el) } : {}),
          instance_id: isElementId(key) ? key : null,
          component_id: component,
          component: ctx.find(component)?.name,
        }
      }),
      ...(offset + batchSize < refs.length ? { next_offset: offset + batchSize } : {}),
      property_edits: true,
    }
  }
  if (
    !isElementId(id) ||
    [part, slot, property, reset_instance, detach_instance, reset_slot_owner, edit_overrides, swap_to].filter(Boolean)
      .length !== 1 ||
    offset
  )
    return {
      error:
        'Supply instance_id with either property, part, slot, reset_instance=true, detach_instance=true, reset_slot_owner=true, edit_overrides=true or swap_to and omit the page offset.',
    }
  const found = refs.filter(({ el }) => attrOf(el, DOOP_ATTR.id) === id)
  if (found.length !== 1) return { error: 'Expected exactly one instance with this ID.' }
  const { el } = found[0]!
  const def = ctx.find(attrOf(el, DOOP_ATTR.instance)!)
  if (!def || isDeleted(def) || isHollow(def) || Number(attrOf(el, DOOP_ATTR.rev)) !== renderRevOf(def))
    return { error: 'The component is missing or its instance is out of date. Read the frame again.' }
  for (let node = el.parentNode; node && isElement(node); node = node.parentNode)
    if (attrOf(node, DOOP_ATTR.component) !== undefined) return { error: 'Edit this placement through its main.' }
  const identity = {
    canvas_id: frame.canvasId,
    frame_id: frame.id,
    instance_id: id,
    component_id: def.id,
    revision: def.rev,
    version: frame.updatedAt,
    request_id: writer + ':' + Date.now() + ':' + nanoid(),
  }
  // The writer checks the whole reference for lossless detachment.
  // Field-edit restrictions would exclude valid assignments like attrs.
  if (edit_overrides) {
    if (ownerOf(el) || !def.slots.length) return { error: 'Choose an outer instance that owns slots.' }
    return {
      binding: { ...identity, definitions: definitionVersions(components) },
      slots: [...partsOf(def.template)]
        .filter(([, info]) => info.isSlot)
        .map(([part, info]) => ({ part, name: attrOf(info.el, DOOP_ATTR.slot) })),
    }
  }
  if (reset_slot_owner) {
    if (ownerOf(el) || !def.slots.length) return { error: 'Choose an outer instance that owns slots.' }
    return {
      clears: 'All assignments, slot contents and placed children will be reset to the template.',
      slots: def.slots.map(({ name }) => name),
      binding: identity satisfies z.infer<typeof slotOwnerReset>,
    }
  }
  if (detach_instance) {
    if (ownerOf(el)) return { error: 'Choose an outer instance to detach.' }
    return { binding: identity satisfies z.infer<typeof instanceDetach> }
  }
  const templates = new Map<string, ReturnType<typeof htmlPropertyTemplate>>()
  function templateOf(node: Located['el']) {
    const def = ctx.find(attrOf(node, DOOP_ATTR.instance)!)
    if (!def) return
    if (!templates.has(def.id))
      templates.set(
        def.id,
        htmlPropertyTemplate(def, (id) => ctx.find(id)),
      )
    return templates.get(def.id)
  }
  if (mixed) return { error: 'Only simple references and their keyed or slotted children support guarded edits.' }
  const resolve = propertyTree(
    refs.map(({ el }) => el),
    slots,
    attrOf,
    (node) => (node.parentNode && isElement(node.parentNode) ? node.parentNode : undefined),
  )
  const position = resolve(
    id,
    (id) => ctx.find(id),
    (def) => {
      const root = parseTemplateRoot(def.template)
      return root ? templateElements(root) : []
    },
    templateOf,
    undefined,
    (_owner, { instanceId, part }, child, inSlot) =>
      inSlot || nestedInstanceId(instanceId, part) === attrOf(child, DOOP_ATTR.id),
  )
  if (!position) return { error: 'This instance has no unambiguous editable position. Read the frame again.' }
  const { parent } = position
  if (swap_to && (!parent || parent.slotName || position.configured))
    return { error: 'Only a keyed template child can be swapped.' }
  if ((reset_instance || swap_to) && def.slots.length)
    return {
      error: 'An instance that owns slots needs a separate reset. For an outer instance inspect reset_slot_owner=true.',
    }
  const state = readInstance(el, def, ctx)
  if (!state) return { error: 'The instance is unavailable.' }
  if (state.overrides.props && position.configured) {
    for (const name of position.configured.inherited) delete state.overrides.props[name]
    if (!Object.keys(state.overrides.props).length) delete state.overrides.props
  }
  const observed = {
    ...(parent
      ? {
          parent: {
            ...describeOwner(parent),
            ...(parent.through ? { through: parent.through.map(describeOwner) } : {}),
          },
        }
      : {}),
    ...identity,
  }
  if (slot) {
    const element = slots.find((node) => attrOf(node, DOOP_ATTR.slot) === slot && ownerOf(node) === el)
    const part = element && attrOf(element, DOOP_ATTR.part)
    const template = part && partsOf(def.template).get(part)?.el
    const value = element && plainSlotText(element)
    const fallback = template ? plainSlotText(template) : undefined
    if (parent || !part || value === undefined || fallback === undefined)
      return { error: 'Choose a plain text slot on an outer instance.' }
    return { fallback, binding: { ...observed, part, slot, value } satisfies z.infer<typeof slotEdit>['binding'] }
  }
  if (swap_to && observed.parent) {
    const incoming = ctx.find(swap_to)
    if (
      !incoming ||
      incoming.id !== swap_to ||
      incoming.id === def.id ||
      incoming.slots.length ||
      isDeleted(incoming) ||
      isHollow(incoming)
    )
      return { error: 'Choose the ID of another available component without slots.' }
    return {
      binding: {
        ...observed,
        parent: observed.parent,
        overrides_json: stableJson(state.overrides),
        replacement: { component_id: incoming.id, revision: incoming.rev },
      } satisfies z.infer<typeof childSwap>,
    }
  }
  if (reset_instance) {
    return {
      binding: { ...observed, overrides_json: stableJson(state.overrides) } satisfies z.infer<typeof instanceReset>,
    }
  }
  if (!property) {
    const override = part ? state.overrides.parts?.[part] : undefined
    if (field && part) {
      const current = (!override || isStoredPart(override)) && observePartField(templateOf(el), part, field, override)
      if (!current) return { error: 'Choose unbound leaf text or an independent inline style on a keyed part.' }
      return {
        binding: {
          ...observed,
          part,
          field,
          assignment: current.expected,
          value: current.expectedValue,
        } satisfies z.infer<typeof partEdit>['binding'],
      }
    }
    if (!part || !isLocalPart(override) || !templateOf(el)?.accepts(part, override))
      return { error: 'Choose a part with an independent text or style override.' }
    return { binding: { ...observed, part, override } satisfies z.infer<typeof partReset> }
  }
  const assignment = state.overrides.props?.[property] ?? null
  const prop = def.props.find((p) => p.name === property)
  const parts = partsOf(def.template)
  const bindings = directBindings(
    def.props,
    [...parts.values()].map((p) => p.el),
    (el) => attrOf(el, DOOP_ATTR.prop),
  )
  const choice = prop && choiceDefault(prop, assignment ?? undefined)
  if (!bindings.has(property) && choice === undefined)
    return { error: 'Choose a single bound label, link, image, variant or boolean from get_component.' }
  const value =
    assignment ??
    position.configured?.defaults[property] ??
    choice ??
    prop?.default ??
    templateValueOf(property, parts) ??
    null
  return {
    ...(prop?.type === 'enum' ? { options: prop.options } : {}),
    binding: {
      ...observed,
      property,
      assignment,
      value,
    } satisfies z.infer<typeof binding>,
  }
}
