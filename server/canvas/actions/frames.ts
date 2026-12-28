import { frameStatusesOf } from '../../workspaces/workspaces.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import type { PreparedHtml } from '../../../shared/framePipeline.ts'
import { warmHostedIcons } from '../../assets/iconProxy.ts'
import { afterCommit, atomic } from '../../db/writes/journal.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import { store } from '../store.ts'
import * as thumbs from '../../render/thumbs.ts'
import type { StackWrite } from '../../../shared/frameStack.ts'
import {
  DEFAULT_FRAME_STATUSES,
  findFrameStatus,
  frameStatusOf,
  isApproved,
  isReopened,
  isSignOff,
  statusRecord,
  statusView,
  type FrameStatus,
  type FrameStatusView,
} from '../../../shared/frameStatuses.ts'
import { repairEscapedHtml } from '../../../shared/escapedHtml.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'
import { frameMeta, loadedHtmlLength, unloadHtml } from '../frames/frameHtml.ts'
import { WORKER_THRESHOLD } from '../frames/frameThread.ts'
import { keepFrameMap } from '../frames/frameMaps.ts'
import { authorOf, noteMadeBy } from '../frames/contentVersion.ts'
import { typistIn } from '../frames/frameInUse.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { broadcast, emitEvent, logActivity, resolveActor, touch } from './effects.ts'
import { priorState, planHtmlChange, noteHtmlChange, startFrameHistory, forgetFrameHistory } from './versions.ts'
import { recordFrameWork, type FrameWork } from './tasks.ts'
import {
  memoryStreams,
  frameForViewers,
  sharedSpan,
  startReveal,
  finishReveal,
  isFrameStreaming,
  rewindReveal,
} from './playback.ts'
import { forgetStamps } from './annotations.ts'
import { releaseMains, takeComponentIssues, prepareWrite, recordPrepared, assignComponentIssues } from './components.ts'
import { propagateFromFrameWrite } from './propagation.ts'
import { finishStream } from './streams.ts'

/** An edit prepared ahead, on a worker or from what it changes, to be committed as it stands. */
export interface PreparedEdit {
  prepared: PreparedHtml
  /** definitions the preparation wrote, in order */
  saved: ComponentDef[]
  /** the document, when it shows icons Doop serves its copies of */
  icons?: string
}

/** File what the preparation of an edit found and wrote, just before the edit itself. */
export function takePrepared(canvasId: string, frameId: string, by: string, { prepared, saved, icons }: PreparedEdit) {
  for (const def of saved) store.saveComponent(canvasId, def)
  if (icons) warmHostedIcons(icons)
  recordPrepared(canvasId, frameId, by, prepared)
  return prepared
}

export const createFrame = atomic(function createFrame(
  canvasId: string,
  input: {
    /** the id the frame is made under, where the caller minted one (a component command's) */
    id?: string
    name: string
    pageId?: string
    x?: number
    y?: number
    width?: number
    height?: number
    html?: string
    demo?: boolean
    hidden?: boolean
    locked?: boolean
    z?: number
    rotation?: number
  },
  actor: Actor,
  opts: {
    /** canvas-actors: the frame as its actor committed it, prepared there; filed here as made
     *  (server/canvas/actor/actorHost.ts, the feeder of an actor canvas) */
    adopted?: Frame
    /** canvas-actors: the actor could not give its document: made without HTML in memory
     *  (read with its page), and the room told its fields alone, never a blank design */
    unloaded?: boolean
    /** canvas-actors: one frame of a page copy, whose one activity line is the page's */
    copied?: boolean
    /** its document, prepared on a worker and checked immediately before this call */
    preparedEdit?: PreparedEdit
  } = {},
): Frame | undefined {
  if (opts.preparedEdit) {
    input = { ...input, html: takePrepared(canvasId, '', actor.name, opts.preparedEdit).html }
  } else if (input.html !== undefined && !opts.adopted) {
    /* no id yet: a main marker arriving in a new frame is a copy of that main */
    const prepared = prepareWrite(canvasId, '', repairEscapedHtml(input.html), '', actor.name, [], {
      refuseUnclosed: actor.kind === 'agent',
    })
    input = { ...input, html: prepared.html }
  }
  const frame = opts.adopted ? store.adoptFrame(canvasId, opts.adopted) : store.createFrame(canvasId, input, actor.name)
  if (!frame) return undefined
  noteMadeBy(frame, actor)
  const reveal = actor.kind === 'agent' && !opts.unloaded && !opts.copied && frame.html.length > 0
  recordFrameWork(frame, actor, reveal ? 'Designing' : undefined)
  if (opts.adopted && opts.unloaded) {
    unloadHtml(frame)
    takeComponentIssues('')
    startFrameHistory(frame, actor)
    broadcast(canvasId, { type: 'frame:created', frame: frameMeta(frame) as Frame, actor })
    if (!opts.copied) logActivity(canvasId, actor, `created frame “${frame.name}”`, frame.id)
    emitEvent(canvasId, { type: 'frame.created', frame: frameMeta(frame) as Frame, actor })
    return frame
  }
  assignComponentIssues(frame.id)
  startFrameHistory(frame, actor)
  if (opts.copied) {
    /* a copy is shown whole at once, whoever made it, and said by its page's line. A large one goes
       without its HTML, as from this server's own copies: its page is read when it is shown */
    const sent = loadedHtmlLength(frame) < WORKER_THRESHOLD ? frame : (frameMeta(frame) as Frame)
    broadcast(canvasId, { type: 'frame:created', frame: sent, actor })
    emitEvent(canvasId, { type: 'frame.created', frame, actor })
    return frame
  }
  if (reveal) {
    /* agent one-shot creation still plays back as a reveal */
    broadcast(canvasId, { type: 'frame:created', frame: { ...frame, html: '' }, actor })
    startReveal(frame, actor, 0)
  } else {
    broadcast(canvasId, { type: 'frame:created', frame, actor })
  }
  logActivity(canvasId, actor, `created frame “${frame.name}”`, frame.id)
  emitEvent(canvasId, { type: 'frame.created', frame, actor })
  return frame
})

