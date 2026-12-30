import { attrOf, findAllMarked, findMarked, matchesUseRanges, splice } from './componentEngine.ts'
import type { PropertySnapshot } from './componentPropertyCommand.ts'
import { USE_TAG, isDeleted, isHollow } from './components.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { componentsUsedBy } from './frameCompose.ts'
import { restingHtml } from './frameRest.ts'
import { wakingHtml } from './frameWake.ts'
import { sameStored } from './slotKeys.ts'

interface OuterTarget {
  instanceId: string
  componentId: string
  revision: number
}
export type OuterCommand = OuterTarget & { canvasId: string; frameId: string; requestId: string; baseVersion: number }

/** The markup without its record of what each instance overrides. */
function withoutOverrides(html: string) {
  const edits = findAllMarked(html, DOOP_ATTR.overrides).flatMap(({ el }) => {
    const at = el.sourceCodeLocation?.attrs?.[DOOP_ATTR.overrides]
    return at ? [{ start: at.startOffset - 1, end: at.endOffset, text: '' }] : []
  })
  return splice(html, edits)
}

// Structural edits operate on a complete reference, including rich slot
// content. Require one stable occurrence and lossless conversion in both
// directions. A restored slot child must not duplicate any retained ID.
// An override the main has caught up with is left out of a new reference.
// That loses nothing when the shorter one draws the same: an undo puts the
// stored reference back as it was.
export function readOuter(snapshot: PropertySnapshot, target: OuterTarget) {
  const { source, components, frameId } = snapshot
  const { instanceId, componentId, revision } = target
  const conflict = { kind: 'conflict', reason: 'The instance, its ID, or its definition changed.' } as const
  const unsupported = { kind: 'unsupported', reason: 'This instance cannot be edited losslessly.' } as const
  const def = components.find((item) => item.id === componentId)
  if (!def || def.rev !== revision || isDeleted(def) || isHollow(def)) return conflict
  const uses = findMarked(source, 'component').filter(({ el }) => el.tagName === USE_TAG)
  const ref = uses.find(({ el }) => attrOf(el, 'id') === instanceId)
  if (!ref || attrOf(ref.el, 'component') !== componentId) return conflict
  if (!matchesUseRanges(source, new Map(uses.map(({ start, end }) => [start, end])))) return unsupported
  const reference = source.slice(ref.start, ref.end)
  const report = { lost: 0, revived: [] }
  const before = wakingHtml(source, components, frameId, report)
  if (report.lost || report.revived.length) return unsupported
  const ids = new Set<string>()
  let root
  for (const located of findAllMarked(before, DOOP_ATTR.id)) {
    const id = attrOf(located.el, DOOP_ATTR.id)!
    if (ids.has(id)) return conflict
    ids.add(id)
    if (id === instanceId) root = located
  }
  if (!root || attrOf(root.el, DOOP_ATTR.instance) !== componentId) return conflict
  const expanded = before.slice(root.start, root.end)
  if (wakingHtml(reference, components, frameId) !== expanded) return unsupported
  const compact = restingHtml(expanded, components)
  if (
    !sameStored(compact, reference) &&
    withoutOverrides(wakingHtml(compact, components, frameId)) !== withoutOverrides(expanded)
  )
    return unsupported
  const required = componentsUsedBy(before, components)
  if (!required.includes(def) || required.some((item) => isHollow(item) || isDeleted(item))) return unsupported

  return { kind: 'outer', def, ref, reference, root, required, before, expanded } as const
}
