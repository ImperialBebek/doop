import { afterCommit } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { noteRefsUnknown } from '../actor/actorRefs.ts'
import * as thumbs from '../../render/thumbs.ts'
import { frameMeta } from '../frames/frameHtml.ts'
import { authorOf } from '../frames/contentVersion.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { broadcast, logActivity } from './effects.ts'
import { recordFrameWork } from './tasks.ts'
import { priorStateWithout, noteHtmlChange } from './versions.ts'

/** canvas-actors: HTML the canvas's actor rewrote as an annotation (element ids stamped, a
 *  token or theme rename): sign-off stands, no version, no activity line; the room hears it. */
export function adoptAnnotation(
  frameId: string,
  html: string,
  updatedAt: number,
  actor: Actor,
  sameContent?: boolean,
): Frame | undefined {
  const adopted = { updatedAt }
  const next = store.updateFrame(frameId, { html }, actor.name, { annotation: true, adopted, sameContent })
  if (!next) return undefined
  afterCommit(() => thumbs.purge(frameId))
  broadcast(next.canvasId, { type: 'frame:updated', frame: next, actor })
  return next
}

/** canvas-actors: a loaded frame of an actor canvas rendered again from the definitions its
 *  actor committed (memory only, no version, as `propagateIntoFrame` renders one), for the
 *  feeder (server/canvas/actor/actorHost.ts). */
export function rerenderFromActor(
  canvasId: string,
  frameId: string,
  html: Parameters<typeof store.rerenderFrame>[1],
  actor: Actor,
): Frame | undefined {
  const rendered = store.rerenderFrame(frameId, html)
  if (!rendered) return undefined
  broadcast(canvasId, { type: 'frame:updated', frame: rendered, actor, rerender: true })
  return rendered
}

/** canvas-actors: a frame of an actor canvas whose HTML is not in memory, changed by its
 *  actor: its fields taken as the actor stamped them, its HTML left unloaded, and the version
 *  filed from what the actor said it replaced, when it said (server/canvas/actor/actorHost.ts). The room
 *  hears of it (its fields: the room sends a frame without HTML as such) and the activity
 *  feed says what `updateFrame` says of a rename, a hide, a lock or a design change. */
export function adoptUnloadedFrame(
  frameId: string,
  patch: Parameters<typeof store.updateFrame>[1],
  updatedAt: number,
  actor: Actor,
  replaced?: { html: string },
  htmlChanged = replaced !== undefined,
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const prior = { ...priorStateWithout(before), html: replaced?.html ?? '' }
  const { name: prevName, hidden: prevHidden, locked: prevLocked } = before
  const adopted = { updatedAt }
  const sameContent = !htmlChanged
  const frame = store.updateFrame(frameId, patch, actor.name, { adopted, sameContent, author: authorOf(actor) })
  if (!frame) return undefined
  if (replaced) noteHtmlChange(prior, actor, 'replace')
  broadcast(frame.canvasId, { type: 'frame:updated', frame: frameMeta(frame) as Frame, actor })
  /* its row is written without HTML, so its asset refs are worked out from the HTML read back */
  if (htmlChanged) afterCommit(() => noteRefsUnknown(frame))
  if (htmlChanged) logActivity(frame.canvasId, actor, `updated the design of “${frame.name}”`, frame.id)
  else if (patch.name !== undefined && patch.name !== prevName)
    logActivity(frame.canvasId, actor, `renamed “${prevName}” to “${frame.name}”`, frame.id)
  else if (patch.hidden !== undefined && !!patch.hidden !== !!prevHidden)
    logActivity(frame.canvasId, actor, `${frame.hidden ? 'hid' : 'showed'} frame “${frame.name}”`, frame.id)
  if (patch.locked !== undefined && !!patch.locked !== !!prevLocked)
    logActivity(frame.canvasId, actor, `${frame.locked ? 'locked' : 'unlocked'} “${frame.name}”`, frame.id)
  recordFrameWork(frame, actor)
  return frame
}

/** canvas-actors: an annotation the canvas's actor made into a frame whose HTML is not in
 *  memory (an element id stamped in, a token renamed in its source), filed as
 *  `adoptAnnotation` files one in memory: sign-off and author stand, no version, no activity
 *  line; the room is told its fields. */
export function adoptUnloadedAnnotation(
  frameId: string,
  updatedAt: number,
  actor: Actor,
  sameContent?: boolean,
): Frame | undefined {
  const adopted = { updatedAt }
  const frame = store.updateFrame(frameId, {}, actor.name, { annotation: true, adopted, sameContent })
  if (!frame) return undefined
  broadcast(frame.canvasId, { type: 'frame:updated', frame: frameMeta(frame) as Frame, actor })
  /* its row is written without HTML, so its asset refs are worked out from the HTML read back */
  afterCommit(() => noteRefsUnknown(frame))
  return frame
}
