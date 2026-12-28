import { untilLeaving } from './leaving'

/* A frame's HTML is saved whole, or one element of it at a time. Whole documents are sent as they are made, without
   waiting for each other (src/lib/saveOrder.ts). An element's save waits for the saves made before it, and a document
   made after it waits for that one, so that neither puts back what the other changed. */

/** The place of a save among those of its frame. */
export interface Turn {
  /** whether the whole document is saved, which an element's save can still come to */
  whole: boolean
  /** resolves when it may be sent; missing if there is nothing to wait for */
  ready?: Promise<unknown>
  /** whether a document made before it has not been answered yet, as when the page is left */
  isUncertain: () => boolean
  /** Ends it, only the first time. It says how the save went, unless the server refused it for what the frame says there
   *  by now. */
  done: (how?: 'saved' | 'failed') => void
}
interface Place {
  turn: Turn
  /** counts the saves of all frames: a document made after a change carries it */
  made: number
  answered: Promise<void>
}
let made = 0

/** by frame id, the saves waiting or on their way, in the order they were made */
const turns = new Map<string, Set<Place>>()

/** by frame id, the last save that failed. The frame here goes on showing its change, which the server has not got. */
const failed = new Map<string, number>()

/** Whether the server lacks a change this page still shows in the frame. An element saved by itself would leave it
 *  lacking for good, and one named by its place could be another there. */
export const lacksChange = (frameId: string) => failed.has(frameId)

export function takeTurn(frameId: string, whole: boolean): Turn {
  const order = turns.get(frameId) ?? new Set()
  turns.set(frameId, order)
  const before = [...order].filter(({ turn }) => !whole || !turn.whole).map(({ answered }) => answered)
  let answer = () => {}
  const turn: Turn = {
    whole,
    ...(before.length ? { ready: untilLeaving(Promise.all(before)) } : {}),
    isUncertain: () => [...order].some((other) => other.turn.whole && other.made < place.made),
    done(how) {
      if (!order.delete(place)) return
      if (!order.size && turns.get(frameId) === order) turns.delete(frameId)
      const lacking = failed.get(frameId) ?? 0
      if (how === 'failed') failed.set(frameId, Math.max(lacking, place.made))
      else if (how === 'saved' && turn.whole && lacking < place.made) failed.delete(frameId)
      answer()
    },
  }
  const place: Place = { turn, made: ++made, answered: new Promise((resolve) => (answer = resolve)) }
  order.add(place)
  return turn
}
