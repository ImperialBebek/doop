import type { ComponentDef } from '../../../../shared/components.ts'
import {
  dedupeIssues,
  prepareChunk,
  type FrameWriteStore,
  type PreparedHtml,
} from '../../../../shared/framePipeline.ts'
import { hostIconLinks } from '../../../../shared/hostedIcons.ts'
import { healPartialHtml } from '../../../../shared/partialHtml.ts'
import {
  chunkInlineData,
  chunkWrite,
  settlingWrite,
  streamClosing,
  type StreamHost,
  type StreamRecord,
} from '../../../../shared/streamCommands.ts'
import type { Actor } from '../../../../shared/types.ts'
import { env } from '../../../env.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { documentOf, writtenOut } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'
import { onCopy, prepareOnCopy, type CanvasCopy } from './canvasCopy.ts'

/** The next chunk of a stream, or the settling of one nobody sends to any more. */
export type StreamStep =
  | { kind: 'chunk'; actor: Actor; chunk: string; start?: boolean; done?: boolean; refuseUnclosed: boolean }
  | { kind: 'settle'; actor: Actor }

export interface StreamInput extends CanvasCopy {
  frameId: string
  /** the frame before the step */
  document: FrameDocument
  step: StreamStep
  /** the frame's stream before the step */
  stream?: StreamRecord<Actor>
}

/** Take one step of a stream into a frame, its close included, by the rules every host runs streams by
 *  (shared/streamCommands.ts). */
export function streamFrame(input: StreamInput) {
  const { canvasId, document } = input
  return workerOperation('stream into frame HTML', canvasId, () => {
    const html = documentOf(canvasId, document)
    const step = onCopy(input, (snapshot, saved) => take(input, html, snapshot, saved))
    if (step.needs) return { needs: step.needs }
    return { taken: step.done, prior: writtenOut(document, html) }
  })
}

function take(input: StreamInput, prior: string, snapshot: FrameWriteStore, saved: ComponentDef[]) {
  const { frameId, step } = input
  if (step.kind === 'chunk') {
    const inline = chunkInlineData(step.chunk, { start: step.start, stream: input.stream, html: prior })
    if (inline) return { ok: false, inline } as const
  }
  const host = new CopiedStream(input, snapshot)
  const { html: written, ...made } =
    step.kind === 'chunk' ? chunked(host, input, step, prior) : settled(host, input, prior)
  const closes = step.kind === 'settle' || step.done
  const closing = closes ? streamClosing(host, frameId, written ?? prior)?.html : undefined
  const html = closing ?? written
  return {
    ok: true,
    ...made,
    /** the frame's document after the step; left out where a settling changed nothing */
    html,
    shown: html === undefined ? undefined : shownAs(input, html),
    stream: host.left(),
    whole: host.whole,
    icons: host.icons,
    saved,
  } as const
}

function chunked(host: CopiedStream, { frameId }: StreamInput, step: StreamStep & { kind: 'chunk' }, prior: string) {
  const { chunk, actor, start, done, refuseUnclosed } = step
  const { html, starting, adopted } = chunkWrite(
    host,
    frameId,
    prior,
    chunk,
    actor,
    { start, done, refuseUnclosed },
    Date.now(),
  )
  return { html, started: starting, adopted }
}

function settled(host: CopiedStream, { frameId, step }: StreamInput, prior: string) {
  const { html } = settlingWrite(host, frameId, prior, step.actor.name)
  return { html, started: false, adopted: [] }
}

/** The document as viewers are sent it where that differs: until the last chunk what came so far, made fit to paint,
 *  with the icons Doop serves, which a stream's top may not have settled far enough to point at yet. */
function shownAs({ step, supplies }: StreamInput, html: string): string | undefined {
  if (step.kind === 'chunk' && step.done) return undefined
  const healed = healPartialHtml(html)
  const shown = step.kind === 'chunk' && supplies.iconOrigin ? hostIconLinks(healed, supplies.iconOrigin) : healed
  return shown === html ? undefined : shown
}

/** The one stream of the job, over its copy of the canvas. */
class CopiedStream implements StreamHost<Actor> {
  readonly leanFrames = env.DOOP_LEAN_FRAME_STORAGE
  /** what the whole-document pass found, but for the document */
  whole?: Omit<PreparedHtml, 'html'>
  icons?: string
  private readonly input: StreamInput
  private readonly snapshot: FrameWriteStore
  private record: StreamRecord<Actor> | undefined

  constructor(input: StreamInput, snapshot: FrameWriteStore) {
    this.input = input
    this.snapshot = snapshot
    this.record = input.stream
  }

  /** The stream after the step. Its base, a whole design, stays where it came from. */
  left() {
    if (!this.record) return undefined
    const { base: _base, ...stream } = this.record
    return stream
  }

  stream() {
    return this.record
  }

  keepStream(_frameId: string, record: StreamRecord<Actor>) {
    this.record = record
  }

  dropStream() {
    this.record = undefined
  }

  components() {
    return this.snapshot.components()
  }

  supplies() {
    return this.input.supplies
  }

  prepareChunk(piece: string, soFar: string, by: string, base: string) {
    return prepareChunk(this.snapshot, piece, soFar, by, base)
  }

  prepareWhole: StreamHost<Actor>['prepareWhole'] = (frameId, html, prior, by, carried, options) => {
    const { prepared, icons } = prepareOnCopy(this.snapshot, this.input.supplies, { frameId, html, prior, by }, options)
    const issues = dedupeIssues([...carried, ...prepared.issues])
    const { html: _html, ...found } = prepared
    this.whole = { ...found, issues }
    this.icons = icons
    return { ...prepared, issues }
  }
}