/** Whether this design write is refused, rather than saved with a note, when it leaves a
 *  `<doop-use>` open: an agent's whole write. A frame mid-stream holds its stream's waiting tags:
 *  the streaming agent's own edit of it is not whole (its next chunks close them), another
 *  agent's is refused outright unless it replaces the design (set_frame_html). */
export function refusesUnclosed(frameId: string, actor: Actor, replace: boolean): boolean {
  if (actor.kind !== 'agent') return false
  const stream = memoryStreams.stream(frameId)
  if (!stream || replace) return true
  if (stream.actor.name === actor.name) return false
  throw new WriteRefusedError(
    `Refused, nothing was written: ${stream.actor.name} is streaming this frame. Wait for its stream to finish, or replace the whole design with set_frame_html.`,
  )
}

/** `replace` marks a deliberate whole-document write (set_frame_html): it
 *  always opens a history burst, even when the new document keeps most of
 *  the old one's wrapper — only the reveal-or-morph choice stays similarity
 *  based. Without it a write is judged by how much it changed. */
export const updateFrame = atomic(function updateFrame(
  frameId: string,
  /* `approval` only with `adopted`: sign-off as the canvas's actor committed it */
  patch: Partial<
    Pick<
      Frame,
      'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z' | 'rotation' | 'approval'
    >
  >,
  actor: Actor,
  opts: {
    replace?: boolean
    /** its HTML, prepared ahead and checked immediately before this call */
    preparedEdit?: PreparedEdit
    /** An actor commit, or a server property edit with its row and history already stored. */
    adopted?: { updatedAt: number; stored?: boolean; property?: boolean }
    /** the commit left the HTML alone (server/canvas/frames/contentVersion.ts) */
    sameContent?: boolean
  } = {},
): Frame | undefined {
  const before = store.getFrame(frameId)
  if (!before) return undefined
  const prevHtml = before.html
  let changedComponents: ComponentDef[] = []
  let map: FrameMap | undefined
  if (opts.preparedEdit) {
    const prepared = takePrepared(before.canvasId, frameId, actor.name, opts.preparedEdit)
    patch = { ...patch, html: prepared.html }
    changedComponents = prepared.changed
    map = prepared.map
  } else if (patch.html !== undefined && !opts.adopted) {
    const prepared = prepareWrite(before.canvasId, frameId, repairEscapedHtml(patch.html), prevHtml, actor.name, [], {
      refuseUnclosed: refusesUnclosed(frameId, actor, opts.replace === true),
    })
    patch = { ...patch, html: prepared.html }
    changedComponents = prepared.changed
    map = prepared.map
  }
  const prevName = before.name
  const prevHidden = !!before.hidden
  const prevLocked = !!before.locked
  const prior = { ...priorState(before), html: prevHtml }
  const { adopted, sameContent } = opts
  const frame = store.updateFrame(frameId, patch, actor.name, { adopted, sameContent, author: authorOf(actor) })
  if (!frame) return undefined
  if (map) keepFrameMap(frame, map)

  const htmlChanged = patch.html !== undefined && patch.html !== prevHtml
  const { prefix, shared } = htmlChanged ? sharedSpan(prevHtml, frame.html) : { prefix: 0, shared: 0 }
  /* mostly-unchanged replace (small tweak): the client morphs the live DOM
     in place, so a reveal would only add churn — and the design history
     files one version per burst of tweaks, not one per keystroke */
  const smallTweak = htmlChanged && shared >= frame.html.length * 0.5 && shared >= prevHtml.length * 0.5
  if (htmlChanged && !opts.adopted?.stored) {
    if (opts.adopted?.property) planHtmlChange(prior, actor, 'replace').publish()
    else noteHtmlChange(prior, actor, smallTweak && !opts.replace ? 'tweak' : 'replace')
  }
  let work: FrameWork | undefined
  if (htmlChanged && actor.kind === 'agent') {
    finishStream(frameId, false) /* a full replace ends an open append stream */
    if (rewindReveal(frame, () => prefix, actor)) {
      work = 'continue'
    } else if (smallTweak || opts.adopted?.property) {
      // A targeted reset or swap can change most of a small frame. Publish
      // its committed view atomically. Starting a reveal would block the
      // next guarded command until playback finishes.
      broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
      logActivity(frame.canvasId, actor, `tweaked the design of “${frame.name}”`, frame.id)
      work = 'Tweaking'
    } else {
      /* no text can stay open in a frame that is played back */
      if (typistIn(frame) === undefined) startReveal(frame, actor, prefix)
      else broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
      logActivity(frame.canvasId, actor, `updated the design of “${frame.name}”`, frame.id)
      work = 'Redesigning'
    }
  } else {
    if (htmlChanged) {
      /* a human takes over: cancel any live stream or playback */
      finishStream(frameId, false)
      finishReveal(frameId)
    }
    broadcast(frame.canvasId, { type: 'frame:updated', frame: htmlChanged ? frame : frameForViewers(frame), actor })
    if (htmlChanged) {
      logActivity(frame.canvasId, actor, `updated the design of “${frame.name}”`, frame.id)
    } else if (patch.name !== undefined && patch.name !== prevName) {
      logActivity(frame.canvasId, actor, `renamed “${prevName}” to “${frame.name}”`, frame.id)
    } else if (patch.hidden !== undefined && !!patch.hidden !== prevHidden) {
      logActivity(frame.canvasId, actor, `${frame.hidden ? 'hid' : 'showed'} frame “${frame.name}”`, frame.id)
    }
  }
  recordFrameWork(frame, actor, work)
  /* a lock change is its own line, whatever else the same update carried */
  if (patch.locked !== undefined && !!patch.locked !== prevLocked) {
    logActivity(frame.canvasId, actor, `${frame.locked ? 'locked' : 'unlocked'} “${frame.name}”`, frame.id)
  }

  if (changedComponents.length) propagateFromFrameWrite(frame.canvasId, changedComponents, actor, frameId)
  return frame
})

