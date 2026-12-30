import { nestingOf, type ComponentUsage } from '../../../shared/componentCommands.ts'
import { isApproved } from '../../../shared/frameStatuses.ts'
import type { Canvas } from '../../../shared/types.ts'
import { storedReferences } from '../../db/writes/componentRows.ts'
import { placedIn } from '../frames/storedText.ts'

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
