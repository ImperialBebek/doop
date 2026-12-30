import { z } from 'zod'
import {
  attrOf,
  contextOfDefs,
  normalizedAssignments,
  partsOf,
  stateFromUseAttrs,
  instanceMarkup,
} from './componentEngine.ts'
import type { ComponentDef } from './components.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { newInlineData } from './inlineData.ts'
import type { readOuter } from './outerInstance.ts'
import { sameStored, slotsAsEdited } from './slotKeys.ts'

const key = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !Object.hasOwn(Object.prototype, value))
const text = z
  .string()
  .max(512_000)
  .refine((value) => !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value))
// Retain the existing wire name for slot drafts and issued receipts.
// New assignments are confined to declared slot fills.
export const overrideChanges = z.strictObject({
  definitions: z.array(z.strictObject({ id: key, rev: z.int().nonnegative() })),
  parts: z
    .record(key, z.strictObject({ slot: text }).nullable())
    .refine((parts) => Object.keys(parts).length > 0 && Object.keys(parts).length <= 20)
    .meta({ propertyNames: undefined }),
})

type Current = Extract<ReturnType<typeof readOuter>, { kind: 'outer' }>
export function editedReference(
  current: Current,
  defs: readonly ComponentDef[],
  changes: z.infer<typeof overrideChanges>,
) {
  const { def, ref, reference } = current
  const ctx = contextOfDefs(() => defs)
  const state = stateFromUseAttrs(ref.el, def, { ...ctx, enumValues: 'stored' })
  const render = () => instanceMarkup(def.id, state, def, attrOf(ref.el, DOOP_ATTR.part), true)
  if (ctx.issues.length || !sameStored(render(), reference)) return
  if (newInlineData(JSON.stringify(changes.parts), current.expanded).length) return
  const template = partsOf(def.template)
  const parts = { ...state.overrides.parts }
  for (const [name, patch] of Object.entries(changes.parts)) {
    const part = template.get(name)
    if (!part?.isSlot || part.isUse) return
    const fill = { ...parts[name] }
    if (patch === null) delete fill.slot
    else fill.slot = slotsAsEdited(patch.slot, fill.slot ?? '')
    if (Object.keys(fill).length) parts[name] = fill
    else delete parts[name]
  }
  const normalized = normalizedAssignments({ ...state.overrides, parts }, def, ctx)
  if (ctx.issues.length) return
  const kept = normalized.parts ?? {}
  // The marker serializes ordinary assignments by key, then readInstance
  // visits slot-only fills in template order. Keep that order even when
  // changes arrive in a different order.
  const marked = Object.keys(kept)
    .filter((k) => Object.keys(kept[k]!).some((field) => field !== 'slot'))
    .sort()
  const ordered = Object.fromEntries(
    [...marked, ...template.keys()].filter((k) => Object.hasOwn(kept, k)).map((k) => [k, kept[k]!]),
  )
  if (Object.keys(ordered).length !== Object.keys(kept).length) return
  state.overrides = { ...normalized, parts: ordered }
  const result = render()
  if (newInlineData(result, reference).length) return
  return result
}
