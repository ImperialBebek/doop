import { setImmediate as nextTurn } from 'node:timers/promises'
import type { Canvas, Frame } from '../../../../shared/types.ts'

/** What a write changes, and what else it is worked out from: the HTML of frames, the components of canvases. */
export interface Turn {
  changes: readonly (Frame | Canvas)[]
  reads?: readonly (Frame | Canvas)[]
}

/* the writes that have not ended, the waiting ones too, each settled whichever way it ends */
const inFlight = new Map<Turn, Promise<void>>()

/**
 * Run a write after the ones that came before it and change what it changes or reads, or read what it changes. A save
 * worked out on a worker takes a while, and a small edit that arrives meanwhile would otherwise land first and then be
 * overwritten by the older document. With nothing ahead the write runs at once, as part of this call. One that fails
 * lets the next go on. A write only ever waits for earlier ones, so no two wait for each other.
 *
 * The next one starts a turn of the event loop later. The frame is a live object, and whoever awaited this write reads
 * from it what they answer, its version among it: that must not be the next write's.
 */
export function inOrder<Result>(turn: Turn, write: () => Result | Promise<Result>): Result | Promise<Result> {
  const ahead = writesAhead(turn)
  const result = ahead ? ahead.then(write) : write()
  if (!(result instanceof Promise)) return result
  const settled = result
    .then(ended, ended)
    .then(() => nextTurn())
    .then(() => void inFlight.delete(turn))
  inFlight.set(turn, settled)
  return result
}

/** whichever way it ended is its caller's to handle */
const ended = () => {}

/** Resolves once the writes this one has to wait for have ended; undefined when there is none now. */
export function writesAhead(turn: Turn): Promise<unknown> | undefined {
  const ahead = [...inFlight].flatMap(([other, settled]) =>
    touches(turn.changes, other) || touches(other.changes, turn) ? [settled] : [],
  )
  return ahead.length ? Promise.all(ahead) : undefined
}

const touches = (changed: Turn['changes'], { changes, reads = [] }: Turn) =>
  changed.some((each) => changes.includes(each) || reads.includes(each))
