import { nestingOf, type ComponentUsage } from '../../../shared/componentCommands.ts'
import { isApproved } from '../../../shared/frameStatuses.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { storedReferences } from '../../db/writes/componentRows.ts'
import { describedStill, filedOutline, placedIn } from '../frames/storedText.ts'

/* A placement can count as in use even when an override hides it in the rendered frame. */
export interface ComponentPlacement extends ComponentUsage {
  /** instances placed on the canvas, in a frame or in the content of another instance */
  instances: number
  /** the frames placing it */
  frames: ComponentUsage['frames']
  /** the components with it in their own template, by name */
  inside: string[]
  /** is it placed, or built into a component that is, however deep? */
  inUse: boolean
}

export const NOT_PLACED: ComponentPlacement = { instances: 0, frames: [], inside: [], inUse: false }

export function placementsOf(canvas: Canvas): Map<string, ComponentPlacement> {
  const defs = canvas.components ?? []
  const nesting = nestingOf(defs, storedReferences)
  const names = new Map(defs.map((def) => [def.id, def.name]))
  const placements = new Map<string, ComponentPlacement>()
  for (const { id } of defs) {
    const inside = nesting.directlyAbove(id).flatMap((outer) => names.get(outer) ?? [])
    placements.set(id, { ...NOT_PLACED, frames: [], inside: inside.sort() })
  }
  for (const frame of canvas.frames) {
    for (const [id, instances] of placedIn(frame, defs)) {
      const placement = placements.get(id)
      if (!placement) continue
      placement.instances += instances
      placement.frames.push({ id: frame.id, name: frame.name, instances, approved: isApproved(frame.approval) })
    }
  }
  for (const [id, placement] of placements)
    placement.inUse = [id, ...nesting.above(id)].some((user) => placements.get(user)?.instances)
  return placements
}

/** Only a current placement list can rule out an unloaded frame. A match may still be hidden by a swap. */
export function candidateFrames(canvas: Canvas, ids: readonly string[]) {
  const defs = canvas.components ?? []
  const graph = nestingOf(defs, storedReferences)
  const wanted = new Set(ids)
  for (const id of ids) for (const parent of graph.above(id)) wanted.add(parent)
  const mains = new Set(defs.flatMap((def) => (wanted.has(def.id) && def.mainFrameId ? [def.mainFrameId] : [])))
  return (frame: Frame) => {
    if (mains.has(frame.id) || !describedStill(frame)) return true
    const outline = filedOutline(frame)
    if (!outline?.verified) return true
    for (const id of outline.placed.keys()) if (wanted.has(id)) return true
    return false
  }
}

export function placementOf(canvas: Canvas, id: string): ComponentPlacement {
  const defs = canvas.components ?? []
  const graph = nestingOf(defs, storedReferences)
  const parents = graph.above(id)
  const direct = new Set(graph.directlyAbove(id))
  const inside = defs
    .filter((def) => direct.has(def.id))
    .map((def) => def.name)
    .sort()
  const result: ComponentPlacement = { ...NOT_PLACED, frames: [], inside }
  for (const frame of canvas.frames) {
    const counts = placedIn(frame, defs)
    const instances = counts.get(id)
    if (instances) {
      result.instances += instances
      result.frames.push({ id: frame.id, name: frame.name, instances, approved: isApproved(frame.approval) })
      result.inUse = true
    } else if (!result.inUse)
      for (const parent of counts.keys())
        if (parents.has(parent)) {
          result.inUse = true
          break
        }
  }
  return result
}
