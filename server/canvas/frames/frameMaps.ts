import type { ComponentDef } from '../../../shared/components.ts'
import { moveFrameMap, rendersFrom } from '../../../shared/frameLift.ts'
import { compactMap, type FrameMap } from '../../../shared/frameMap.ts'
import { wakingHtml, type WakeTrace } from '../../../shared/frameWake.ts'
import type { Frame } from '../../../shared/types.ts'
import { env } from '../../env.ts'
import { frameMaps, htmlAtHand, readsThrough, renderedAtHand, resident, setRenderedHtml } from './frameHtml.ts'
import { WORKER_THRESHOLD } from './frameThread.ts'
import { runOperation } from '../workBudget.ts'

/*
 * The source each loaded frame has, lined up with its HTML (shared/frameMap.ts): as its page
 * was read, then as it was last stored. A frame written since holds newer HTML than its map
 * describes, and the next save moves the map along by what changed. Without a map the whole
 * frame is converted, on a worker.
 *
 * A frame that is mostly components is held as its source (`compacted`), and its HTML written
 * out when something reads it. Any other holds its HTML, and its map of the source the
 * references alone. The map goes with the HTML when the page leaves memory (`unloadHtml`).
 */

/** The most a map's changes may have parsed on the main thread, about 10 ms of it. */
export const MAX_PARSE_HERE = 4 * WORKER_THRESHOLD

export function frameMapOf(frame: Frame): FrameMap | undefined {
  return frameMaps.get(frame)
}

/** A small frame gets none: all of it is converted in less time than it takes to look after one. */
export function keepFrameMap(frame: Frame, map: FrameMap | undefined) {
  if (map && viewLength(map) >= WORKER_THRESHOLD) frameMaps.set(frame, compacted(frame, map) ?? map)
  else frameMaps.delete(frame)
}

/* what writes out the HTML of the frame each compact map is of */
const readers = new WeakMap<FrameMap, () => string>()

/** The map of a frame whose HTML is written out from it: what it says of the frame needs no
 *  look at the HTML. */
export function standingMap(frame: Frame): FrameMap | undefined {
  const map = frameMaps.get(frame)
  const read = map && readers.get(map)
  return read && readsThrough(frame, read) ? map : undefined
}

/** How long a map's view is, without writing it out. */
function viewLength({ source, spans }: FrameMap): number {
  return spans.reduce((length, span) => length + span.viewEnd - span.viewStart - (span.end - span.start), source.length)
}

/**
 * A frame its map describes to the character holds the source alone from here on, and its HTML
 * is written out when something reads it. It comes from the definitions the map names, as they
 * were: a component that changed since shows in the frame once it is rendered again
 * (actions/propagation.ts), not whenever the HTML happens to be read.
 */
function compacted(frame: Frame, map: FrameMap): FrameMap | undefined {
  const standing = readers.get(map)
  if (standing && readsThrough(frame, standing)) return map
  if (!env.DOOP_LEAN_FRAME_STORAGE || !map.exact || resident(frame)) return undefined
  const { view, source, defs } = map
  if (frame.html !== view || source.length * 2 > view.length) return undefined
  const { id, canvasId } = frame
  const length = view.length
  const read = setRenderedHtml(frame, view, () =>
    runOperation('write out frame ' + id, canvasId, () => {
      const trace: WakeTrace = { spans: [], used: new Set() }
      const html = wakingHtml(source, defs, id, undefined, undefined, { trace })
      if (html.length !== length || trace.madeUp) throw new Error('Rendering changed for frame ' + id)
      return html
    }),
  )
  const compact = compactMap(map, read)
  readers.set(compact, read)
  return compact
}

/** Can `currentFrameMap` answer without writing out a large document? It compares the frame's HTML with the one its
 *  map is of, and neither has to be in memory. */
export function mapAtHand(frame: Frame): boolean {
  const map = frameMaps.get(frame)
  return htmlAtHand(frame, MAX_PARSE_HERE) && renderedAtHand(map && readers.get(map), MAX_PARSE_HERE)
}

/** Is the frame still what its map says, with these definitions? Then nothing of either has to be read to tell. */
export function mapStands(frame: Frame, defs: readonly ComponentDef[]): boolean {
  const map = standingMap(frame)
  return !!map && rendersFrom(map, defs)
}

/** The map of a loaded frame's HTML as it stands, moved along by what was written since the one
 *  it has. Undefined where only converting the whole frame can tell. */
export function currentFrameMap(frame: Frame, defs: readonly ComponentDef[]): FrameMap | undefined {
  const held = frameMaps.get(frame)
  if (!held) return undefined
  if (mapStands(frame, defs)) return held
  try {
    const map = moveFrameMap(held, frame.html, defs, { maxParse: MAX_PARSE_HERE })
    if (map && map !== held) keepFrameMap(frame, map)
    return map
  } catch (error) {
    /* markup nested past the call stack */
    if (error instanceof RangeError) return undefined
    throw error
  }
}
