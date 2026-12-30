import { z } from 'zod'
import { referenceNames } from './componentCommands.ts'
import { definitionVersions, findComponent, isDeleted, isHollow } from './components.ts'
import { instanceMarkup } from './componentEngine.ts'
import type { PropertySnapshot } from './componentPropertyCommand.ts'
import { componentsUsedBy } from './frameCompose.ts'
import type { SourceHtml } from './frameHtml.ts'
import { newInlineData } from './inlineData.ts'
import { editedReference, type overrideChanges } from './overrideChanges.ts'
import { readOuter, type OuterCommand } from './outerInstance.ts'
import { sameStored } from './slotKeys.ts'

// Filled slots may contain arbitrary HTML. The removed reference and
// revision guards belong to the receipt and are never supplied as intent.
export const slotResetReceipt = z.strictObject({
  instanceId: z.string(),
  componentId: z.string(),
  revision: z.int().nonnegative(),
  reference: z.string(),
  restore: z.boolean(),
  applied: z.string().optional(),
  revisions: z.array(z.tuple([z.string(), z.int().nonnegative()])),
})

export function prepareSlotReset(
  snapshot: PropertySnapshot,
  command: OuterCommand,
  saved?: z.infer<typeof slotResetReceipt>,
  changes?: z.infer<typeof overrideChanges>,
) {
  const { canvasId, frameId, requestId, baseVersion, instanceId, componentId, revision } = command
  const conflict = {
    kind: 'conflict',
    reason: 'The instance, its slot contents or their definitions changed.',
  } as const
  if (
    canvasId !== snapshot.canvasId ||
    frameId !== snapshot.frameId ||
    baseVersion > snapshot.version ||
    (!saved && baseVersion !== snapshot.version)
  )
    return conflict
  const current = readOuter(snapshot, command)
  if (current.kind !== 'outer') return current
  if (changes && JSON.stringify(changes.definitions) !== JSON.stringify(definitionVersions(snapshot.components)))
    return conflict
  if (!changes && saved?.applied === undefined && !current.def.slots.length)
    return { kind: 'unsupported', reason: 'Choose an outer instance with slots.' } as const
  const applied = changes ? editedReference(current, snapshot.components, changes) : saved?.applied
  if (changes && !applied)
    return { kind: 'unsupported', reason: 'The requested part changes cannot be represented losslessly.' } as const
  const defaults =
    applied ??
    instanceMarkup(componentId, { componentId, instanceId, rev: revision, overrides: {} }, current.def, undefined)
  if (saved && !sameStored(current.reference, saved.restore ? defaults : saved.reference)) return conflict
  const replacement = saved?.restore ? saved.reference : defaults
  const { ref } = current
  const source = (snapshot.source.slice(0, ref.start) + replacement + snapshot.source.slice(ref.end)) as SourceHtml
  const next = readOuter({ ...snapshot, source }, command)
  if (next.kind !== 'outer') return next
  if (changes && newInlineData(next.expanded, current.expanded).length)
    return { kind: 'unsupported', reason: 'Use a hosted URL instead of inline data.' } as const
  // Raw slot content cannot escape its reference, introduce a second
  // target, or smuggle a write to the rest of the frame.
  if (next.reference !== replacement || (source !== snapshot.source && current.before === next.before)) return conflict
  // A hidden swap has no element in the expanded view. Follow compact
  // assignments too, including swaps and children of those definitions.
  const dependencies = new Map<string, number>()
  const required = new Set([...current.required, ...next.required])
  const pending = [current.reference, next.reference]
  for (const view of [current, next]) {
    for (const def of componentsUsedBy(view.expanded, snapshot.components)) {
      dependencies.set(def.id, def.rev)
      pending.push(def.template)
    }
  }
  while (pending.length) {
    for (const name of referenceNames(pending.pop()!).keys()) {
      const def = findComponent(snapshot.components, name)
      if (!def || isDeleted(def) || isHollow(def)) return conflict
      if (dependencies.has(def.id)) continue
      dependencies.set(def.id, def.rev)
      required.add(def)
      pending.push(def.template)
    }
  }
  if (
    saved &&
    (dependencies.size !== saved.revisions.length || saved.revisions.some(([id, rev]) => dependencies.get(id) !== rev))
  )
    return conflict
  const changed = source !== snapshot.source
  return {
    kind: changed ? 'ready' : 'unchanged',
    canvasId,
    frameId,
    requestId,
    baseVersion: snapshot.version,
    source,
    required: [...required],
    view: { before: current.before, after: next.before },
    inverse: changed
      ? {
          slotReset: {
            componentId,
            instanceId,
            revision,
            reference: saved?.reference ?? current.reference,
            restore: !saved?.restore,
            ...(applied !== undefined ? { applied } : {}),
            revisions: [...dependencies],
          },
        }
      : null,
  } as const
}
