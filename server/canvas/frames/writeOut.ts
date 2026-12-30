import { setImmediate as nextTurn } from 'node:timers/promises'
import type { Frame, WireFrame } from '../../../shared/types.ts'
import { chunksBySize } from '../../lib/chunks.ts'
import { htmlKey, rendersOnRead, withHtml } from './frameHtml.ts'
import { documentSize, frameSnapshots, readBatchChars, type FrameDocument } from './frameSnapshot.ts'
import { frameThread } from './frameThread.ts'
import type writeOut from './writeOutWorker.ts'

/**
 * The HTML of many frames at once: for a page or a canvas sent whole, or copied.
 *
 * A frame of components is held as its references, and reading its `html` writes it out on this
 * thread (server/canvas/frames/frameHtml.ts). The cache behind that holds a bounded number of them, so a pass
 * over a large canvas writes out every frame, and a second pass does it all again. On 2026-12-24
 * that held the event loop for 40 seconds each time a canvas of large frames was opened. Here a
 * worker writes them out ahead of the pass, which then finds each one ready.
 */

const write = frameThread<Parameters<typeof writeOut>[0], ReturnType<typeof writeOut>>(
  new URL('./writeOutWorker.ts', import.meta.url),
)

interface Written {
  version: symbol
  /** absent until its turn on the worker has come */
  html?: string
  error?: Error
}

/** What everyone reading a canvas just now shares: after a restart all its viewers open it at once. */
interface Reading {
  written: Map<string, Written>
  readers: number
  /** who waits for more of it to be written */
  waiting: (() => void)[]
}

const readings = new Map<string, Reading>()

/** Frames written out ahead of a pass over them. */
export interface WrittenFrames {
  /** The frame as it is now, with its HTML on it however often that is read: as written out ahead,
   *  or written out here where the frame has changed since. */
  whole: <F extends WireFrame>(frame: F) => F
  /** Does `whole` have the frame's HTML without writing it out here? */
  ready: (frame: Frame) => boolean
  /** by frame id, for a later call to go on from */
  entries: ReadonlyMap<string, Written>
}

/**
 * Write out the frames `select` names. It is asked again after every wait, and what changed
 * meanwhile is written out again, so all of them are current when this resolves. A frame that
 * holds its HTML costs nothing to read and is left alone, and so is one still current in `before`,
 * the answer of an earlier call. It gives up once `stopped`, and answers what it has.
 */
export async function writtenFrames(
  canvasId: string,
  select: () => readonly Frame[],
  stopped: () => boolean = () => false,
  before?: WrittenFrames,
): Promise<WrittenFrames> {
  const entries = new Map(before?.entries)
  const behind = () =>
    select().filter((frame) => rendersOnRead(frame) && entries.get(frame.id)?.version !== htmlKey(frame))
  if (behind().length) await catchUp(canvasId, entries, behind, stopped)
  const written = (frame: Frame) => {
    const entry = entries.get(frame.id)
    return entry?.version === htmlKey(frame) ? entry.html : undefined
  }
  return {
    entries,
    ready: (frame) => !rendersOnRead(frame) || written(frame) !== undefined,
    whole: <F extends WireFrame>(frame: F): F => {
      if (!rendersOnRead(frame)) return frame
      const current = written(frame as unknown as Frame)
      return withHtml(frame as unknown as Frame, current ?? frame.html!) as unknown as F
    },
  }
}

/** Fill `entries` until no frame is `behind`. */
async function catchUp(
  canvasId: string,
  entries: Map<string, Written>,
  behind: () => readonly Frame[],
  stopped: () => boolean,
) {
  const reading: Reading = readings.get(canvasId) ?? { written: new Map(), readers: 0, waiting: [] }
  readings.set(canvasId, reading)
  reading.readers++
  try {
    for (let frames = behind(); frames.length && !stopped(); frames = behind()) {
      start(canvasId, reading, frames)
      let ready = true
      for (const { id } of frames) {
        const entry = reading.written.get(id)!
        if (entry.error) throw entry.error
        if (entry.html === undefined) ready = false
        else entries.set(id, entry)
      }
      if (!ready) await new Promise<void>((resolve) => reading.waiting.push(resolve))
    }
  } finally {
    if (!--reading.readers) readings.delete(canvasId)
  }
}

interface Job {
  frame: Frame
  entry: Written
  document: FrameDocument
}

/** Put the frames nobody has asked for yet, or that changed since, in line for the worker. */
function start(canvasId: string, reading: Reading, frames: readonly Frame[]) {
  const capture = frameSnapshots()
  const jobs: Job[] = []
  for (const frame of frames) {
    const version = htmlKey(frame)
    if (reading.written.get(frame.id)?.version === version) continue
    const entry: Written = { version }
    reading.written.set(frame.id, entry)
    jobs.push({ frame, entry, document: capture(frame) })
  }
  if (jobs.length) void work(canvasId, reading, jobs)
}

async function work(canvasId: string, reading: Reading, jobs: Job[]) {
  for (const batch of chunksBySize(jobs, (job) => documentSize(job.document), readBatchChars)) {
    for (let at = 0; at < batch.length;) {
      /* everyone who wanted these has left */
      if (!reading.readers) return
      const rest = batch.slice(at)
      try {
        const written = await write({ canvasId, documents: rest.map((job) => job.document) })
        written.forEach((html, index) => (rest[index]!.entry.html = html))
        at += written.length
      } catch (error) {
        console.error('[frames] could not write out frames on the worker', canvasId, error)
        await writeHere(rest[0]!)
        at++
      }
      for (const wake of reading.waiting.splice(0)) wake()
    }
  }
}

/** Without the worker a frame takes a turn of this thread, so a canvas still opens. */
async function writeHere({ frame, entry }: Job) {
  await nextTurn()
  /* one that changed meanwhile is asked for again, as it is now, and one out of memory is not */
  if (!rendersOnRead(frame) || htmlKey(frame) !== entry.version) return
  try {
    entry.html = frame.html
  } catch (error) {
    entry.error = error instanceof Error ? error : new Error('Could not write frame HTML', { cause: error })
  }
}
