import { errorMessage } from './api'
import { reportEditFailure } from './editFailures'
import { useStore } from './store'

/* An edit that did not go through: the canvas's toast says so, and analytics hears of it (./editFailures.ts). */

interface Failed {
  /** the frame it was made in */
  frameId?: string
  /** what the toast says, when that is neither `what` nor the server's words */
  says?: string
  /** whether the person is told. False for one who has left the canvas: a toast there would be about another one */
  shown?: boolean
}

/** `error` is what a request was refused with. By the time it is, another canvas can be open, so the edit's own has to
 *  be named with it; without one, the open canvas is taken. */
export type EditFailed = Failed &
  ({ error?: undefined; canvasId?: string } | { error?: unknown; canvasId: string | undefined })

/** Tell the person that an edit did not go through, and report it. `what` is what could not be done, in words; where
 *  the server said why, the toast says that instead. */
export function tellEditFailed(what: string, failed: EditFailed = {}): void {
  const { error, shown = true, says = error === undefined ? what : errorMessage(error, what) } = failed
  if (shown) useStore.getState().pushNotice(says)
  noteEditFailed(what, { ...failed, shown })
}

/** Report an edit that did not go through, with no notice from here: nothing says so yet, or (`shown`) something else
 *  has told the person. */
export function noteEditFailed(what: string, failed: EditFailed = {}): void {
  const { canvas } = useStore.getState()
  const { error, frameId, canvasId = canvas?.id, shown = false } = failed
  reportEditFailure({
    what,
    error,
    shown,
    ...(canvasId && { canvas_id: canvasId }),
    ...(frameId && { frame_id: frameId }),
    ...(frameId && canvas?.id === canvasId && { frame_here: !!canvas?.frames.some(({ id }) => id === frameId) }),
  })
}
