import type { CanvasWriteResults } from '../canvasWrites.ts'
import { runOperation } from '../workBudget.ts'
import { atomic, detached, transaction } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import { FRAME_COMMENT_SELECTOR } from '../../../shared/comments.ts'
import { isElementId, newElementId } from '../../../shared/elementId.ts'
import { MAX_ELEMENT_SELECTOR_CHARS, MAX_STAMPS_PER_WRITE } from '../../../shared/elementIds.ts'
import { stampRequestOf, type FrameMetaOutcome } from '../../../shared/frameMetaCommands.ts'
import type { Actor, ElementComment, Frame } from '../../../shared/types.ts'
import { changeFrames } from '../frames/frameChange/change.ts'
import { isLargeFrame } from '../frames/frameChange/size.ts'
import { frameHoldsElement } from '../frames/frameElement.ts'
import { loadedHtmlLength } from '../frames/frameHtml.ts'
import { frameSnapshots } from '../frames/frameSnapshot.ts'
import { tellFrame } from './annotate.ts'
import { broadcast, edit, resolveActor, stored } from './effects.ts'
import { locateComment, loadedComment } from './commentLog.ts'
import { runFrameDetails, type StampsMade } from './frameDetails.ts'
import { isFrameStreaming } from './playback.ts'
import { noteStamp, stampSaved } from './stamps.ts'

/** Where a new comment sits: on an element inside a frame (by its
 *  `data-doop-id`), on a frame as a whole at a design point, or at a world
 *  point on one page of the canvas. */
export type CommentAnchor =
  | {
      frame: Frame
      elementId?: string
      snippet: string
      point?: { x: number; y: number }
      elementOrigin?: { x: number; y: number }
    }
  | { pageId: string; x: number; y: number }

/** What a client knows about the element it is pointing at: the positional
 *  path the live document answered with, the id the element already wears if
 *  any, an excerpt, and the design point of the click. */
export interface FrameAnchorInput {
  selector?: unknown
  elementId?: unknown
  snippet?: unknown
  x?: unknown
  y?: unknown
  elementOrigin?: unknown
}

/** Make the element a positional selector names addressable by id: the id
 *  it already carries, or a fresh `data-doop-id` written into the frame's
 *  HTML as an annotation (sign-off stands, no design-history version, no
 *  activity line). Whatever names the id (a comment, a copied link) is
 *  written after this returns, so the frame carrying it is on disk first.
 *  Undefined when the frame is gone, is being streamed into, the selector
 *  does not resolve in the stored HTML, or the stamp cannot be written (it
 *  then stays in memory, unnamed, and goes to disk with a later save). */
export async function ensureElementId(
  frameId: string,
  selector: string,
  by: string,
  /** the live element's excerpt, when known: the stamp is refused if the
   *  saved element at that path is not the one the client saw */
  like?: string,
  /** the id to write if the element has none (the caller mints it); a fresh one without */
  elementId?: string,
  { typist, overtaken }: Opening = {},
): Promise<StampedFrame | undefined> {
  const frame = store.getFrame(frameId)
  if (!frame) return undefined
  const { canvasId } = frame
  const streaming = isFrameStreaming(frameId)
  const command = { type: 'stamp-element-id' as const, frameId, selector, by, like, elementId, streaming }
  const actor = typist ?? resolveActor({ name: by, kind: 'user' })
  const how = { actor, kind: 'annotation' as const, untold: true, opened: !!typist }
  const run = async (stamps?: StampsMade): Promise<StampedFrame | undefined> => {
    /* an operation of its own: the stamp is an annotation that stands whatever becomes of the request
       (it goes to disk here, before anything names it), and nothing is held across the write */
    const outcome = await detached(() =>
      transaction(async () => {
        const stamped = runFrameDetails(canvasId, command, how, stamps)
        if (stamped.ok && stamped.wrote && stamped.elementId) noteStamp(frameId, stamped.elementId)
        return stamped
      }),
    )
    if (!outcome.ok || !outcome.elementId) return undefined
    if (!(await stampSaved(frameId, outcome.elementId, typist))) return undefined
    /* deleted meanwhile: an update now would put it back on every screen */
    const stamped = stampedFrame(frameId, outcome.elementId)
    /* outside the request as well: a browser that did not hear of it would save the frame at the version before */
    if (stamped && outcome.wrote) detached(() => tellFrame(stamped.frame, actor))
    return stamped
  }
  if (streaming || !isLargeFrame(frame)) return run()
  return changeFrames<'stampElement', Promise<StampedFrame | undefined>>({
    canvasId,
    frameId,
    job: 'stampElement',
    lane: 'editor',
    frameAlone: true,
    input: () => ({ canvasId, document: frameSnapshots()(frame), ...stampRequestOf(command) }),
    commit: ({ stamped }) => run({ stampElement: () => stamped }),
    gone: () => Promise.resolve(undefined),
    overtaken,
  })
}

