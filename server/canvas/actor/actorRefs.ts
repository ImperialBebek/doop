import type { Frame } from '../../../shared/types.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import * as persist from '../../db/persist.ts'
import { noteUndescribed } from '../frames/storedText.ts'

/**
 * canvas-actors: an actor canvas's frame whose HTML changed while it was out of memory is filed
 * with its fields alone (the feeder had no document of it: `unread`, server/canvas/actions/annotate.ts), so its
 * row is written without its `asset_refs` and `component_refs`. They are worked out from its HTML read back
 * (`readHtmlForRefsThrough`, wired to the store's render read), retried with backoff, or from
 * its HTML when its page is next read (`refsHtmlLoaded`), whichever comes first; a read that
 * keeps failing is logged. Never left stale without a word: asset cleanup reads them. Kept by
 * generation, so a read that a later change overtook does not write older refs over newer ones.
 */

const unknown = new Map<string, number>()
let sequence = 0
let htmlForRefs: ((frame: Frame) => Promise<string | undefined>) | undefined
const ATTEMPTS = 6

/** How a frame's HTML is read for its refs while its page is out of memory (server/wiring.ts). */
export function readHtmlForRefsThrough(read: (frame: Frame) => Promise<string | undefined>) {
  htmlForRefs = read
}

/** An actor frame's HTML changed while out of memory: its refs are worked out again. */
export function noteRefsUnknown(frame: Frame) {
  const generation = ++sequence
  unknown.set(frame.id, generation)
  noteUndescribed(frame)
  void resolveRefs(frame, generation, 0)
}

/** A frame's HTML came into memory: refs still unknown are worked out from it. */
export function refsHtmlLoaded(frame: Frame) {
  if (!unknown.delete(frame.id)) return
  void write(frame, frame.html).catch((error: unknown) =>
    console.error('[db] asset refs of a frame could not be written', frame.id, error),
  )
}

/** Is this frame's `asset_refs` still to be worked out (tests)? */
export function refsPending(frameId: string): boolean {
  return unknown.has(frameId)
}

// A cold join can discover many missed changes at once. Limit standalone
// asset reads and let an intervening page load satisfy queued repairs.
const waiting: (() => void)[] = []
let active = 0
async function resolveRefs(frame: Frame, generation: number, attempt: number): Promise<void> {
  if (active >= 2) await new Promise<void>((resolve) => waiting.push(resolve))
  else active++
  try {
    await repair(frame, generation, attempt)
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active--
  }
}

async function readWithDeadline(frame: Frame) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      htmlForRefs?.(frame),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('actor asset read timed out')), 15_000)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function repair(frame: Frame, generation: number, attempt: number) {
  if (unknown.get(frame.id) !== generation) return
  try {
    const html = htmlLoaded(frame) ? frame.html : await readWithDeadline(frame)
    if (html === undefined) throw new Error('no way to read the frame’s HTML')
    if (unknown.get(frame.id) !== generation) return
    await write(frame, html)
    if (unknown.get(frame.id) === generation) unknown.delete(frame.id)
  } catch (error) {
    /* worked out meanwhile (its page was read), or a newer change has its own read */
    if (unknown.get(frame.id) !== generation) return
    if (attempt + 1 >= ATTEMPTS) {
      console.error(
        '[db] asset refs of a frame could not be worked out; done when its page is next read',
        frame.id,
        error,
      )
      return
    }
    const timer = setTimeout(() => void resolveRefs(frame, generation, attempt + 1), 500 * 2 ** attempt)
    timer.unref?.()
  }
}

/* through the database module, whose writer a test may leave out */
function write(frame: Frame, html: string): Promise<void> {
  const writeRefs = (persist as Partial<typeof persist>).writeAssetRefs
  return writeRefs ? writeRefs(frame, html) : Promise.resolve()
}
