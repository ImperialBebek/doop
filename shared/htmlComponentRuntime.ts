import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import {
  attrOf,
  boundProps,
  escapeAttr,
  findAllMarked,
  kidsOf,
  isElement,
  matchesUseRanges,
  nestedInstanceId,
  parseHtml,
  partsOf,
  parseTemplateRoot,
  templateElements,
  templateValueOf,
  instanceMarkup,
} from './componentEngine.ts'
import { changePartField } from './partFields.ts'
import { directAssignment, instanceReset } from './instanceReset.ts'
import type { ComponentRuntime, PropertyEdit, ComponentEdit, InstanceEdit } from './componentRuntime.ts'
import { isElementId } from './elementId.ts'
import {
  MAX_NESTING_DEPTH,
  USE_TAG,
  isDeleted,
  isHollow,
  isPropName,
  stableJson,
  type ComponentDef,
} from './components.ts'
import { changeSlotText } from './slotText.ts'
import { slotReferences } from './slotReferences.ts'
import { staticPropertySlots, staticTemplateFills } from './propertySlots.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { composeFrameHtml, type FrameResources } from './frameCompose.ts'
import type { ExpandedHtml, SourceHtml } from './frameHtml.ts'
import { restingHtml } from './frameRest.ts'
import { wakingHtml } from './frameWake.ts'
import {
  htmlPropertyTemplate,
  readNestedProperties,
  writeAssignment,
  type NestedProperties,
  type Assignment,
} from './nestedProperties.ts'
import { sameOverrides } from './slotKeys.ts'

type HtmlResources = Omit<FrameResources, 'components'> & { components: readonly ComponentDef[] }

// Do not decode a sibling as an editable assignment. Only embedded markup
// can conceal additional references. Swaps in the published owner also need
// their definitions, even when the child is currently hidden.
function scanOverrides(el: Tree.Element, dependencies?: Set<string>) {
  const raw = attrOf(el, 'overrides')
  if (raw === undefined) return true
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }
  if (!record(parsed) || !Object.keys(parsed).length) return false
  const stack = [parsed]
  while (stack.length) {
    for (const part of Object.values(stack.pop()!)) {
      if (!record(part)) return false
      if (typeof part.swap === 'string') dependencies?.add(part.swap)
      if (record(part.use) && record(part.use.parts)) stack.push(part.use.parts)
      for (const value of [part.html, part.slot]) {
        if (typeof value === 'string' && (/<doop-use\b/i.test(value) || value.includes(DOOP_ATTR.instance)))
          return false
      }
    }
  }
  return true
}

/** Direct edits support canonical ID references. Walk each reachable template
 * once, including conditional children that a property change could reveal.
 * Check the union of template and swapped edges conservatively. A cycle
 * or excessive depth through a replacement must also refuse the write. */
function requiredDefinitions(
  ids: Set<string>,
  byId: ReadonlyMap<string, ComponentDef>,
  swaps: ReadonlyMap<string, Set<string>>,
  path: ReadonlySet<string>,
) {
  const heights = new Map<string, number>()
  const visiting = new Set<string>()
  const required: ComponentDef[] = []
  function visit(id: string, depth: number): number {
    if (visiting.has(id) || depth >= MAX_NESTING_DEPTH) return Infinity
    const known = heights.get(id)
    if (known !== undefined) return known
    const def = byId.get(id)
    if (!def || isHollow(def) || isDeleted(def)) return Infinity
    const root = parseTemplateRoot(def.template)
    if (!root || root.tagName === USE_TAG) return Infinity
    const elements = templateElements(root)
    if (
      path.has(id) &&
      def.slots.length &&
      !staticPropertySlots(def.slots, elements, attrOf, (el) =>
        el.parentNode && isElement(el.parentNode) ? el.parentNode : undefined,
      )
    )
      return Infinity
    visiting.add(id)
    let height = 1
    for (const el of elements) {
      if (attrOf(el, DOOP_ATTR.instance) !== undefined || attrOf(el, DOOP_ATTR.lostUse) !== undefined) return Infinity
      if (el.tagName !== USE_TAG) continue
      const child = attrOf(el, 'component') ?? ''
      if (
        attrOf(el, 'overrides') !== undefined ||
        (el.childNodes.length && !staticTemplateFills(el, byId.get(child)?.slots))
      )
        return Infinity
      height = Math.max(height, 1 + visit(child, depth + 1))
      if (height + depth > MAX_NESTING_DEPTH) return Infinity
    }
    for (const swap of swaps.get(id) ?? []) {
      height = Math.max(height, 1 + visit(swap, depth + 1))
      if (height + depth > MAX_NESTING_DEPTH) return Infinity
    }
    visiting.delete(id)
    heights.set(id, height)
    required.push(def)
    return height
  }
  for (const id of ids) if (visit(id, 0) > MAX_NESTING_DEPTH) return
  return required
}