/** What a stamp is made for, where that is a text someone opens to type in. */
interface Opening {
  /** whose own change it is to the room, and none to agents (server/canvas/frames/contentVersion.ts) */
  typist?: Actor
  /** throws once the frame has moved past the version the text was opened in */
  overtaken?: () => void
}

interface StampedFrame {
  id: string
  frame: Frame
}

/** A stamp as its caller is answered: the id, and the frame as it is now. */
export function stampedFrame(frameId: string, id: string | undefined): StampedFrame | undefined {
  const frame = store.getFrame(frameId)
  return id && frame ? { id, frame } : undefined
}

/** An anchor inside a frame, as a client sent it. An element is kept by the
 *  id it carries, else stamped from the positional selector; when neither
 *  works (the element came from a script, or the frame is mid-stream) the
 *  comment lands on the frame at the point instead, so it is never lost. A
 *  client that sends no point (older apps) still gets a frame comment, one
 *  that is listed without a pin. */
export async function frameAnchor(frame: Frame, input: FrameAnchorInput, by: string): Promise<CommentAnchor> {
  const point =
    Number.isFinite(input.x) && Number.isFinite(input.y) ? { x: Number(input.x), y: Number(input.y) } : undefined
  const origin = input.elementOrigin
  const elementOrigin =
    point &&
    origin &&
    typeof origin === 'object' &&
    'x' in origin &&
    'y' in origin &&
    Number.isFinite(origin.x) &&
    Number.isFinite(origin.y)
      ? { x: Number(origin.x), y: Number(origin.y) }
      : undefined
  const placement = { ...(point ? { point } : {}), ...(elementOrigin ? { elementOrigin } : {}) }
  const snippet = String(input.snippet ?? '').slice(0, 400)
  const selector = String(input.selector ?? '').trim()
  const onElement = selector !== '' && selector !== FRAME_COMMENT_SELECTOR
  if (
    isElementId(input.elementId) &&
    (await frameHoldsElement(frame, input.elementId, 'editor')) &&
    (await stampSaved(frame.id, input.elementId))
  ) {
    return { frame, elementId: input.elementId, snippet, ...placement }
  }
  if (onElement) {
    /* through the canvas write entry, as the /element-id route stamps */
    const { runCanvasWrite } = await canvasWrites()
    const stamped = await runCanvasWrite(frame.canvasId, {
      type: 'stamp-element-id',
      frameId: frame.id,
      selector,
      by,
      ...(snippet ? { like: snippet } : {}),
      elementId: newElementId(),
    })
    if (stamped) return { frame: stamped.frame, elementId: stamped.id, snippet, ...placement }
  }
  return { frame, snippet: '', ...(point ? { point } : {}) }
}

/** The anchor as it is written onto a comment; what the anchor does not
 *  carry is absent, so a moved comment sheds its old frame, element or page. */
export function anchorFields(
  anchor: CommentAnchor,
): Pick<ElementComment, 'frameId' | 'elementId' | 'snippet' | 'pageId' | 'x' | 'y' | 'elementOrigin'> {
  if ('frame' in anchor) {
    return {
      frameId: anchor.frame.id,
      ...(anchor.elementId ? { elementId: anchor.elementId } : {}),
      snippet: anchor.snippet,
      ...anchor.point,
      ...(anchor.elementOrigin ? { elementOrigin: anchor.elementOrigin } : {}),
    }
  }
  return { snippet: '', pageId: anchor.pageId, x: anchor.x, y: anchor.y }
}

/** Comments anchored by a positional CSS path before element ids existed:
 *  stamp each element and keep the comment on it. Runs once after boot, frame
 *  by frame: every stamp for a frame is written and awaited before the
 *  comments naming those ids are, so a crash in between leaves selectors to
 *  retry, never a comment pointing at an id no frame carries. A path that no
 *  longer resolves spends its selector and leaves a lost anchor (frame and
 *  snippet, no pin): HTML only drifts further, so retrying it would not help.
 *  A malformed selector, a frame that will not parse or a failed write is
 *  logged and left for the next boot; one bad row never stops the others.
 *  The comments are in memory and displayed throughout; pins appear as the
 *  stamps land, with the frames broadcast to anyone already in the room. */
