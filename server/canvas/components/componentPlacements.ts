import { nestingOf, type ComponentUsage } from '../../../shared/componentCommands.ts'
import { isApproved } from '../../../shared/frameStatuses.ts'
import type { Canvas } from '../../../shared/types.ts'
import { placedIn } from '../frames/storedText.ts'

/**
 * Where a canvas's components are used, for the lists agents and people read: from what each
 * frame places (`component_refs`) and what each component is built from (its definition). No
 * frame is rendered, and none out of memory is read (server/canvas/frames/frameOutlines.ts loads what this asks).
 *
 * A frame is listed for what it places itself, never for what those instances bring along: an
 * instance may hide, swap or fill in what its template holds, which only rendering it can tell.
 * `inside` says where to look on.
 *
 * What a change to one component reaches is counted from the frames as they render instead
 * (server/canvas/components/componentUsage.ts): that change renders them again anyway.
 */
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
  const nesting = nestingOf(defs)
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
