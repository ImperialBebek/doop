import { nestingOf } from '../shared/componentCommands.ts'
import { findComponent, isHollow, type ComponentDef } from '../shared/components.ts'
import {
  fileFrameRefs,
  referringFrames,
  storedDependencies,
  unindexedFrames,
  type SqlDatabase,
} from './actor-db/rows.ts'

/** Null means a nested instance or an override needs a render for an exact count. */
export function actorCounts(
  db: SqlDatabase,
  defs: readonly ComponentDef[],
  componentId: string,
  read: (id: string) => string | undefined,
) {
  for (const { id } of unindexedFrames(db)) {
    const text = read(id)
    if (text !== undefined) fileFrameRefs(db, id, text)
  }
  const edges = storedDependencies(db)
  const parents = nestingOf(defs, (def) => edges.get(def.id)).above(componentId)
  const keys = new Set<string>()
  for (const def of defs)
    if (def.id === componentId || parents.has(def.id)) {
      keys.add(def.id.trim().toLowerCase())
      keys.add(def.name.trim().toLowerCase())
    }
  const hollow = isHollow(defs.find((def) => def.id === componentId))
  const result = new Map<string, number | null>()
  function add(id: string, count: number, render: boolean) {
    const prior = result.get(id)
    result.set(id, render || prior === null ? null : (prior ?? 0) + count)
  }
  for (const { frameId, reference, markers, placements } of referringFrames(db, keys)) {
    if (markers && (reference === componentId || parents.has(reference)))
      add(frameId, markers, reference !== componentId)
    if (!placements) continue
    const def = findComponent(defs, reference)
    if (def && (def.id === componentId || parents.has(def.id)))
      add(frameId, placements, hollow || def.id !== componentId)
  }
  return result
}