/** Several frames' places in the stack at once (the Layers panel renumbering
 *  a page, or undoing that): every frame is checked before any is written,
 *  so the order changes whole or not at all. Undefined when a frame is
 *  gone or on another canvas. Not a design edit: no activity line. */
export const restackFrames = atomic(function restackFrames(
  canvasId: string,
  writes: StackWrite[],
  actor: Actor,
): Frame[] | undefined {
  if (writes.some((w) => store.getFrame(w.id)?.canvasId !== canvasId)) return undefined
  const frames = writes.map((w) => store.updateFrame(w.id, { z: w.z }, actor.name)!)
  for (const frame of frames) broadcast(canvasId, { type: 'frame:updated', frame: frameForViewers(frame), actor })
  touch(canvasId, actor, frames[0]?.id)
  return frames
})

/** The statuses a frame's canvas offers: its workspace's, or the defaults. */
export function frameStatusesFor(canvasId: string): FrameStatus[] {
  return frameStatusesOf(store.getCanvas(canvasId)?.workspaceId)
}

/** A frame's status as agents read it (shared/frameStatuses.ts statusView),
 *  against its canvas's statuses; the defaults for a frame not on a canvas. */
export function frameStatusView(frame: { canvasId?: string; approval?: Frame['approval'] }): FrameStatusView {
  return statusView(frame.approval, frame.canvasId ? frameStatusesFor(frame.canvasId) : DEFAULT_FRAME_STATUSES)
}

