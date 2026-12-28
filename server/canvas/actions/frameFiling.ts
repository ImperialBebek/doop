import { frameStatusOf } from '../../../shared/frameStatuses.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { noteRefsUnknown } from '../actor/actorRefs.ts'
import { contentBy, noteMadeBy } from '../frames/contentVersion.ts'
import { isLargeFrame } from '../frames/frameChange/size.ts'
import { frameMeta, htmlLoaded } from '../frames/frameHtml.ts'
import { afterCommit } from '../../db/writes/journal.ts'
import { typistIn } from '../frames/frameInUse.ts'
import { store } from '../store.ts'
import { fileAnnotation, isUnread, keepWrite, tellFrame, type AnnotationFiling, type FrameWrite } from './annotate.ts'
import { assignComponentIssues } from './components.ts'
import { broadcast, dropThumb, emitEvent, logActivity, touch } from './effects.ts'
import { frameStatusesFor } from './frameStatuses.ts'
import { finishReveal, rewindReveal, sharedSpan, startReveal } from './playback.ts'
import { forgetStamps } from './stamps.ts'
import { finishStream } from './streams.ts'
import { recordFrameWork, type FrameWork } from './tasks.ts'
import {
  forgetFrameHistory,
  noteHtmlChange,
  planHtmlChange,
  priorState,
  priorStateWithout,
  startFrameHistory,
} from './versions.ts'

/**
 * A frame's write filed: what a command left of the frame, whether this server ran it or the canvas's actor did
 * (server/canvas/actor/actorHost.ts), kept in memory and told to the room, the activity feed, the design history and the agents'
 * tasks. The shared commands decide what the frame becomes (shared/frameCommands.ts, shared/frameMetaCommands.ts);
 * nothing here does.
 */

/** Who wrote, and as what. */
export interface FrameFiling extends AnnotationFiling {
  kind: 'write' | 'approval' | 'annotation' | 'stream' | 'restore'
  /** a direct property edit: its design history is its writer's own to file */
  property?: boolean
  /** its row and its design history are stored already */
  stored?: boolean
  /** a deliberate whole-document write (set_frame_html): it always opens a history burst, even when the new document
   *  keeps most of the old one's wrapper, and only the choice between a reveal and a morph stays similarity based */
  replace?: boolean
  /** an approval's person, and the agent that gave it for them */
  approval?: { user: { name: string }; agent?: Actor }
}

/** The frame as filed; undefined when it is gone. */
export function fileFrame(write: FrameWrite, how: FrameFiling): Frame | undefined {
  const frame = store.getFrame(write.fields.id)
  if (!frame) return undefined
  if (how.kind === 'annotation') fileAnnotation(frame, write, how)
  else if (write.html !== undefined && write.html !== frame.html) fileDesign(frame, write, write.html, how)
  else fileFields(frame, write, how)
  return frame
}

/** A change that leaves the document alone, which is then neither read nor written out, or whose document only the
 *  canvas's actor holds. */
function fileFields(frame: Frame, write: FrameWrite, { actor, approval }: FrameFiling) {
  const { id, canvasId, name, hidden, locked } = frame
  const prior = priorStateWithout(frame)
  const unread = isUnread(frame, write)
  const replaced = unread ? write.committed?.replaced : undefined
  keepWrite(frame, write, contentBy(actor))
  if (replaced !== undefined) noteHtmlChange({ ...prior, html: replaced }, actor, 'replace')
  /* its row is written without its document, so its asset refs are worked out from the document read back */
  if (unread) afterCommit(() => noteRefsUnknown(frame))
  tellFrame(frame, actor)
  const say = (line: string) => logActivity(canvasId, actor, line, id)
  if (approval) {
    const { user, agent } = approval
    const { name: status } = frameStatusOf(frame.approval, frameStatusesFor(canvasId))
    return say(`moved “${frame.name}” to ${status}${agent ? ` for ${user.name}` : ''}`)
  }
  if (unread) say(`updated the design of “${frame.name}”`)
  else if (frame.name !== name) say(`renamed “${name}” to “${frame.name}”`)
  else if (!!frame.hidden !== !!hidden) say(`${frame.hidden ? 'hid' : 'showed'} frame “${frame.name}”`)
  recordFrameWork(frame, actor)
  sayLock(frame, !!locked, actor)
}

