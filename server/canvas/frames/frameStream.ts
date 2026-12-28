import { isIdleStream } from '../../../shared/streamCommands.ts'
import type { Frame } from '../../../shared/types.ts'
import { memoryStreams } from '../actions/playback.ts'
import { chunkComesAgain, commitStreamStep } from '../actions/streams.ts'
import type { AppendFrameHtmlCommand, AppendFrameHtmlResult, SettleStreamCommand } from '../canvasWrites.ts'
import { answered } from './frameChange/answers.ts'
import { changeFrames } from './frameChange/change.ts'
import type { JobOutput } from './frameChange/jobs.ts'
import { isLarge } from './frameChange/size.ts'
import type { StreamStep } from './frameChange/streamFrame.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { store } from '../store.ts'

/**
 * Streams into large frames. Each step takes work on the whole document (what the canvas supplies to it, the last
 * chunk's pass over all of it), so a worker takes it (server/canvas/frames/frameChange/streamFrame.ts). A step of a small frame is
 * taken here, by the actions themselves (`here`).
 */

type Taken = NonNullable<JobOutput<'streamFrame'>['taken']>
export type InlineChunk = Extract<Taken, { inline: unknown }>['inline']

export function appendWithWorker(
  frame: Frame,
  command: AppendFrameHtmlCommand,
  {
    here,
    refused,
    check,
  }: {
    here: () => AppendFrameHtmlResult
    refused: (inline: InlineChunk) => AppendFrameHtmlResult
    /** throws where the chunk must not be added to the frame as it is by now */
    check: () => void
  },
): AppendFrameHtmlResult | Promise<AppendFrameHtmlResult> {
  const { chunk, actor, start, done } = command
  const canvas = store.getCanvas(frame.canvasId)
  if (!canvas || !isLarge(canvas, frame, [chunk])) return here()
  const step: StreamStep = { kind: 'chunk', actor, chunk, start, done, refuseUnclosed: actor.kind === 'agent' }
  return onWorker<AppendFrameHtmlResult>(frame, step, {
    filed: (written) => ({ ok: true, frame: written }),
    refused,
    gone: () => ({ ok: false, missing: true }),
    check,
  }).catch((error: unknown) => {
    chunkComesAgain(frame.id, error)
    throw error
  })
}

/** Whether the stream was still the one found idle, and is settled now. */
export function settleWithWorker(command: SettleStreamCommand, here: () => boolean): boolean | Promise<boolean> {
  const frame = store.getFrame(command.frameId)
  const canvas = frame && store.getCanvas(frame.canvasId)
  const stream = memoryStreams.stream(command.frameId)
  if (!canvas || !isIdleStream(stream, command.lastActivity) || !isLarge(canvas, frame, [])) return here()
  return onWorker(frame, { kind: 'settle', actor: stream.actor }, { filed: () => true, refused: here, gone: here })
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
