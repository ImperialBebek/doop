import type { Frame } from '../../../shared/types.ts'
import type { CanvasWrite } from '../canvasWrites.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { store } from '../store.ts'

/** The name of somebody typing in a frame, if anybody is. The rooms know (server/realtime/rooms.ts). */
export let typistIn: (frame: Frame) => string | undefined = () => undefined

export function findTypistsThrough(ask: typeof typistIn) {
  typistIn = ask
}

/** Someone has a text field of the frame open. */
class FrameInUseError extends RetryLaterError {
  constructor(typist: string) {
    super(
      `${typist} is typing in this frame, so nothing was written. Go on with something else and send this again once they have finished.`,
    )
    this.name = 'FrameInUseError'
  }
}

export function refuseWhileTyping(frame: Frame) {
  const typist = typistIn(frame)
  if (typist !== undefined) throw new FrameInUseError(typist)
}

/** Refuses a write that puts an agent's design in place of the frame's, while somebody types in that. */
export function refuseOverTyping(command: CanvasWrite) {
  if (command.type !== 'write-frame' && command.type !== 'append-frame-html') return
  const replaces = command.type === 'write-frame' ? command.replace : command.start && command.actor.kind === 'agent'
  const frame = replaces ? store.getFrame(command.frameId) : undefined
  if (frame) refuseWhileTyping(frame)
}
