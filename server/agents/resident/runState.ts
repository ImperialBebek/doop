import type Anthropic from '@anthropic-ai/sdk'
import { store } from '../../canvas/store.ts'
import { type CheckState, stillToCheck, unchecked } from '../changeChecks.ts'
import type { Canvas, ElementComment, Frame } from '../../../shared/types.ts'
import { framePageId, pageFrames } from '../../../shared/pages.ts'
import { isCanvasComment } from '../../../shared/comments.ts'
import type { ToolFailures } from '../glassray.ts'

/** What the run did and what it still owes. What it changed and has to look at
 *  before finishing is the CheckState (server/agents/changeChecks.ts); with `vision`
 *  false screenshots are skipped and nothing has to be looked at. */
export interface RunState extends CheckState {
  /** One standalone prompt can ask for an answer alone. A write attempt removes that option. */
  noChange?: { answer?: string }
  sourceFrames: Set<string>
  rewriteDrafts: Map<string, string>
  /** the websites the run could not reach, by URL, each with why and the run's work then
   *  (`workKey`): work delivered after it, or that website reached on a later call, gets past it */
  blockedWebsites: Map<string, { reason: string; workThen: string }>
  /** whose account pays for generated images: the run's payer, else the server key */
  payerId?: string
  requesterId?: string
  /** images actually produced in this run — capped, since each one spends the payer's quota or money */
  imagesGenerated: number
  /** where a new frame goes unless the model says otherwise: the page (and,
   *  for a canvas comment, the point) of the comment this run is about */
  placement?: FramePlacement
  /** root ids of the threads the agent answered itself through reply_to_comment,
   *  so the run's closing summary is not posted on top of its own words */
  repliedThreads: Set<string>
  /** root ids of the threads where the agent asked something and stopped:
   *  handed back to the person instead of resolved when the run ends */
  awaitingThreads: Set<string>
  /** token writes that took (a token created, changed or deleted, the theme
   *  list set): work a card can ask for on its own, delivered without a frame */
  tokenWrites: number
  /** page and frame-arrangement writes that took (a page added, renamed,
   *  reordered or deleted, a frame renamed, moved or its approval set): work a
   *  card can ask for on its own, delivered without a design change */
  arrangeWrites: number
  /** component writes that took (made, changed, restored, imported, pulled or
   *  deleted): work a card can ask for on its own, often with no frame edited */
  componentWrites: number
  /** Guarded saves this run has already counted toward its screenshot checks. */
  propertyWrites: Set<string>
  /** what Glassray hears from this run (server/agents/glassray.ts), gathered and sent
   *  once at its end. Unset in a run state built outside runResident. */
  signals?: RunSignals
  /** some of the run's work was queued by an automation: such a run never sets approval,
   *  which would sign off its own output and could start the automation again */
  automated?: boolean
}

/** A run's state before its first turn: nothing written, checked or answered yet. A
 *  field added to RunState gets its starting value here, which every run and test takes.
 *  The model is taken to be blind unless `vision` says otherwise, so a state built
 *  without one (a test) takes no screenshots. Exported for tests. */
export function newRunState(overrides: Partial<RunState> = {}): RunState {
  return {
    mutatedFrames: new Set(),
    frameWrites: 0,
    blockedWebsites: new Map(),
    sourceFrames: new Set(),
    verificationFrames: new Set(),
    verifiedFrames: new Set(),
    seenVerified: new Set(),
    componentChecks: new Map(),
    componentWrites: 0,
    propertyWrites: new Set(),
    rewriteDrafts: new Map(),
    vision: false,
    imagesGenerated: 0,
    repliedThreads: new Set(),
    awaitingThreads: new Set(),
    tokenWrites: 0,
    arrangeWrites: 0,
    ...overrides,
  }
}

export interface FramePlacement {
  pageId: string
  /** a canvas comment's pin — a new frame lands beside it */
  near?: { x: number; y: number }
}

/** The page a comment's work belongs on, and the point it was pinned to
 *  when it is a canvas comment. A reply inherits its root's anchor, so the
 *  first claimed comment decides for the run. */
export function placementFor(comment: ElementComment, canvas: Canvas | undefined): FramePlacement | undefined {
  if (isCanvasComment(comment)) return { pageId: comment.pageId, near: { x: comment.x, y: comment.y } }
  const frame = comment.frameId ? store.getFrame(comment.frameId) : undefined
  return frame && canvas ? { pageId: framePageId(canvas, frame) } : undefined
}