/** A lock change is its own line, whatever else the same write carried. */
function sayLock(frame: Frame, before: boolean, actor: Actor) {
  if (!!frame.locked === before) return
  logActivity(frame.canvasId, actor, `${frame.locked ? 'locked' : 'unlocked'} “${frame.name}”`, frame.id)
}

function fileDesign(frame: Frame, write: FrameWrite, html: string, how: FrameFiling) {
  const { actor, property, stored, replace } = how
  const { id: frameId, canvasId } = frame
  const prior = priorState(frame)
  const locked = !!frame.locked
  keepWrite(frame, write, contentBy(actor), { stored })

  const { prefix, shared } = sharedSpan(prior.html, html)
  /* mostly-unchanged replace (small tweak): the client morphs the live DOM
     in place, so a reveal would only add churn — and the design history
     files one version per burst of tweaks, not one per keystroke */
  const smallTweak = shared >= html.length * 0.5 && shared >= prior.html.length * 0.5
  if (!stored) {
    if (property) planHtmlChange(prior, actor, 'replace').publish()
    else noteHtmlChange(prior, actor, smallTweak && !replace ? 'tweak' : 'replace')
  }
  /* whoever writes the whole document takes over from an open append stream */
  finishStream(frameId, false)
  const say = (did: string) => logActivity(canvasId, actor, `${did} the design of “${frame.name}”`, frameId)
  let work: FrameWork | undefined
  if (actor.kind !== 'agent') {
    /* and a person from a playback too */
    finishReveal(frameId)
    broadcast(canvasId, { type: 'frame:updated', frame, actor })
    say('updated')
  } else if (rewindReveal(frame, () => prefix, actor)) work = 'continue'
  else if (smallTweak || property) {
    // A targeted reset or swap can change most of a small frame. Publish
    // its committed view atomically. Starting a reveal would block the
    // next guarded command until playback finishes.
    broadcast(canvasId, { type: 'frame:updated', frame, actor })
    say('tweaked')
    work = 'Tweaking'
  } else {
    /* no text can stay open in a frame that is played back */
    if (typistIn(frame) === undefined) startReveal(frame, actor, prefix)
    else broadcast(canvasId, { type: 'frame:updated', frame, actor })
    say('updated')
    work = 'Redesigning'
  }
  recordFrameWork(frame, actor, work)
  sayLock(frame, locked, actor)
}

/** A frame the store has just taken in. One without its document (the canvas's actor could not give it) is told as its
 *  fields alone, never as a blank design. `copied`: one frame of a page copy, shown at once whoever made it, and said by
 *  the page's one line. A large one is told as its fields too, as `store.copyPage`'s are, since its page is read when it
 *  is shown. */
export function fileNewFrame(frame: Frame, actor: Actor, { copied = false } = {}): Frame {
  const { canvasId, id, name } = frame
  noteMadeBy(frame, actor)
  const loaded = htmlLoaded(frame)
  /* agent one-shot creation still plays back as a reveal */
  const reveal = actor.kind === 'agent' && !copied && loaded && frame.html.length > 0
  recordFrameWork(frame, actor, reveal ? 'Designing' : undefined)
  assignComponentIssues(id)
  startFrameHistory(frame, actor)
  const fields = frameMeta(frame) as Frame
  const seen = loaded ? frame : fields
  const shown = copied && loaded && isLargeFrame(frame) ? fields : seen
  broadcast(canvasId, { type: 'frame:created', frame: reveal ? { ...frame, html: '' } : shown, actor })
  if (reveal) startReveal(frame, actor, 0)
  if (!copied) logActivity(canvasId, actor, `created frame “${name}”`, id)
  emitEvent(canvasId, { type: 'frame.created', frame: seen, actor })
  return frame
}

/** A frame deleted. Its components are its command's to release. */
export function fileDeletion(frameId: string, actor: Actor): Frame | undefined {
  /* close any live stream or playback while the frame still exists,
     so their auto “Designing…” tasks end with it */
  finishStream(frameId, false)
  finishReveal(frameId)
  const frame = store.deleteFrame(frameId)
  if (!frame) return undefined
  const { canvasId, name } = frame
  forgetStamps(frameId)
  forgetFrameHistory(frameId)
  dropThumb(frameId)
  broadcast(canvasId, { type: 'frame:deleted', frameId, actor })
  logActivity(canvasId, actor, `deleted frame “${name}”`, frameId)
  touch(canvasId, actor, null)
  return frame
}
