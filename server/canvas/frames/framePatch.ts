import { agentFrame, type AgentFrame } from '../../../shared/agentFrame.ts'
import { savedDocument, type CompactSave } from '../../../shared/compactSave.ts'
import { withCanvasSupplies } from '../../../shared/frameCommands.ts'
import { prepareFramePatch } from '../../../shared/framePatch.ts'
import type { PreparedHtml, PrepareOptions } from '../../../shared/framePipeline.ts'
import { newInlineData } from '../../../shared/inlineData.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { canvasSupplies } from './canvasFaces.ts'
import { contextFor } from '../components/components.ts'
import { MAX_PARSE_HERE, currentFrameMap, mapAtHand, mapStands } from './frameMaps.ts'
import { inFrameSnapshot } from './propagationRender.ts'
import { store } from '../store.ts'

/**
 * Frame writes prepared from what they change (shared/framePatch.ts) and frames read as agents
 * read them (shared/agentFrame.ts), for a loaded frame whose map is known (server/canvas/frames/frameMaps.ts).
 * All of it takes less time on this thread than handing the document to a worker would. Every
 * function here answers undefined where only the whole document can tell, and its caller then
 * reads that.
 */

export interface PatchedFrame {
  prepared: PreparedHtml
  /** the document, when it shows icons Doop serves its copies of */
  icons?: string
}

/** `incoming` may be any form of the frame a browser or an agent was shown. */
export function patchFrame(
  canvas: Canvas,
  frame: Frame,
  incoming: string,
  by: string,
  options: PrepareOptions = {},
): PatchedFrame | undefined {
  const defs = [...(canvas.components ?? [])]
  const map = currentFrameMap(frame, defs)
  if (!map) return undefined
  const supplies = canvasSupplies(canvas)
  const input = { canvasId: canvas.id, defs, supplies }
  let icons: string | undefined
  const finish = (composed: string) => {
    const finished = withCanvasSupplies(composed, supplies)
    if (finished.includes('/icons/iconify/')) icons = finished
    return finished
  }
  const forms = () => {
    const read = agentFrame(map, contextFor(canvas.id))
    return read ? [read] : []
  }
  try {
    /* a component to take up from a library is the whole pass's to take up */
    const prepared = inFrameSnapshot(input, (snapshot) =>
      prepareFramePatch(snapshot, frame.id, incoming, by, map, finish, { ...options, maxParse: MAX_PARSE_HERE, forms }),
    )
    return prepared && { prepared, icons }
  } catch (error) {
    /* markup nested past the call stack, which the whole pass has an answer for */
    if (error instanceof RangeError) return undefined
    throw error
  }
}

export function readAgentFrame(frame: Frame): AgentFrame | undefined {
  const map = currentFrameMap(frame, store.getCanvas(frame.canvasId)?.components ?? [])
  return map && agentFrame(map, contextFor(frame.canvasId))
}

/** The same, where telling takes neither a large document written out here nor a long parse. */
export function agentFrameAtHand(frame: Frame): AgentFrame | undefined {
  const defs = store.getCanvas(frame.canvasId)?.components ?? []
  const readsView = mapAtHand(frame)
  if (!readsView && !mapStands(frame, defs)) return undefined
  const map = currentFrameMap(frame, defs)
  return map && agentFrame(map, contextFor(frame.canvasId), { maxParse: MAX_PARSE_HERE, readsView })
}

/** The frame as agents read it with one find-and-replace made, when the text is there once and
 *  brings no inline data: anything else is told from the frame's other forms too. */
export function editAgentFrame(frame: Frame, find: string, replace: string): string | undefined {
  const read = readAgentFrame(frame)
  const at = read ? read.html.indexOf(find) : -1
  if (!read || at === -1 || read.html.includes(find, at + 1)) return undefined
  const html = read.html.slice(0, at) + replace + read.html.slice(at + find.length)
  return newInlineData(html, read.html).length ? undefined : html
}

/** The document a browser sent as a compact save of this frame, or undefined for it to send
 *  the document itself. */
export function receivedDocument(frame: Frame, save: CompactSave): string | undefined {
  const map = mapAtHand(frame) && currentFrameMap(frame, store.getCanvas(frame.canvasId)?.components ?? [])
  return map ? savedDocument(map, save) : undefined
}
