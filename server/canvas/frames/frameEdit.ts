import { hostParsers } from '../../../shared/componentEngine.ts'
import { editElement, type ElementLeft } from '../../../shared/elementEdit.ts'
import { repairEscapedHtml } from '../../../shared/escapedHtml.ts'
import { newInlineData, type Surface } from '../../../shared/inlineData.ts'
import type { Actor, Canvas, Frame } from '../../../shared/types.ts'
import { refusesUnclosed, updateFrame, type PreparedEdit } from '../actions/frames.ts'
import type {
  CreateFrameCommand,
  EditElementCommand,
  EditElementResult,
  EditFrameHtmlCommand,
  EditFrameHtmlResult,
  InlineRefusal,
  WriteFrameCommand,
} from '../canvasWrites.ts'
import { answered } from './frameChange/answers.ts'
import { changeFrames, type Basis } from './frameChange/change.ts'
import type { EditInput } from './frameChange/editFrame.ts'
import type { JobOutput } from './frameChange/jobs.ts'
import type { Lane } from './frameChange/run.ts'
import { isLarge } from './frameChange/size.ts'
import { mapAtHand } from './frameMaps.ts'
import { editAgentFrame, patchFrame } from './framePatch.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { describeInlineData } from './inlineData.ts'
import { store } from '../store.ts'
import { noteCanvas } from '../workBudget.ts'

/**
 * Writes of a frame's whole HTML, and edits of a text or an element in it, prepared where they cost least. A small one is
 * prepared here, by the actions themselves (`here`). A large frame of which little changes is prepared here too, from
 * what changes (server/canvas/frames/framePatch.ts). Anything else goes to a worker (server/canvas/frames/frameChange/), and is worked out there
 * again when the canvas changed meanwhile.
 */

type Edited = NonNullable<JobOutput<'editFrame'>['edited']>
/** why an edit was not made: its text or element was not there to replace, or it adds inline data */
type Refused = Exclude<Edited, { ok: true }>

interface Rewrite<Result> {
  canvasId: string
  /** left out for a frame that is not made yet */
  frame?: Frame
  change: EditInput['change']
  actor: Actor
  lane: Lane
  /** a deliberate whole-document write, which may replace a design another agent streams */
  replace?: boolean
  /** all of it on this thread, for a document small enough */
  here: () => Result
  commit: (edit: PreparedEdit) => Result
  refused: (why: Refused) => Result
  gone: () => Result
  /** throws where the write must not be made to the frame as it is by now */
  check?: () => void
}

/** The frame as saved, why it was not, or nothing where there is no such frame or canvas. */
export type SavedFrame = Frame | InlineRefusal | undefined

/** A whole document in place of a frame's. `commit` saves it, prepared or (left out) still to be. */
export function saveWithWorker(
  frame: Frame,
  command: WriteFrameCommand,
  commit: (edit?: PreparedEdit) => Frame | undefined,
  { here = commit, check }: { here?: () => SavedFrame; check?: () => void } = {},
): SavedFrame | Promise<SavedFrame> {
  const { patch, actor, inline, browser, replace } = command
  if (patch.html === undefined) return commit()
  return rewrite<SavedFrame>({
    canvasId: frame.canvasId,
    frame,
    change: { incoming: patch.html, inline },
    actor,
    lane: browser ? 'editor' : 'agent',
    replace,
    here,
    commit,
    refused: (why) => inlineRefusal(why, inline),
    gone: () => undefined,
    check,
  })
}

/** A new frame with its document. */
export function createWithWorker(
  canvasId: string,
  { input, actor, inline, browser }: CreateFrameCommand,
  commit: (edit?: PreparedEdit) => Frame | undefined,
): SavedFrame | Promise<SavedFrame> {
  if (!input.html) return commit()
  return rewrite<SavedFrame>({
    canvasId,
    change: { incoming: input.html, inline },
    actor,
    lane: browser ? 'editor' : 'agent',
    here: commit,
    commit,
    refused: (why) => inlineRefusal(why, inline),
    gone: () => undefined,
  })
}