/* a new frame beside a pin: this far to its right, and this far down from
   anything it would otherwise overlap */
const BESIDE_PIN = 40
const PLACE_STEP = 40

/** A spot for a `width`×`height` frame to the right of `near` that does not
 *  overlap any frame already on the page: it moves down in steps until it
 *  is clear, so a crowded spot never hides the new frame under an old one. */
export function placeBeside(
  near: { x: number; y: number },
  size: { width: number; height: number },
  frames: Frame[],
): { x: number; y: number } {
  const x = near.x + BESIDE_PIN
  const overlaps = (y: number) =>
    frames.some((f) => x < f.x + f.width && x + size.width > f.x && y < f.y + f.height && y + size.height > f.y)
  let y = near.y
  while (overlaps(y)) y += PLACE_STEP
  return { x, y }
}

/** What the create_frame tool asks for, placed: the model's own page and x/y win,
 *  otherwise the run's placement (the comment's page, and beside its pin when the
 *  frame lands on that page). */
export function createFrameInput(
  raw: { name?: string; width?: number; height?: number; html: string; x?: number; y?: number; pageId?: string },
  placement: FramePlacement | undefined,
  canvas: Canvas | undefined,
) {
  const size = { width: Number(raw.width) || 800, height: Number(raw.height) || 500 }
  const pageId = raw.pageId || placement?.pageId
  const chosen = Number.isFinite(raw.x) && Number.isFinite(raw.y) ? { x: Number(raw.x), y: Number(raw.y) } : undefined
  const near = placement?.pageId === pageId ? placement?.near : undefined
  const beside = !chosen && near && canvas && pageId ? placeBeside(near, size, pageFrames(canvas, pageId)) : undefined
  return {
    name: String(raw.name || 'Frame'),
    ...size,
    html: raw.html,
    ...(pageId ? { pageId } : {}),
    ...(chosen ?? beside),
  }
}

interface RunSignals {
  /** Only the numbered feedback list in this run's kickoff can be marked. */
  feedbackCount: number
  /** tool calls that failed: one signal per distinct failure, not one a call */
  failures: ToolFailures
  /** tool calls that answered "not there" to a search: an answer, not a failure */
  searchMisses: Set<string>
  /** the replies in this run's kickoff, by their number there, that the agent
   *  marked as saying its earlier work was wrong (mark_correction) */
  corrections: Set<number>
}

export function deliverableFrameIds(runState: RunState): string[] {
  return [...runState.mutatedFrames].filter((id) => !runState.sourceFrames.has(id))
}

/** Whether the run has delivered anything a card can ask for: a frame of its
 *  own changed or created, or a token, arrangement or component write that took.
 *  Exported for tests. */
export function deliveredWork(
  runState: Pick<RunState, 'mutatedFrames' | 'sourceFrames' | 'tokenWrites' | 'arrangeWrites' | 'componentWrites'>,
): boolean {
  return (
    deliverableFrameIds(runState as RunState).length > 0 ||
    runState.tokenWrites > 0 ||
    runState.arrangeWrites > 0 ||
    runState.componentWrites > 0
  )
}

/** The tools that read a website itself: a call of one that answers has reached it. */
export const WEBSITE_TOOLS = new Set(['view_website', 'import_webpage'])

/** The website a call reaches, '' for a call that names none. */
export function websiteOf(block: Anthropic.ToolUseBlockParam): string {
  const url = (block.input as { url?: unknown }).url
  return typeof url === 'string' ? url.trim() : ''
}

/** The run's own writes as a key any further one changes, a frame written again included. */
export function workKey(runState: RunState): string {
  return [runState.frameWrites, runState.tokenWrites, runState.arrangeWrites, runState.componentWrites].join('|')
}

/** What the run has changed on this canvas and not yet looked at (server/agents/changeChecks.ts).
 *  `seen`: only looks whose results reached the model. Exported for tests. */
export function uncheckedChanges(runState: CheckState, canvasId: string, options?: { seen?: boolean }) {
  return unchecked(runState, (frameId) => store.getFrame(frameId)?.canvasId === canvasId, options)
}

export function stillToCheckOn(runState: CheckState, canvasId: string): string {
  return stillToCheck(uncheckedChanges(runState, canvasId), (frameId) => store.getFrame(frameId)?.name ?? frameId)
}
