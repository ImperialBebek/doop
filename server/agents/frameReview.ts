import type { Frame } from '../../shared/types.ts'
import { componentWriteNotes } from './componentTools.ts'
import { reviewFrame, type ReviewInput } from '../canvas/frames/frameChange/reviewFrame.ts'
import { runJob } from '../canvas/frames/frameChange/run.ts'
import { loadedHtmlLength } from '../canvas/frames/frameHtml.ts'
import { frameSnapshots } from '../canvas/frames/frameSnapshot.ts'
import { WORKER_THRESHOLD } from '../canvas/frames/frameThread.ts'
import { store } from '../canvas/store.ts'
import { componentSystemNotes } from '../canvas/components/reuseNotes.ts'
import { chargeWorkerWork, optional } from '../canvas/workBudget.ts'

export interface FrameReview {
  /** what could not be done with its components, then what it should have reused */
  notes: string[]
  /** an agent reads the frame back exactly as it was sent (never so when `sent` was left out) */
  asSent: boolean
}

/**
 * What the writer of a whole document should hear of it, once it is saved. It takes a parse of the whole document,
 * which a worker does for a large one. Nothing here can fail the save it follows: what cannot be told is left out.
 */
export async function reviewWrittenFrame(frame: Frame, sent?: string): Promise<FrameReview> {
  const issues = componentWriteNotes(frame)
  try {
    const review = await reviewOf(frame, sent)
    if (review) return { ...review, notes: [...issues, ...review.notes] }
  } catch (error) {
    console.error('[frames] a written frame could not be reviewed', frame.id, error)
  }
  return { notes: issues, asSent: false }
}

/** Nothing when the canvas is gone, or the review went over the work budget. */
async function reviewOf(frame: Frame, sent: string | undefined): Promise<FrameReview | undefined> {
  const canvas = store.getCanvas(frame.canvasId)
  if (!canvas) return undefined
  const { id, name, demo, pageId } = frame
  const { components = [], tokens, tokenThemes, pages } = canvas
  const input: ReviewInput = {
    canvas: { id: canvas.id, components: [...components], tokens, tokenThemes, pages },
    frame: { id, name, demo, pageId },
    document: frameSnapshots()(frame),
    sent,
  }
  const large = Math.max(loadedHtmlLength(frame), sent?.length ?? 0) >= WORKER_THRESHOLD
  const reply = large ? await runJob('reviewFrame', input, 'agent') : reviewFrame(input)
  optional(() => chargeWorkerWork(reply))
  if (!reply.ok && !reply.reason) throw new Error(reply.message)
  return reply.ok ? reply.output : undefined
}

/** Frames whose stream has already heard the component-system note: said once, not per chunk. */
const toldThisStream = new Set<string>()
const SYSTEM_NOTE = 'COMPONENT SYSTEM:'

/** The notes one chunk of a stream hears. Mid-stream, only the component-system note, the first
 *  time the screen's markup shows it is being drawn without components (the agent can still change
 *  course); the last chunk hears the whole review, without that note again. */
export async function streamChunkNotes(
  frame: Frame,
  { start, done }: { start?: boolean; done?: boolean },
): Promise<string[]> {
  if (start) toldThisStream.delete(frame.id)
  const told = toldThisStream.has(frame.id)
  if (done) {
    toldThisStream.delete(frame.id)
    const { notes } = await reviewWrittenFrame(frame)
    return told ? notes.filter((note) => !note.startsWith(SYSTEM_NOTE)) : notes
  }
  if (told) return []
  const canvas = store.getCanvas(frame.canvasId)
  const notes = canvas ? (optional(() => componentSystemNotes(canvas, frame)) ?? []) : []
  if (notes.length) toldThisStream.add(frame.id)
  return notes
}