/** A different root tag may be moved out of its parent by the HTML parser.
 * Check the affected outer reference alone. The child must remain editable
 * at that position and the override tree must survive compaction. */
function keepsSwap(
  reference: string,
  required: readonly ComponentDef[],
  edit: InstanceEdit,
  overrides: string | undefined,
) {
  const parent = edit.parent!
  const step = parent.through?.at(-1) ?? parent
  const view = wakingHtml(reference, required, 'component swap')
  const instances = findAllMarked(view, DOOP_ATTR.instance)
  const matches = instances.filter(({ el }) => attrOf(el, DOOP_ATTR.id) === edit.instanceId)
  if (matches.length !== 1) return false
  const { el, start, end } = matches[0]!
  // A newly nested slot would keep the readers from targeting this tree again.
  const withSlots = new Set(required.filter((def) => def.slots.length).map((def) => def.id))
  if (
    instances.some(
      (child) => child.start >= start && child.end <= end && withSlots.has(attrOf(child.el, DOOP_ATTR.instance)!),
    )
  )
    return false
  if (attrOf(el, DOOP_ATTR.instance) !== edit.componentId || attrOf(el, DOOP_ATTR.part) !== step.part) return false
  for (let node = el.parentNode; node && isElement(node); node = node.parentNode) {
    if (attrOf(node, DOOP_ATTR.instance) === undefined) continue
    if (attrOf(node, DOOP_ATTR.id) !== step.instanceId || attrOf(node, DOOP_ATTR.instance) !== step.componentId)
      return false
    const compact = restingHtml(view, required)
    const roots = findAllMarked(compact, 'component')
    const root = roots.find(({ start, end }) => start === 0 && end === compact.length)?.el
    return !!root && root.tagName === USE_TAG && sameOverrides(attrOf(root, 'overrides'), overrides)
  }
  return false
}

function changeProperty(
  def: ComponentDef,
  edit: PropertyEdit,
  current: string | undefined,
  slotted: boolean,
  parentValue?: string,
) {
  const { componentId, revision, instanceId, parent, property, expected, next } = edit
  const prop = def.props.find((item) => item.name === property)
  if (!isPropName(property) || !prop) return { kind: 'unsupported' as const, reason: 'Unknown instance or property.' }
  if (
    prop.type !== 'enum' &&
    prop.type !== 'boolean' &&
    !boundProps(parseTemplateRoot(def.template)).includes(property)
  )
    return { kind: 'unsupported' as const, reason: 'The property has no binding in this template.' }
  if (next.kind === 'literal') {
    const value = next.value
    if (
      value.includes('\0') ||
      (prop.type === 'enum' && !prop.options?.includes(value)) ||
      (prop.type === 'boolean' && value !== 'true' && value !== 'false')
    )
      return { kind: 'unsupported' as const, reason: 'Invalid property value.' }
  }

  // Slot markup is serialized and parsed again during expansion. That
  // second parse normalizes even an encoded CR to LF. Either direction
  // must survive it for a retried edit and its inverse to agree.
  if (slotted && (current?.includes('\r') || (next.kind === 'literal' && next.value.includes('\r'))))
    return { kind: 'unsupported' as const, reason: 'Use LF line endings for a property inside a slot.' }
  if (current !== (expected.kind === 'inherit' ? undefined : expected.value))
    return { kind: 'conflict' as const, reason: 'The assignment changed.' }
  if (current !== undefined && prop.type === 'enum' && !prop.options?.includes(current))
    return { kind: 'unsupported' as const, reason: 'The existing assignment is not a declared option.' }
  // The previous assignment must also be valid when it becomes the next
  // value on undo, including on legacy boolean references.
  if (current !== undefined && prop.type === 'boolean' && current !== 'true' && current !== 'false')
    return { kind: 'unsupported' as const, reason: 'The existing assignment is not a boolean.' }
  const inherited = () => parentValue ?? prop.default ?? templateValueOf(property, partsOf(def.template)) ?? null
  const effective = current ?? inherited()
  if (effective !== edit.expectedValue) return { kind: 'conflict' as const, reason: 'The property value changed.' }
  const value = next.kind === 'inherit' ? undefined : next.value
  if (value === current) return { kind: 'change', inverse: null } as const
  // A reverse edit needs the assignment and effective value *after* this
  // change, including the template fallback revealed by a reset.
  const inverse = {
    componentId,
    revision,
    instanceId,
    ...(parent ? { parent } : {}),
    property,
    expected: next,
    expectedValue: next.kind === 'literal' ? next.value : inherited(),
    next: expected,
  }
  return { kind: 'change', value, inverse } as const
}

