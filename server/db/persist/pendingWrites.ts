import type { Canvas, Frame } from '../../../shared/types.ts'
import { committing } from '../writes/commitQueue.ts'
import { componentCount, componentWritePending, pendingComponentWrites } from '../writes/componentQueue.ts'
import { framesBeingWritten, hasFrameWrites, pendingFrameWrites } from '../writes/frameWrites.ts'
import { stopRetryDelays, waitForWrites, writeCounts } from '../writes/lifecycle.ts'
import { frameDeletes, frameQueue, frameWritePending } from './frames.ts'

/** What is still on its way to the database, and waiting for it to land. */

/** What this module has waiting for the database, counted: frames not yet stored (on their
 *  debounce, in flight or failed), frames and components with writes queued, the background writes in
 *  flight (`swallow`), and the ones callers await (`awaited`: every operation's commit, canvas and
 *  page copies). */
export function pendingWrites() {
  return {
    frames: frameQueue.dirtyCount(),
    framesBeingWritten: framesBeingWritten(),
    components: componentCount(),
    ...writeCounts(),
  }
}

/** Shutdown: every write this module has waiting, landed, and what was waiting when it began.
 *  A component write waiting out a retry gets its last try at once, every dirty frame is written
 *  (a failed one included, not only the debounced ones), then `settleWrites` waits for the rest,
 *  the operations still being stored among them, again while one leaves another behind. */
export async function flush(getFrame: (id: string) => Frame | undefined): Promise<ReturnType<typeof pendingWrites>> {
  const waiting = pendingWrites()
  /* a frame's row waits for its canvas's component writes (it may hold references to them),
     and must not sit out a retry's wait behind one */
  stopRetryDelays()
  await frameQueue.drain(getFrame, true)
  await settleWrites(getFrame)
  return waiting
}

/** The writes this module has waiting, landed: the last part of `flush`, and for tests
 *  (`POST /test/settle-writes`, behind DOOP_TEST_HOOKS) a way to read stored state or restart the
 *  server without sleeping past FRAME_DEBOUNCE_MS. A debounced frame row is written now instead of
 *  when its timer fires; then queued version and component writes, every background write
 *  (`swallow`) and the writes callers await (`awaited`) are awaited, again while one leaves another
 *  behind. On its own it leaves the server as it runs: a failed component write keeps its retry
 *  wait (up to 35 s), a frame whose write failed is not tried again, and actor content is not
 *  drained. */
export async function settleWrites(getFrame: (id: string) => Frame | undefined): Promise<void> {
  const idle = () => {
    const { background, awaited } = writeCounts()
    return !frameQueue.scheduled() && !framesBeingWritten() && !componentCount() && !background && !awaited
  }
  for (let round = 0; round < 20; round++) {
    await frameQueue.drain(getFrame, false)
    await pendingFrameWrites(() => true)
    await pendingComponentWrites()
    await waitForWrites()
    if (idle()) return
  }
  throw new Error('database writes kept coming after 20 rounds')
}

/** Is a write of this canvas on its way (an operation being stored, a frame, a version, a
 *  component), or a frame's or component's given up? Then memory holds what the tables do not, and
 *  the canvas stays in memory (`store.evictIdle`). */
export function canvasWritesPending(canvas: Canvas): boolean {
  if (committing(canvas.id) || hasFrameWrites(canvas.id)) return true
  for (const of of frameDeletes.values()) if (of === canvas.id) return true
  return componentWritePending(canvas.id) || canvas.frames.some((frame) => frameWritePending(frame.id))
}
