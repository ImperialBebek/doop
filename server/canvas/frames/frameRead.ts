import type { AgentInstance } from '../../../shared/agentFrame.ts'
import type { Frame } from '../../../shared/types.ts'
import { compactFrameHtml, instancesIn } from '../components/componentActions.ts'
import { contextFor } from '../components/components.ts'
import type { InspectInput, ReadOptions } from './frameChange/readFrame.ts'
import { jobOutput } from './frameChange/run.ts'
import { isLargeFrame } from './frameChange/size.ts'
import { composedHtml, resourcesOf } from './frameCompose.ts'
import { htmlAtHand, htmlKey, keepWrittenHtml, rendersOnRead } from './frameHtml.ts'
import { MAX_PARSE_HERE } from './frameMaps.ts'
import { agentFrameAtHand } from './framePatch.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { inspectInstancesIn, readInspection, type Inspected } from '../components/instanceInspection.ts'
import { store } from '../store.ts'

/**
 * A frame as agents read it. What takes all of a large frame to tell is worked out on a worker
 * (server/canvas/frames/frameChange/readFrame.ts). A small frame is read on this thread, and so is a large one whose answer is at hand.
 *
 * An answer is of the frame as it is at the call, whatever is written to it while a worker has it. What a caller says of
 * the frame beside it, its version above all, it takes at the call too, not after it.
 */

export interface FrameRead {
  html: string
  /** where they were asked for */
  instances?: readonly AgentInstance[]
}

export async function readFrame(frame: Frame, options: ReadOptions = {}): Promise<FrameRead> {
  const read = isLargeFrame(frame) ? readAtHand(frame, options) : readHere(frame, options)
  return read ?? readAway(frame, options)
}

function readHere(frame: Frame, { rendered, instances }: ReadOptions): FrameRead {
  return {
    html: rendered ? composedHtml(frame.canvasId, frame.html) : compactFrameHtml(frame),
    instances: instances ? instancesIn(frame) : undefined,
  }
}

/** Nothing where it takes a large document written out, or a long parse, to tell. */
function readAtHand(frame: Frame, { rendered, instances }: ReadOptions): FrameRead | undefined {
  const read = !rendered || instances ? agentFrameAtHand(frame) : undefined
  if (!rendered) return read
  if ((instances && !read) || !htmlAtHand(frame, MAX_PARSE_HERE)) return undefined
  return { html: composedHtml(frame.canvasId, frame.html), instances: read?.instances }
}

async function readAway(frame: Frame, options: ReadOptions): Promise<FrameRead> {
  const { canvasId } = frame
  const { tokens, themes, components } = resourcesOf(store.getCanvas(canvasId) ?? {})
  /* token edits change live objects, and the worker may be busy with something else until later */
  const resources = { ...structuredClone({ tokens, themes }), components: [...components] }
  const version = htmlKey(frame)
  const document = frameSnapshots()(frame)
  const { prior, ...read } = await jobOutput(
    canvasId,
    'readFrame',
    { canvasId, document, resources, ...options },
    'agent',
  )
  if (prior !== undefined && rendersOnRead(frame) && htmlKey(frame) === version) keepWrittenHtml(frame, prior)
  return read
}

/** The frame's instances as an agent inspects them before it edits one (server/canvas/components/instanceInspection.ts). */
export async function inspectFrameInstances(frame: Frame, raw: unknown): Promise<Inspected> {
  const { asked, error } = readInspection(raw)
  if (!asked) return { error }
  const { id, canvasId, updatedAt } = frame
  const canvas = store.getCanvas(canvasId)
  const input: Omit<InspectInput, 'document'> = {
    frame: { id, canvasId, updatedAt },
    components: [...(canvas?.components ?? [])],
    writer: canvas?.frameStore ?? 'server',
    asked,
  }
  if (!isLargeFrame(frame)) return inspectInstancesIn({ ...input, html: frame.html, ctx: contextFor(canvasId) }, asked)
  return jobOutput(canvasId, 'inspectInstances', { ...input, document: frameSnapshots()(frame) }, 'agent')
}