export async function backfillElementIds(
  legacy: Map<string, string>,
): Promise<{ stamped: number; lost: number; failed: number }> {
  const byFrame = new Map<string, Array<{ comment: ElementComment; selector: string }>>()
  for (const [commentId, selector] of legacy) {
    /* its canvas's comments are read for it, and dropped again once the canvas is idle */
    const comment = await locateComment(commentId)
    /* whether its frame is still there is asked below, as its canvas opens (`store.loadFrame`) */
    if (!comment?.frameId) continue
    const list = byFrame.get(comment.frameId) ?? []
    list.push({ comment, selector })
    byFrame.set(comment.frameId, list)
  }
  const counts = { stamped: 0, lost: 0, failed: 0 }
  const { runCanvasWrite } = await canvasWrites()
  for (const [frameId, all] of byFrame)
    for (let at = 0, rows: typeof all; at < all.length; at += rows.length) {
      /* one frame's canvas at a time; the idle sweep gives it back afterwards */
      const loaded = await store.loadFrame(frameId)
      if (!loaded) break
      rows = all.slice(at, at + stampsPerWrite(loaded))
      const found: Array<{ comment: ElementComment; id: string }> = []
      const lost: ElementComment[] = []
      const leave = (err?: unknown) => {
        counts.failed += rows.length
        console.error(`[comments] element id backfill: frame ${frameId} not written, left for the next boot:`, err)
      }
      let written: CanvasWriteResults['stamp-element-ids']
      try {
        /* through the canvas write entry, every stamp in one write, as an operation of its own:
         committed when this resolves, and then stored before any comment names the ids */
        written = await runOperation('element id backfill', loaded.canvasId, () =>
          runCanvasWrite(loaded.canvasId, {
            type: 'stamp-element-ids',
            frameId,
            selectors: rows.map(({ selector }) => (selector.length > MAX_ELEMENT_SELECTOR_CHARS ? '' : selector)),
            ids: rows.map(() => newElementId()),
          }),
        )
        if (written?.frame) await persist.saveFrameNow(written.frame)
      } catch (err) {
        leave(err)
        continue
      }
      /* gone, mid-stream or refused: tried again at the next boot */
      if (!written) {
        leave('the frame is gone, being streamed into, or refused the write')
        continue
      }
      rows.forEach(({ comment }, i) => {
        const stamp = written.stamps[i]
        if (stamp && 'id' in stamp) found.push({ comment, id: stamp.id })
        else if (stamp && 'lost' in stamp) lost.push(comment)
        else {
          counts.failed++
          console.error(`[comments] element id backfill: comment ${comment.id} on frame ${frameId}:`, stamp?.error)
        }
      })
      try {
        for (const { comment, id } of found) if (await anchorTo(comment, id)) counts.stamped++
        for (const comment of lost) if (await anchorTo(comment)) counts.lost++
      } catch (err) {
        counts.failed += found.length + lost.length
        console.error(`[comments] element id backfill: frame ${frameId} not written, left for the next boot:`, err)
      }
    }
  return counts
}

/* Every stamp parses the whole document twice: a write into a large frame takes fewer of them, a few seconds of a
   worker, which has other frames to see to and gives a job up after half a minute. */
const STAMPED_CHARS_PER_WRITE = 2_000_000
const stampsPerWrite = (frame: Frame) =>
  Math.min(MAX_STAMPS_PER_WRITE, Math.ceil(STAMPED_CHARS_PER_WRITE / Math.max(1, loadedHtmlLength(frame))))

/** Store a comment on the element its selector named, or on none (`persist.saveComment` spends the
 *  selector). False for a thread moved while the backfill awaited a write: the move replaced the
 *  comment in the log and saved its new anchor, so the object the backfill holds is stale and
 *  writing it would undo the move. */
const anchorTo = atomic(async (comment: ElementComment, elementId?: string): Promise<boolean> => {
  if (loadedComment(comment.id) !== comment) return false
  if (elementId) edit(comment).elementId = elementId
  stored.saveComment(comment)
  if (elementId) broadcast(comment.canvasId, { type: 'comment', comment })
  return true
})

/** The element ids of several positional selectors in one frame (the boot backfill): every
 *  stamp made into the frame's HTML, then one annotation write, shown to the room when its
 *  operation commits, like every write. Per selector, in order: its id, `lost` where the path no
 *  longer resolves, or the error that stopped it. Undefined when the frame is gone. Durable once
 *  its row is stored: the caller stores it after the commit. */
export async function stampElementIds(
  frameId: string,
  selectors: string[],
  /** the id to write for each selector (the caller mints them); fresh ones without */
  ids?: string[],
): Promise<FrameMetaOutcome | undefined> {
  const frame = store.getFrame(frameId)
  if (!frame) return undefined
  const { canvasId, updatedBy } = frame
  const streaming = isFrameStreaming(frameId)
  const command = { type: 'stamp-element-ids' as const, frameId, selectors, ids, streaming }
  const how = { actor: resolveActor({ name: updatedBy, kind: 'user' }), kind: 'annotation' as const }
  const run = (stamps?: StampsMade) => runFrameDetails(canvasId, command, how, stamps)
  if (streaming || !isLargeFrame(frame)) return run()
  return changeFrames<'stampElements', FrameMetaOutcome | undefined>({
    canvasId,
    frameId,
    job: 'stampElements',
    lane: 'agent',
    frameAlone: true,
    input: () => ({ canvasId, document: frameSnapshots()(frame), selectors, ids }),
    commit: (stamped) => run({ stampElements: () => stamped }),
    gone: () => undefined,
  })
}

/** The canvas write entry (server/canvas/canvasWrites.ts), which imports this module: reached when a
 *  write is made rather than imported, so neither module ever loads the other half-loaded. */
const canvasWrites = () => import('../canvasWrites.ts')
