import { recordUndo } from '../../db/writes/journal.ts'
import { DependencyIndex } from '../../../shared/dependencyIndex.ts'
import type { ComponentUsage } from '../../../shared/componentCommands.ts'
import { isApproved } from '../../../shared/frameStatuses.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { instancesShown } from '../frames/frameHtml.ts'

/**
 * Where every component of a canvas is used, from ONE pass over its frames.
 * The catalog in get_canvas used to split every frame's HTML once per
 * component: components × canvas bytes on each read. Here a frame's HTML is
 * scanned once for all instance markers (a string scan, never a parse) and the
 * counts are kept until that frame is written or rendered again: a frame write moves
 * the frame's `updatedAt` and a re-render its `rendered`, which is what a kept count is
 * checked against. A read after one frame changed scans that frame alone.
 * Unloaded pages keep their last known counts until they are read back.
 *
 * Only counts are kept, never HTML, so the cache holds nothing a dropped canvas
 * (store.evictIdle) would need back, and a canvas that is deleted takes its
 * entry along (the cache is keyed weakly by the canvas).
 */

export type { ComponentUsage }

/** A frame's HTML as of now: its `updatedAt`, and `rendered`, which moves when a component
 *  it uses changed its markup and the frame was rendered again with no write (a template
 *  that gained a nested component changes the counts). */
const stampOf = (frame: Frame) => `${frame.updatedAt}:${frame.rendered ?? 0}`

const scanned = new WeakMap<Canvas, DependencyIndex>()

/** The frame's HTML was read from storage again: what it renders from may have changed while
 *  it was out of memory (a component that gained a nested one), with neither `updatedAt` nor
 *  `rendered` moving, so its kept counts are counted again. */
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
) {
  const kept = indexOf(canvas)
  const present = new Set<string>()
  for (const frame of canvas.frames) {
    present.add(frame.id)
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

/** Usage of every component used anywhere on the canvas, by component id. One pass. */
export function usageByComponent(canvas: Canvas): Map<string, ComponentUsage> {
  const usage = new Map<string, ComponentUsage>()
  scan(canvas, (frame, _index, counts) => {
    for (const [id, instances] of counts) {
      let entry = usage.get(id)
      if (!entry) usage.set(id, (entry = { instances: 0, frames: [] }))
      addFrame(entry, frame, instances)
    }
  })
  return usage
}

/** A single lookup checks the frame stamps in canvas order without
 * materializing every other component's usage report. */
export function usageOf(canvas: Canvas, id: string): ComponentUsage {
  const usage: ComponentUsage = { instances: 0, frames: [] }
  scan(canvas, (frame, index) => {
    const count = index.consumers(id)?.get(frame.id)
    if (count) addFrame(usage, frame, count)
  })
  return usage
}