/** Set a frame's status (shared/frameStatuses.ts). A status is a human call,
 *  separate from ordinary frame editing; entering a signed-off category
 *  (approved, done) is a sign-off of the version the person saw. An agent may
 *  set it for the person it works for: the status stays theirs (`approvedBy`),
 *  with the agent recorded as `approvedVia` and as the actor of the broadcast
 *  and activity line. The first draft status clears the record. */
export const setFrameStatus = atomic(function setFrameStatus(
  frameId: string,
  status: FrameStatus,
  user: { id: string; name: string },
  agent?: Actor,
  adopted?: { approval: Frame['approval']; updatedAt: number },
): Frame | undefined {
  const current = store.getFrame(frameId)
  if (!current) return undefined
  const statuses = frameStatusesFor(current.canvasId)
  const before = frameStatusOf(current.approval, statuses)
  if (!adopted && before.id === status.id && !isReopened(current.approval)) return current
  const actor = agent ?? resolveActor({ name: user.name, kind: 'user' })
  const approval = adopted
    ? (adopted.approval ?? null)
    : statusRecord(status, statuses, {
        user,
        agentName: agent?.name,
        at: Math.max(Date.now(), current.updatedAt + 1),
        frameUpdatedAt: current.updatedAt,
      })
  const frame = store.updateFrame(
    frameId,
    { approval },
    actor.name,
    adopted ? { adopted: { updatedAt: adopted.updatedAt }, sameContent: true } : {},
  )!
  broadcast(frame.canvasId, { type: 'frame:updated', frame: frameForViewers(frame), actor })
  logActivity(
    frame.canvasId,
    actor,
    `moved “${frame.name}” to ${status.name}${agent ? ` for ${user.name}` : ''}`,
    frameId,
  )
  return frame
})

/** Sign a frame off (the workspace's first approved status) or move it back to
 *  its first draft status: the pre-statuses toggle. */
export function setFrameApproval(
  frameId: string,
  ready: boolean,
  user: { id: string; name: string },
  agent?: Actor,
): Frame | undefined {
  const current = store.getFrame(frameId)
  if (!current) return undefined
  if (ready && isApproved(current.approval)) return current
  const status = findFrameStatus(frameStatusesFor(current.canvasId), ready ? 'approved' : 'draft')!
  return setFrameStatus(frameId, status, user, agent)
}

/** An agent's status request, shared by the MCP tool and the resident agent:
 *  `status` names one the way findFrameStatus reads it (a name, an id, a
 *  category, or the legacy ready_for_dev / draft). */
export function agentSetFrameApproval(
  frameId: string,
  status: string,
  user: { id: string; name: string },
  agent: Actor,
): { ok: true; frame: Frame; status: FrameStatus } | { ok: false; error: string } {
  const current = store.getFrame(frameId)
  if (!current) return { ok: false, error: `no frame with id ${frameId}` }
  const statuses = frameStatusesFor(current.canvasId)
  const target = findFrameStatus(statuses, status)
  if (!target)
    return {
      ok: false,
      error: `no status called “${status}” on this canvas; its statuses are ${statuses.map((s) => `“${s.name}” (${s.category})`).join(', ')}`,
    }
  if (isSignOff(target.category) && isFrameStreaming(frameId))
    return { ok: false, error: 'the design is still streaming — wait for it to finish before approving it' }
  const frame = setFrameStatus(frameId, target, user, agent)
  return frame ? { ok: true, frame, status: target } : { ok: false, error: `no frame with id ${frameId}` }
}

export const deleteFrame = atomic(function deleteFrame(
  frameId: string,
  actor: Actor,
  /** canvas-actors: deleted by the canvas's actor, which released the mains it held there
   *  (the definitions come with its answer, server/canvas/actor/actorHost.ts) */
  opts: { adopted?: boolean } = {},
): Frame | undefined {
  /* close any live stream or playback while the frame still exists,
     so their auto “Designing…” tasks end with it */
  finishStream(frameId, false)
  finishReveal(frameId)
  const frame = store.deleteFrame(frameId)
  if (!frame) return undefined
  forgetStamps(frameId)
  forgetFrameHistory(frameId)
  afterCommit(() => thumbs.purge(frameId))
  broadcast(frame.canvasId, { type: 'frame:deleted', frameId, actor })
  if (!opts.adopted) releaseMains(frame.canvasId, frameId, actor)
  logActivity(frame.canvasId, actor, `deleted frame “${frame.name}”`, frame.id)
  touch(frame.canvasId, actor, null)
  return frame
})
