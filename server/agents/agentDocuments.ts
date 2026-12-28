import type { Surface } from '../../shared/inlineData.ts'
import type { Actor, Frame } from '../../shared/types.ts'
import { runCanvasWrite, type CreateFrameCommand } from '../canvas/canvasWrites.ts'
import { componentWriteNotes } from './componentTools.ts'
import type { SavedFrame } from '../canvas/frames/frameEdit.ts'
import { fitWrittenFrame, type FitAxes, type FittedFrame } from './frameFit.ts'
import { loadedHtmlLength } from '../canvas/frames/frameHtml.ts'
import { reviewWrittenFrame, type FrameReview } from './frameReview.ts'
import { versionRead } from '../canvas/frames/frameRewrite.ts'

/**
 * A whole document an agent wrote, saved into a frame or as a new one, with what the agent should hear of it. The
 * agent API, the MCP tools and the Doop Agent all save documents here and only word the answer their own way.
 */

interface Written {
  html: string
  actor: Actor
  /** where the agent wrote it, whose rule for inline data applies */
  surface: Surface
  /** size the frame to its content afterwards */
  fit?: FitAxes
}

export interface DocumentSaved {
  ok: true
  /** The live frame. Read what the answer says of it before awaiting `review`: the next save may land meanwhile. */
  frame: Frame
  /** the version that holds what the agent wrote: `frame` may be past it already, with somebody else's change */
  version: string
  fit: FittedFrame | undefined
  /** never rejects */
  review: Promise<FrameReview>
}

export type SavedDocument =
  | DocumentSaved
  | { ok: false; inline: string }
  /** no such frame, or no such canvas for a new one */
  | { ok: false; missing: true }

/** Replace a frame's document. It may replace a design another agent streams, and always starts a new entry in the
 *  frame's history. */
export async function saveDocument(
  frame: Pick<Frame, 'id' | 'canvasId'>,
  { ifUpdatedAt, ...written }: Written & { ifUpdatedAt?: number },
): Promise<SavedDocument> {
  const { html, actor, surface } = written
  const saved = await runCanvasWrite(frame.canvasId, {
    type: 'write-frame',
    frameId: frame.id,
    patch: { html },
    actor,
    replace: true,
    inline: surface,
    ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
  })
  return answer(saved, written)
}

export async function createDocument(
  canvasId: string,
  { input, ...written }: Written & { input: Omit<CreateFrameCommand['input'], 'html'> },
): Promise<SavedDocument> {
  const { html, actor, surface } = written
  const created = await runCanvasWrite(canvasId, {
    type: 'create-frame',
    input: { ...input, html },
    actor,
    inline: surface,
  })
  return answer(created, written)
}

async function answer(saved: SavedFrame, { html, actor, fit }: Written): Promise<SavedDocument> {
  if (!saved) return { ok: false, missing: true }
  if ('inline' in saved) return saved
  const version = versionRead(saved)
  const fitted = fit ? await fitWrittenFrame(saved, fit, actor) : undefined
  const frame = fitted?.frame ?? saved
  /* an empty frame is there to be streamed into: there is nothing to review yet */
  const review = loadedHtmlLength(frame)
    ? reviewWrittenFrame(frame, html)
    : Promise.resolve({ notes: componentWriteNotes(frame), asSent: html === '' })
  return { ok: true, frame, version, fit: fitted, review }
}
