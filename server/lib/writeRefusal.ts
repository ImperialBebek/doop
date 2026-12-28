import type { Frame } from '../../shared/types.ts'

/** The refusal an agent's write gets when it is not saved (shared/writeRefusal.ts). */
export { unclosedUseRefusal, WriteRefusedError } from '../../shared/writeRefusal.ts'

/** What a stale version check answers with, over REST as before (409). */
export const FRAME_CHANGED = 'The frame changed while you were editing. Please try again.'

/** A command carried `ifUpdatedAt` and the frame has moved past it: nothing was written. */
export class FrameVersionConflict extends Error {
  readonly frame: Frame

  constructor(frame: Frame) {
    super(FRAME_CHANGED)
    this.frame = frame

    this.name = 'FrameVersionConflict'
  }
}
