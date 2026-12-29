import { isIdleStream } from '../../../shared/streamCommands.ts'
import type { Frame } from '../../../shared/types.ts'
import { memoryStreams } from '../actions/playback.ts'
import { chunkComesAgain, closeStream, commitStreamStep } from '../actions/streams.ts'
import type { AppendFrameHtmlCommand, SettleStreamCommand } from '../canvasWrites.ts'
import { answered } from './frameChange/answers.ts'
import { changeFrames } from './frameChange/change.ts'
import type { JobOutput } from './frameChange/jobs.ts'
import type { StreamStep } from './frameChange/streamFrame.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { store } from '../store.ts'
import { wrote, type DocumentResult } from '../writeAnswers.ts'

/**
 * Streams into frames. Each step takes work on the whole document (what the canvas supplies to it, the last chunk's
 * pass over all of it), so a worker takes it (server/canvas/frames/frameChange/streamFrame.ts).
 */

type Taken = NonNullable<JobOutput<'streamFrame'>['taken']>
type InlineChunk = Extract<Taken, { inline: unknown }>['inline']

/** The next chunk of a stream into a frame. */
export function appendChunk(
  frame: Frame,
  command: AppendFrameHtmlCommand,
  /** throws where the chunk must not be added to the frame as it is by now */
  check: () => void,
): Promise<DocumentResult> {
  const { chunk, actor, start, done } = command
  const step: StreamStep = { kind: 'chunk', actor, chunk, start, done, refuseUnclosed: actor.kind === 'agent' }
  return onWorker<DocumentResult>(frame, step, {
    filed: wrote,
    refused: (inline) => ({ ok: false, refusal: { kind: 'inline', ...inline } }),
    gone: () => undefined,
    check,
  }).catch((error: unknown) => {
    chunkComesAgain(frame.id, error)
    throw error
  })
}

/** Settle an idle stream: its frame's whole-document pass (a component change skipped while it streamed, the
 *  stylesheets, a main written in it) and its close, as one piece of work, so a refusal part of the way leaves the
 *  frame, its components and the room as they were. Only the stream that was found idle: one that has received a chunk
 *  since, or been begun again, is left open (false). */
export function settleStream({ frameId, lastActivity }: SettleStreamCommand): boolean | Promise<boolean> {
  const stream = memoryStreams.stream(frameId)
  if (!isIdleStream(stream, lastActivity)) return false
  const frame = store.getFrame(frameId)
  /* the stream of a frame that is gone only closes */
  const gone = () => closeStream(frameId, lastActivity)
  if (!frame) return gone()
  return onWorker(frame, { kind: 'settle', actor: stream.actor }, { filed: () => true, refused: () => false, gone })
}

interface Answers<Result> {
  filed: (frame: Frame) => Result
  refused: (inline: InlineChunk) => Result
  gone: () => Result
  check?: () => void
}

function onWorker<Result>(
  frame: Frame,
  step: StreamStep,
  { filed, refused, gone, check }: Answers<Result>,
): Promise<Result> {
  const { id: frameId, canvasId } = frame
  return changeFrames<'streamFrame', Result>({
    canvasId,
    frameId,
    job: 'streamFrame',
    lane: 'agent',
    input: ({ defs, supplies }) => {
      const document = frameSnapshots()(frame)
      return { canvasId, frameId, document, defs, supplies, step, stream: memoryStreams.stream(frameId) }
    },
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit({ taken }) {
      if (!taken) throw new Error('A step of a stream was committed before it was complete')
      if (!taken.ok) return refused(taken.inline)
      check?.()
      const written = commitStreamStep(frameId, step, taken)
      return written ? filed(written) : gone()
    },
    gone,
    overtaken: check,
  })
}
