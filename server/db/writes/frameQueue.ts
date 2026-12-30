import type { Frame } from '../../../shared/types.ts'
import { isFrameBeingWritten, queueFrameWrite } from './frameWrites.ts'
import { noteFailedWrite } from './lifecycle.ts'

/** One frame's saves, as the queue shows them to the writer of its row. */
export interface FrameSaves {
  /** the latest save not yet stored: another one after each save, none once stored or cancelled */
  generation: () => symbol | undefined
  /** the row holds the frame as of this generation */
  stored: (generation: symbol | undefined) => void
}

/** Writes a frame's row. `mustLand`: the caller needs a row of the frame as it is or newer on disk
 *  when this resolves, so a save made meanwhile is written too rather than left to its own turn. */
export type FrameWriter = (frame: Frame, mustLand: boolean, saves: FrameSaves) => Promise<void>

/** The writer owns SQL and compaction. The queue owns debounce, generation
 * checks and retries. A write finishing late can only clear its own generation. */
export function createFrameQueue(writeFrameRow: FrameWriter) {
  /* Streaming appends update a frame's html on every chunk — debounce per frame
   so the DB sees one row write per burst, not one per keystroke of the reveal. */
  const frameTimers = new Map<string, NodeJS.Timeout>()
  const FRAME_DEBOUNCE_MS = 400

  /* Frames whose latest state is not yet in the database, by write
   generation: marked on every save, cleared only once a write that started
   at the latest generation succeeds. A frame stays dirty through its
   debounce, its write in flight and a failed write, and a dirty frame keeps
   its canvas loaded (store.evictIdle) — dropping it would lose the only
   copy, or reload the stored row over a newer one still being written. */
  const dirtyFrames = new Map<string, symbol>()

  function markDirty(frameId: string) {
    dirtyFrames.set(frameId, Symbol())
  }

  /** Write the frame now and resolve once it is on disk, for a caller that
   *  must write something naming the frame's content afterwards. */
  async function saveFrameNow(f: Frame): Promise<void> {
    markDirty(f.id)
    const existing = frameTimers.get(f.id)
    if (existing) clearTimeout(existing)
    frameTimers.delete(f.id)
    // This caller needs its row on disk even if a later save starts before it returns.
    await writeFrame(f, true)
  }

  function queueFrameRow(f: Frame, immediate = false) {
    markDirty(f.id)
    const existing = frameTimers.get(f.id)
    if (existing) clearTimeout(existing)
    if (immediate) {
      frameTimers.delete(f.id)
      void writeFrame(f)
      return
    }
    frameTimers.set(
      f.id,
      setTimeout(() => {
        frameTimers.delete(f.id)
        void writeFrame(f) // f is mutated in place by the store, so the ref holds the latest state
      }, FRAME_DEBOUNCE_MS),
    )
  }

  function writeFrame(f: Frame, mustLand = false): Promise<void> {
    return queueFrameWrite(f.id, f.canvasId, async () => {
      try {
        await writeFrameRow(f, mustLand, savesOf(f.id))
      } catch (error) {
        /* not given up: the frame stays dirty, and the idle sweep writes it again (retryFrameWrite) */
        noteFailedWrite('frames', false)
        throw error
      }
    })
  }

  /** A frame whose latest state is not yet stored: waiting on its debounce,
   *  its write in flight, or its write failed. Its canvas must stay loaded. */
  function frameWritePending(frameId: string): boolean {
    return dirtyFrames.has(frameId)
  }

  /** Write again a dirty frame with nothing scheduled or in flight: one whose
   *  write failed. The idle sweep calls this for the frames that keep their
   *  canvas from being dropped. */
  function retryFrameWrite(f: Frame) {
    if (dirtyFrames.has(f.id) && !frameTimers.has(f.id) && !isFrameBeingWritten(f.id)) queueFrameRow(f)
  }

  function cancel(frameId: string) {
    dirtyFrames.delete(frameId)
    clearTimeout(frameTimers.get(frameId))
    frameTimers.delete(frameId)
  }

  const savesOf = (frameId: string): FrameSaves => ({
    generation: () => dirtyFrames.get(frameId),
    stored: (generation) => {
      if (dirtyFrames.get(frameId) === generation) dirtyFrames.delete(frameId)
    },
  })

  function drain(getFrame: (id: string) => Frame | undefined, includeFailed: boolean) {
    const ids = includeFailed ? [...dirtyFrames.keys()] : [...frameTimers.keys()]
    for (const timer of frameTimers.values()) clearTimeout(timer)
    frameTimers.clear()
    return Promise.allSettled(
      ids.map((id) => {
        const frame = getFrame(id)
        return frame ? writeFrame(frame) : Promise.resolve()
      }),
    )
  }

  return {
    saveFrameNow,
    queueFrameRow,
    writeFrame,
    frameWritePending,
    retryFrameWrite,
    // A row may be clean while its asset refs or a version are still being written.
    frameWriteBusy: (id: string) => dirtyFrames.has(id) || isFrameBeingWritten(id),
    cancel,
    drain,
    dirtyCount: () => dirtyFrames.size,
    scheduled: () => frameTimers.size > 0,
  }
}
