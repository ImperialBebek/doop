import { recordUndo } from '../../db/writes/journal.ts'
import { DependencyIndex } from '../../../shared/dependencyIndex.ts'
import type { ComponentUsage } from '../../../shared/componentCommands.ts'
import { isApproved } from '../../../shared/frameStatuses.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { candidateFrames } from './componentPlacements.ts'
import { htmlLoaded, instancesShown, mentionsAny, rendersOnRead } from '../frames/frameHtml.ts'

/**
 * Scan each frame once for all components. Cache counts without retaining HTML, and keep the last known counts
 * for unloaded pages.
 */

export type { ComponentUsage }

/** Component edits can change rendered HTML without advancing updatedAt. */
const stampOf = (frame: Frame) => `${frame.updatedAt}:${frame.rendered ?? 0}`

const scanned = new WeakMap<Canvas, DependencyIndex>()

/** Reloading can pick up newer component markup. */
export function forgetCounts(canvas: Canvas, frameId: string) {
  scanned.get(canvas)?.delete(frameId)
}

function countsOf(kept: DependencyIndex, frame: Frame) {
  const stamp = stampOf(frame)
  const known = kept.dependencies(frame.id, stamp)
  // A cold page keeps its last counts until it wakes. The store calls
  // forgetCounts if rendering on wake changed the stored document.
  if (known) return known
  // An unloaded, unindexed frame still triggers the existing page load
  // and retry. Never interpret a missing document as zero instances.
  const counts = instancesShown(frame)
  // A command can ask for usage before its transaction settles. Discard
  // speculative counts on rollback even if the next edit reuses the stamp.
  recordUndo(() => kept.delete(frame.id))
  kept.replace(frame.id, stamp, counts)
  return counts
}

function addFrame(usage: ComponentUsage, frame: Frame, instances: number) {
  usage.instances += instances
  // Resolve name, order and sign-off live, even on a cache hit.
  usage.frames.push({ id: frame.id, name: frame.name, instances, approved: isApproved(frame.approval) })
}

function scan(
  canvas: Canvas,
  visit: (frame: Frame, index: DependencyIndex, counts: ReadonlyMap<string, number>) => void,
  ids?: readonly string[],
) {
  const kept = indexOf(canvas)
  const present = new Set<string>()
  let candidates: ReturnType<typeof candidateFrames> | undefined
  for (const frame of canvas.frames) {
    present.add(frame.id)
    if (ids && rendersOnRead(frame) && !mentionsAny(frame, ids)) continue
    if (ids && !htmlLoaded(frame)) {
      candidates ??= candidateFrames(canvas, ids)
      if (!candidates(frame)) continue
    }
    visit(frame, kept, countsOf(kept, frame))
  }
  for (const frameId of kept.sources()) if (!present.has(frameId)) kept.delete(frameId)
}

/** How many instances of a component one frame has, nested ones included. */
export function instancesOf(canvas: Canvas, frame: Frame, id: string): number {
  return countsOf(indexOf(canvas), frame).get(id) ?? 0
}

function indexOf(canvas: Canvas): DependencyIndex {
  let kept = scanned.get(canvas)
  if (!kept) scanned.set(canvas, (kept = new DependencyIndex()))
  return kept
}

/** Usage in one pass. With a selection, only the requested components have complete counts. */
export function usageByComponent(canvas: Canvas, ids?: readonly string[]): Map<string, ComponentUsage> {
  const usage = new Map<string, ComponentUsage>()
  const selected = ids && new Set(ids)
  scan(
    canvas,
    (frame, _index, counts) => {
      for (const [id, instances] of counts) {
        if (selected && !selected.has(id)) continue
        let entry = usage.get(id)
        if (!entry) usage.set(id, (entry = { instances: 0, frames: [] }))
        addFrame(entry, frame, instances)
      }
    },
    ids,
  )
  return usage
}

/** A single lookup checks the frame stamps in canvas order without
 * materializing every other component's usage report. */
export function usageOf(canvas: Canvas, id: string): ComponentUsage {
  const usage: ComponentUsage = { instances: 0, frames: [] }
  scan(
    canvas,
    (frame, index) => {
      const count = index.consumers(id)?.get(frame.id)
      if (count) addFrame(usage, frame, count)
    },
    [id],
  )
  return usage
}
