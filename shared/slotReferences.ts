import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { attrOf, isElement, kidsOf, matchesUseRanges, partsOfShared, reviveLostUses } from './componentEngine.ts'
import { MAX_INSTANCE_DEPTH, USE_TAG, type ComponentDef } from './components.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { isElementId } from './elementId.ts'
import type { SourceHtml } from './frameHtml.ts'
import { isSlotFill } from './slotKeys.ts'

/** Slot content is expanded independently of its owner. Check the source
 * ranges for each fill against that resolver, including any tags the HTML
 * parser silently discarded. Nested fills count for identity and dependency
 * checks. Each match records its immediate owner, even for repeated slot names. */
interface SlotReference {
  el: Tree.Element
  owner: Tree.Element
  id: string
  component: string
  name: string
}

export function slotReferences(
  use: Tree.Element,
  definitions: ReadonlyMap<string, ComponentDef> | undefined,
  source: SourceHtml,
  depth = 1,
): SlotReference[] | undefined {
  const def = definitions?.get(attrOf(use, 'component') ?? '')
  if ((definitions && !def?.slots.length) || depth >= MAX_INSTANCE_DEPTH) return
  const names = new Set(def?.slots.map(({ name }) => name))
  const slots = def && partsOfShared(def.template)
  const location = use.sourceCodeLocation
  let at = location?.startTag?.endOffset
  const references: SlotReference[] = []
  for (const child of use.childNodes) {
    if (!isElement(child) || child.tagName !== 'template' || !('content' in child) || !isSlotFill(child.attrs)) return
    /* its name now: stored with its key, the slot may have been renamed since */
    const slot = slots?.get(attrOf(child, DOOP_ATTR.slotKey) ?? '')
    const name = attrOf(slot?.isSlot ? slot.el : child, slot?.isSlot ? DOOP_ATTR.slot : 'slot')
    const span = child.sourceCodeLocation
    if (!name || (def && !names.delete(name)) || !span?.startTag || !span.endTag || span.startOffset !== at) return
    const start = span.startTag.endOffset
    const end = span.endTag.startOffset
    const inner = source.slice(start, end)
    const ranges = new Map<number, number>()
    const stack = kidsOf(child.content)
    while (stack.length) {
      const el = stack.pop()!
      if (
        el.tagName === 'template' ||
        attrOf(el, DOOP_ATTR.instance) !== undefined ||
        attrOf(el, DOOP_ATTR.component) !== undefined ||
        attrOf(el, DOOP_ATTR.lostUse) !== undefined ||
        attrOf(el, DOOP_ATTR.overrides) !== undefined ||
        attrOf(el, DOOP_ATTR.slot) !== undefined
      )
        return
      if (el.tagName !== USE_TAG) {
        for (const nested of kidsOf(el)) stack.push(nested)
        continue
      }
      const id = attrOf(el, 'id')
      const component = attrOf(el, 'component')
      const range = el.sourceCodeLocation
      if (
        !isElementId(id) ||
        !component ||
        !range?.startTag ||
        !range.endTag ||
        range.startOffset < start ||
        range.endOffset > end ||
        attrOf(el, DOOP_ATTR.part) !== undefined
      )
        return
      ranges.set(range.startOffset - start, range.endOffset - start)
      references.push({ el, owner: use, id, component, name })
      if (range.startTag.endOffset !== range.endTag.startOffset) {
        const nested = slotReferences(el, definitions, source, depth + 1)
        if (!nested) return
        for (const ref of nested) references.push(ref)
      }
    }
    if (!matchesUseRanges(inner, ranges) || reviveLostUses(inner) !== inner) return
    at = span.endOffset
  }
  if (at === location?.endTag?.startOffset) return references
}