/** Adapt existing HTML definitions without rewriting rows or sending parser
 * objects to the inspector. Keep the part fields used by get_component. */
export const htmlComponentRuntime = {
  inspect(def: ComponentDef) {
    const parts = [...partsOf(def.template)].map(([key, info]) => ({
      key,
      tag: info.el.tagName,
      ...(attrOf(info.el, 'class') ? { class: attrOf(info.el, 'class') } : {}),
      ...(info.textProp ? { text_prop: info.textProp } : {}),
      ...(info.isSlot ? { slot: attrOf(info.el, DOOP_ATTR.slot) } : {}),
      ...(info.isUse ? { component: attrOf(info.el, 'component') } : {}),
    }))
    return {
      id: def.id,
      name: def.name,
      revision: def.rev,
      props: def.props,
      slots: def.slots,
      variants: def.props.filter((prop) => prop.type === 'enum'),
      parts,
      implementation: { runtime: 'html', template: def.template, css: def.rawCss },
    }
  },
  /** One targeted edit on a canonical reference. Use source offsets rather
   * than serializing the DOM so even comments and whitespace survive. */
  applyEdit(source, { components }, edit: ComponentEdit, converted = false) {
    const { componentId, revision, instanceId, parent } = edit
    const ownerId = parent?.instanceId ?? instanceId
    const ownerComponent = parent?.componentId ?? componentId
    const steps = parent ? [parent, ...(parent.through ?? [])] : []
    // A chain of slot placements selects the independently stored use.
    // Keyed steps below it address assignments on that use.
    let slotCount = 0
    while (steps[slotCount]?.slotName) slotCount++
    const path = steps.length > slotCount ? steps.slice(slotCount) : undefined
    if (path?.some((step) => step.slotName))
      return { kind: 'unsupported', reason: 'A template child cannot own an independent slot placement.' }
    // Direct edits have a one-ID path. A second occurrence of any path
    // ID in a slot or an outer reference would make the target ambiguous.
    const pathIds = new Set([instanceId])
    if (parent) pathIds.add(parent.instanceId)
    for (const step of parent?.through ?? []) pathIds.add(step.instanceId)
    if (parent && pathIds.size !== (parent.through?.length ?? 0) + 2)
      return { kind: 'conflict', reason: 'The instance path contains duplicate IDs.' }
    const byId = new Map(components.map((component) => [component.id, component]))
    if (byId.size !== components.length) return { kind: 'unsupported', reason: 'Duplicate component IDs.' }
    const def = byId.get(componentId)
    if (!def || def.rev !== revision || isDeleted(def) || isHollow(def))
      return { kind: 'conflict', reason: 'The component definition changed.' }
    if (!isElementId(instanceId)) return { kind: 'unsupported', reason: 'Unknown instance.' }

    let malformed = false
    const doc = parseHtml(source, {
      sourceCodeLocationInfo: true,
      onParseError: (error) => {
        // A redundant head tag in legacy pages is ignored by the HTML parser.
        // Reference boundaries must still agree with the resolver below.
        if (error.code !== 'missing-doctype' && error.code !== 'misplaced-start-tag-for-head-element') malformed = true
      },
    })
    if (malformed) return { kind: 'unsupported', reason: 'The HTML needs repair before a direct edit.' }
    const ids = new Set<string>()
    const swaps = new Map<string, Set<string>>()
    const ranges = new Map<number, number>()
    const stack = kidsOf(doc)
    const templates = new Map<string, ReturnType<typeof htmlPropertyTemplate>>()
    function templateOf(id: string) {
      const owner = byId.get(id)
      if (!owner) return
      if (!templates.has(id))
        templates.set(
          id,
          htmlPropertyTemplate(owner, (id) => byId.get(id)),
        )
      return templates.get(id)
    }
    let owner: Tree.Element | undefined
    const placements = new Map<string, { el: Tree.Element; owner: Tree.Element; name: string }>()
    while (stack.length) {
      const el = stack.pop()!
      if (el.tagName === USE_TAG) {
        const location = el.sourceCodeLocation
        if (!location?.startTag || !location.endTag || !isElementId(attrOf(el, 'id')))
          return { kind: 'unsupported', reason: 'A simple reference with a stable ID is required.' }
        const ref = attrOf(el, 'component') ?? ''
        const isOwner = attrOf(el, 'id') === ownerId
        // Converting an expanded row also rewrites its siblings. Lock every
        // definition used by that conversion, including on an undo.
        const dependencies = isOwner || converted ? ids : undefined
        dependencies?.add(ref)
        if (location.startTag.endOffset !== location.endTag.startOffset) {
          const children = slotReferences(el, dependencies ? byId : undefined, source)
          if (!children) return { kind: 'unsupported', reason: 'A slot contains complex or ambiguous content.' }
          for (const child of children) {
            dependencies?.add(child.component)
            if (pathIds.has(child.id)) {
              if (!isOwner || child.id === ownerId || placements.has(child.id))
                return { kind: 'conflict', reason: 'The instance path also occurs in a slot.' }
              placements.set(child.id, child)
            }
            if (!scanOverrides(child.el, dependencies))
              return { kind: 'unsupported', reason: 'The fill may contain other references.' }
          }
        }
        // Sibling references stay byte-for-byte unchanged. Their identities
        // matter, but their templates and assignments need no validation.
        if (!scanOverrides(el, dependencies))
          return { kind: 'unsupported', reason: 'The reference may contain other instances.' }
        ranges.set(location.startOffset, location.endOffset)
        if (!isOwner && pathIds.has(attrOf(el, 'id')!))
          return { kind: 'conflict', reason: 'The child ID also identifies an outer instance.' }
        if (isOwner) {
          if (owner) return { kind: 'conflict', reason: 'More than one occurrence has this ID.' }
          owner = el
        }
      }
      if (
        attrOf(el, DOOP_ATTR.instance) !== undefined ||
        (attrOf(el, DOOP_ATTR.component) !== undefined && pathIds.has(attrOf(el, DOOP_ATTR.id) ?? '')) ||
        attrOf(el, DOOP_ATTR.lostUse) !== undefined
      )
        return { kind: 'unsupported', reason: 'Mixed markup, mains and nested references require a separate edit.' }
      // Slot references have their own ranges, checked within each fill.
      if (el.tagName === USE_TAG) continue
      // parse5 stores HTML template descendants in a separate fragment.
      // The resolver expands references there too, so they count toward uniqueness.
      const children = 'content' in el ? (el as Tree.Template).content : el
      for (const child of kidsOf(children)) stack.push(child)
    }
    if (!owner || attrOf(owner, 'component') !== ownerComponent || placements.size !== slotCount)
      return { kind: 'conflict', reason: 'The instance was removed or swapped.' }
    if (!matchesUseRanges(source, ranges))
      return { kind: 'unsupported', reason: 'The parser and resolver disagree about component references.' }
    // A main elsewhere on the page is untouched. A placement inside
    // one belongs to the shared definition and needs a definition edit.
    for (let node = owner.parentNode; node; node = node.parentNode) {
      if (!isElement(node)) {
        if (node.nodeName === '#document-fragment')
          return { kind: 'unsupported', reason: 'Choose a live placement outside a template.' }
        break
      }
      if (attrOf(node, DOOP_ATTR.component) !== undefined)
        return { kind: 'unsupported', reason: 'Edit this nested placement through its main.' }
    }
    // Earlier clients also stamped the template root key on standalone references.
    const rootPart = attrOf(owner, DOOP_ATTR.part)
    if (
      attrOf(owner, DOOP_ATTR.component) !== undefined ||
      (rootPart !== undefined && (!rootPart || rootPart !== templateOf(ownerComponent)?.rootPart))
    )
      return { kind: 'unsupported', reason: 'This instance requires checking its part overrides.' }
    let target: Tree.Element = owner
    for (let i = 0; i < slotCount; i++) {
      const step = steps[i]!
      const child = steps[i + 1] ?? edit
      const placement = placements.get(child.instanceId)
      const container = byId.get(step.componentId)
      const slot = container && partsOf(container.template).get(step.part)
      if (
        !placement ||
        placement.owner !== target ||
        placement.name !== step.slotName ||
        !slot?.isSlot ||
        attrOf(slot.el, DOOP_ATTR.slot) !== step.slotName ||
        attrOf(placement.el, 'component') !== child.componentId ||
        byId.get(child.componentId)?.rev !== child.revision
      )
        return { kind: 'conflict', reason: 'The slotted instance was moved, duplicated or swapped.' }
      target = placement.el
    }
    const raw = attrOf(target, 'overrides')
    const parts: NestedProperties | undefined =
      raw === undefined ? {} : readNestedProperties(raw, attrOf(target, 'component')!, templateOf, swaps)
    if (!parts) return { kind: 'unsupported', reason: 'The reference has complex part overrides.' }
    const outer = owner.sourceCodeLocation
    const location = target.sourceCodeLocation
    if (!outer || !location?.startTag || !location.endTag)
      return { kind: 'unsupported', reason: 'A complete component reference is required.' }
    if (parent && byId.get(ownerComponent)?.rev !== parent.revision)
      return { kind: 'conflict', reason: 'The containing component changed.' }
    let branch: Assignment | undefined = { parts }
    let current = 'property' in edit ? attrOf(target, edit.property) : undefined
    let parentValue: string | undefined
    if (path) {
      for (const [index, step] of path.entries()) {
        const child = path[index + 1] ?? edit
        const template = templateOf(step.componentId)
        const original = template?.editable.get(step.part)
        const entry: NestedProperties[string] | undefined = branch?.parts?.[step.part]
        if (
          !original ||
          (entry?.swap ?? original) !== child.componentId ||
          nestedInstanceId(step.instanceId, step.part) !== child.instanceId ||
          byId.get(child.componentId)?.rev !== child.revision
        )
          return { kind: 'conflict', reason: 'The keyed child changed.' }
        if ('property' in edit) {
          current = entry?.use?.props?.[edit.property]
          parentValue = template?.configured.get(step.part)?.[edit.property]
        }
        branch = entry?.use
      }
    }
    const reset =
      'expectedInstance' in edit
        ? instanceReset(edit, path ? (branch ?? {}) : directAssignment(target, parts), byId, templateOf, swaps)
        : undefined
    if (reset && reset.kind !== 'reset') return reset
    const required = requiredDefinitions(
      ids,
      byId,
      swaps,
      new Set([componentId, ...steps.map((step) => step.componentId)]),
    )
    if (!required) return { kind: 'unsupported', reason: 'The document has unresolved or complex dependencies.' }
    let attribute = 'overrides'
    let replacement: string | undefined
    let inverse: ComponentEdit
    const patch = (inverse: ComponentEdit, start: number, end: number, text: string) => ({
      kind: 'patch' as const,
      required,
      inverse,
      reference: {
        before: source.slice(outer.startOffset, outer.endOffset),
        after: source.slice(outer.startOffset, start) + text + source.slice(end, outer.endOffset),
      },
      source: (source.slice(0, start) + text + source.slice(end)) as SourceHtml,
    })
    if ('slotName' in edit) {
      if (parent || !directAssignment(owner, parts))
        return { kind: 'unsupported', reason: 'This slot needs a more complex edit.' }
      const change = changeSlotText(owner, def, source, required, edit)
      if (change.kind !== 'change') return change
      if (!change.inverse) return { kind: 'patch', source, required, inverse: null, reference: undefined }
      return patch(change.inverse, change.start, change.end, change.text)
    }
    if ('field' in edit) {
      const current = branch?.parts?.[edit.part]
      if (current?.use || !directAssignment(target, parts))
        return { kind: 'unsupported', reason: 'This reference has more complex overrides.' }
      const changed = changePartField(templateOf(componentId), edit, current)
      if (changed.kind !== 'change') return changed
      inverse = changed.inverse
      replacement = writeAssignment(parts, path ?? [], templateOf, (target) => {
        if (changed.value) (target.parts ??= {})[edit.part] = changed.value
        else if (target.parts) delete target.parts[edit.part]
      })
    } else if ('part' in edit) {
      const { part, expectedPart, restorePart } = edit
      const template = templateOf(componentId)
      const value = expectedPart ?? restorePart
      if (!value || !template?.accepts(part, value) || (expectedPart && restorePart))
        return { kind: 'unsupported', reason: 'Only an independent text or style override can be reset.' }
      if (stableJson(branch?.parts?.[part] ?? null) !== stableJson(expectedPart))
        return { kind: 'conflict', reason: 'The part override changed.' }
      replacement = writeAssignment(parts, path ?? [], templateOf, (target) => {
        if (restorePart) {
          const fields = (target.parts ??= {})
          fields[part] = restorePart
        } else if (target.parts) delete target.parts[part]
      })
      inverse = { ...edit, expectedPart: restorePart, restorePart: expectedPart }
    } else if ('expectedInstance' in edit) {
      if (!reset?.inverse) return { kind: 'patch', source, required, inverse: null, reference: undefined }
      inverse = reset.inverse
      if (!path) {
        const markup = instanceMarkup(
          componentId,
          { componentId, instanceId, rev: revision, overrides: reset.next },
          def,
          attrOf(target, DOOP_ATTR.part),
          true,
        )
        return patch(inverse, location.startOffset, location.endOffset, markup.replaceAll('\r', '&#13;'))
      }
      if (edit.replacement) {
        const step = path.at(-1)!
        replacement = writeAssignment(parts, path.slice(0, -1), templateOf, (owner) => {
          const fields = (owner.parts ??= {})
          if (reset.swap) fields[step.part] = { swap: reset.swap, use: reset.next }
          else if (reset.next.props || reset.next.parts) fields[step.part] = { use: reset.next }
          else delete fields[step.part]
        })
      } else {
        replacement = writeAssignment(parts, path, templateOf, (target) => {
          delete target.props
          delete target.parts
          Object.assign(target, reset.next)
        })
      }
    } else {
      const result = changeProperty(def, edit, current, !!slotCount, parentValue)
      if (result.kind !== 'change') return result
      if (!result.inverse) return { kind: 'patch', source, required, inverse: null, reference: undefined }
      inverse = result.inverse
      if (path) {
        replacement = writeAssignment(parts, path, templateOf, (target) => {
          if (result.value === undefined) {
            if (target.props) delete target.props[edit.property]
          } else {
            const props = (target.props ??= {})
            props[edit.property] = result.value
          }
        })
      } else {
        attribute = edit.property
        replacement = result.value
      }
    }
    const present = attrOf(target, attribute) !== undefined
    const range = present ? location.attrs?.[attribute] : undefined
    if (present && !range) return { kind: 'unsupported', reason: 'Missing property location.' }
    const insert = location.startTag.endOffset - 1
    // Consume the single separator introduced by an insertion, leaving surrounding markup intact.
    const start =
      range && replacement === undefined && source[range.startOffset - 1] === ' '
        ? range.startOffset - 1
        : (range?.startOffset ?? insert)
    const end = range?.endOffset ?? insert
    const text =
      replacement === undefined
        ? ''
        : `${range ? '' : ' '}${attribute}="${escapeAttr(replacement).replaceAll('\r', '&#13;')}"`
    const result = patch(inverse, start, end, text)
    if (
      'replacement' in edit &&
      edit.replacement &&
      reset?.inverse &&
      (!keepsSwap(result.reference.before, required, edit, attrOf(owner, 'overrides')) ||
        !keepsSwap(result.reference.after, required, reset.inverse, replacement))
    )
      return { kind: 'unsupported', reason: 'The swap cannot be represented at this position.' }
    return result
  },
  resolve(source, resources, where) {
    return wakingHtml(source, resources.components, where)
  },
  renderStatic(view, resources) {
    return composeFrameHtml(view, resources)
  },
} satisfies ComponentRuntime<ComponentDef, SourceHtml, ExpandedHtml, HtmlResources>