export function editWithWorker(
  frame: Frame,
  { frameId, actor, find, replace, inline }: EditFrameHtmlCommand,
  here: () => EditFrameHtmlResult,
): EditFrameHtmlResult | Promise<EditFrameHtmlResult> {
  return rewrite<EditFrameHtmlResult>({
    canvasId: frame.canvasId,
    frame,
    change: { find, replace },
    actor,
    lane: 'agent',
    here,
    commit(preparedEdit) {
      const written = updateFrame(frameId, {}, actor, { preparedEdit })
      return written ? { ok: true, frame: written } : { ok: false, missing: true }
    },
    refused: (why) =>
      'problem' in why && why.problem ? { ok: false, problem: why.problem } : inlineRefusal(why, inline),
    gone: () => ({ ok: false, missing: true }),
  })
}

/** One element of the frame as it is by now, whatever else in it has changed since the editor read it. */
export function elementWithWorker(
  frame: Frame,
  { actor, element, html, was }: EditElementCommand,
): EditElementResult | Promise<EditElementResult> {
  const change = { element, html, was }
  const saved = (written: Frame | undefined): EditElementResult =>
    written ? { ok: true, frame: written } : { ok: false, missing: true }
  const left = (why: ElementLeft): EditElementResult =>
    why === 'same' ? { ok: true, frame } : { ok: false, element: why }
  return rewrite<EditElementResult>({
    canvasId: frame.canvasId,
    frame,
    change,
    actor,
    lane: 'editor',
    here() {
      const edit = editElement(frame.html, change, hostParsers)
      return edit.ok ? saved(updateFrame(frame.id, { html: edit.html }, actor)) : left(edit.left)
    },
    commit: (preparedEdit) => saved(updateFrame(frame.id, {}, actor, { preparedEdit })),
    refused(why) {
      if (!('left' in why)) throw new Error('An element edit was refused for something else')
      return left(why.left)
    },
    gone: () => ({ ok: false, missing: true }),
  })
}

function inlineRefusal(why: Refused, surface: Surface | undefined): InlineRefusal {
  const inline = 'inline' in why && why.inline && describeInlineData(why.inline, surface)
  if (!inline) throw new Error('An edit was refused without a reason')
  return { ok: false, inline }
}

function rewrite<Result>(write: Rewrite<Result>): Result | Promise<Result> {
  const { canvasId, frame, actor, change } = write
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !isLarge(canvas, frame, textsOf(change))) return write.here()
  noteCanvas(canvasId)
  /* also throws for a write that must wait for another agent's stream */
  const refuseUnclosed = () => refusesUnclosed(frame?.id ?? '', actor, write.replace === true)
  const patched = frame && mapAtHand(frame) && patchedEdit(canvas, frame, change, actor, refuseUnclosed())
  if (patched) return write.commit(patched)
  return changeFrames<'editFrame', Result>({
    canvasId,
    frameId: frame?.id,
    job: 'editFrame',
    lane: write.lane,
    input: (basis) => editInput(basis, change, actor.name, refuseUnclosed()),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit({ edited }) {
      if (!edited) throw new Error('A frame edit was committed before it was complete')
      if (!edited.ok) return write.refused(edited)
      write.check?.()
      return write.commit(edited)
    },
    gone: write.gone,
    overtaken: write.check,
  })
}

function textsOf(change: EditInput['change']): string[] {
  if ('element' in change) return [change.html]
  return 'find' in change ? [change.find, change.replace] : [change.incoming]
}

/** The write prepared from what it changes, where that is little of the frame. */
function patchedEdit(
  canvas: Canvas,
  frame: Frame,
  change: EditInput['change'],
  actor: Actor,
  refuseUnclosed: boolean,
): PreparedEdit | undefined {
  /* finding an element takes the whole document parsed */
  if ('element' in change) return undefined
  const incoming = 'find' in change ? editAgentFrame(frame, change.find, change.replace) : change.incoming
  if (incoming === undefined) return undefined
  /* whether the frame held it already takes every form of the frame to tell */
  if ('incoming' in change && change.inline && newInlineData(incoming).length) return undefined
  const patched = patchFrame(canvas, frame, repairEscapedHtml(incoming), actor.name, { refuseUnclosed })
  return patched && { saved: [], ...patched }
}

function editInput(
  { canvas, frame, defs, supplies }: Basis,
  change: EditInput['change'],
  by: string,
  refuseUnclosed: boolean,
): EditInput {
  return {
    canvasId: canvas.id,
    frameId: frame?.id ?? '',
    document: frame ? frameSnapshots()(frame) : { html: '' },
    by,
    change,
    refuseUnclosed,
    defs,
    supplies,
  }
}
