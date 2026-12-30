/* A canvas waiting for its room (src/lib/ws.ts), reported to analytics when the wait gets long. The page only says
   "Reconnecting…", and a socket that never reaches the server leaves nothing in its logs, so without this nobody
   hears of it.

   One wait lasts from opening the canvas, or losing its room, over every try until the room's `init`. It is reported
   once when it gets long, and once more if the room answers after that; a wait with no second report was refused or
   ended with the person leaving.

   This module only follows and shapes the wait; `src/lib/posthog.ts` is the sink (`onConnectionReport`). */

export type ConnectionEvent = 'canvas_connection_stuck' | 'canvas_connection_recovered'

interface About {
  canvas_id: string
  /** signed out, on a shared link */
  guest: boolean
  /** the room had answered on this visit and was lost */
  reconnect: boolean
}

export interface ConnectionReport extends About {
  waited_ms: number
  /** sockets made in this wait, and how many of them opened: none means that nothing got through to the server */
  tries: number
  tries_opened: number
  /** where the wait stands: the socket is not open yet, it is open and the room has not answered, or the last one
   *  closed and the next is not made yet */
  stage: 'connecting' | 'joining' | 'between_tries'
  /** how the last socket closed (1006: without a word from the server), in a reconnect the lost one at first */
  last_close_code?: number
  /** how long the last try that failed took: next to nothing when it is refused, many seconds when it is held up */
  last_try_ms?: number
  /** a tab in the background runs its timers late */
  visible: boolean
}

/* Rooms nearly always answer well within this. */
const STUCK_MS = 10_000

type Sink = (event: ConnectionEvent, report: ConnectionReport) => void

let sink: Sink | null = null

/** Where reports go. Called once by the analytics module; null takes it away again. */
export function onConnectionReport(next: Sink | null): void {
  sink = next
}

export function waitForRoom(about: About) {
  const since = performance.now()
  let triedAt = since
  let stuck = false
  const progress: Omit<ConnectionReport, keyof About | 'waited_ms' | 'visible'> = {
    tries: 0,
    tries_opened: 0,
    stage: 'between_tries',
  }

  function report(event: ConnectionEvent) {
    try {
      sink?.(event, {
        ...about,
        ...progress,
        waited_ms: Math.round(performance.now() - since),
        visible: document.visibilityState === 'visible',
      })
    } catch {
      /* reporting must never change what becomes of the connection */
    }
  }

  function look() {
    /* the browser knows why: looked at again later */
    if (navigator.onLine === false) {
      timer = window.setTimeout(look, STUCK_MS)
      return
    }
    stuck = true
    report('canvas_connection_stuck')
  }
  let timer = window.setTimeout(look, STUCK_MS)

  return {
    trying() {
      triedAt = performance.now()
      progress.tries++
      progress.stage = 'connecting'
    },
    opened() {
      progress.tries_opened++
      progress.stage = 'joining'
    },
    closed(code: number) {
      progress.stage = 'between_tries'
      progress.last_close_code = code
      if (progress.tries) progress.last_try_ms = Math.round(performance.now() - triedAt)
    },
    /** The wait is over: the room answered, or (`answered` false) nothing waits for it any more. */
    over(answered: boolean) {
      window.clearTimeout(timer)
      if (answered && stuck) report('canvas_connection_recovered')
    },
  }
}
