import type { ElementLeft } from '../../../shared/elementEdit.ts'
import { repairEscapedHtml } from '../../../shared/escapedHtml.ts'
import { checkFrameHtmlCommand, refusesUnclosed, type FrameHtmlCommand } from '../../../shared/frameCommands.ts'
import { refusalOf } from '../../../shared/frameMetaCommands.ts'
import { newInlineData } from '../../../shared/inlineData.ts'
import type { Actor, Canvas, Frame } from '../../../shared/types.ts'
import { runFrameHtml, type PreparedEdit } from '../actions/frames.ts'
import { memoryStreams } from '../actions/playback.ts'
import { answered } from './frameChange/answers.ts'
import { changeFrames } from './frameChange/change.ts'
import type { EditInput } from './frameChange/editFrame.ts'
import { isLarge } from './frameChange/size.ts'
import { mapAtHand } from './frameMaps.ts'
import { editAgentFrame, patchFrame } from './framePatch.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { store } from '../store.ts'
import { noteCanvas } from '../workBudget.ts'
import { toResult, type DocumentResult } from '../writeAnswers.ts'

/**
 * Commands that write a frame's document (shared/frameCommands.ts), run on this server. Of a small frame the command
 * works its document out itself. Of a large one it is handed the document: made here where little changes, from what
 * does (server/canvas/frames/framePatch.ts), else on a worker (server/canvas/frames/frameChange/), and there again when the canvas changed
 * meanwhile.
 */

export function writeDocument(
  canvasId: string,
  command: FrameHtmlCommand,
  actor: Actor,
  {
    commit = (write) => write(),
    check,
  }: {
    /** around the write itself, in the step that makes it */
    commit?: (write: () => DocumentResult) => DocumentResult
    /** throws where the write must not be made to the frame as it is by now */
    check?: () => void
  } = {},
): DocumentResult | Promise<DocumentResult> {
  checkFrameHtmlCommand(command)
  const run = (edit?: PreparedEdit) => {
    check?.()
    return commit(() => toResult(runFrameHtml(canvasId, command, actor, edit)))
  }
  const { type, frameId, by } = command
  const canvas = store.getCanvas(canvasId)
  const frame = type === 'create-frame' ? undefined : store.getFrame(frameId)
  const change = changeOf(command)
  if (!canvas || !change || (type !== 'create-frame' && !frame)) return run()
  if (!isLarge(canvas, frame, textsOf(change))) return run()
  noteCanvas(canvasId)
  /* also throws for a write that must wait for another agent's stream */
  const refuseUnclosed = () =>
    refusesUnclosed(memoryStreams, command, Date.now(), type === 'write-frame' && command.replace)
  const patched = frame && mapAtHand(frame) && patchedEdit(canvas, frame, change, by, refuseUnclosed())
  if (patched) return run(patched)
  return changeFrames<'editFrame', DocumentResult>({
    canvasId,
    frameId: frame?.id,
    job: 'editFrame',
    lane: isEditors(command) ? 'editor' : 'agent',
    input: (basis) => ({
      canvasId,
      frameId: basis.frame?.id ?? '',
      document: basis.frame ? frameSnapshots()(basis.frame) : { html: '' },
      by,
      change,
      refuseUnclosed: refuseUnclosed(),
      defs: basis.defs,
      supplies: basis.supplies,
    }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit({ edited }) {
      if (!edited) throw new Error('A frame edit was committed before it was complete')
      if (edited.ok) return run(edited)
      return 'left' in edited ? leftAsItWas(frameId, edited.left) : { ok: false, refusal: refusalOf(edited) }
    },
    gone: () => undefined,
    overtaken: check,
  })
}

/** Does a person wait for it in their editor? */
function isEditors(command: FrameHtmlCommand): boolean {
  return command.type === 'edit-element' || ('keepInline' in command && command.keepInline === true)
}

/** An element edit that wrote nothing, as the command answers it (shared/frameCommands.ts). */
function leftAsItWas(frameId: string, left: ElementLeft): DocumentResult {
  if (left === 'same') return { ok: true, frame: { id: frameId } }
  return { ok: false, refusal: refusalOf({ ok: false, element: left }) }
}

/** What the command asks of the document; undefined for one that leaves it alone, and for a new blank frame. */
function changeOf(command: FrameHtmlCommand): EditInput['change'] | undefined {
  switch (command.type) {
    case 'create-frame':
      return command.input.html ? { incoming: command.input.html, inline: command.inline } : undefined
    case 'write-frame':
      return command.patch.html === undefined ? undefined : { incoming: command.patch.html, inline: command.inline }
    case 'edit-frame-html':
      return { find: command.find, replace: command.replace }
    case 'edit-element':
      return { element: command.element, html: command.html, was: command.was }
  }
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
  by: string,
  refuseUnclosed: boolean,
): PreparedEdit | undefined {
  /* finding an element takes the whole document parsed */
  if ('element' in change) return undefined
  const incoming = 'find' in change ? editAgentFrame(frame, change.find, change.replace) : change.incoming
  if (incoming === undefined) return undefined
  /* whether the frame held it already takes every form of the frame to tell */
  if ('incoming' in change && change.inline && newInlineData(incoming).length) return undefined
  const patched = patchFrame(canvas, frame, repairEscapedHtml(incoming), by, { refuseUnclosed })
  return patched && { saved: [], ...patched }
}
