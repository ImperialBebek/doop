import { findMentions, type Mentionable, type ResolvedMentions } from '../../../shared/personMentions.ts'
import { nanoid } from 'nanoid'
import { atomic, recordUndo, restOn, unattended } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { DEFAULT_ROLE_NAME, mentionedRole, mentionedRoles, mentionsFor } from '../../../shared/agents.ts'
import { canvasPages } from '../../../shared/pages.ts'
import { canEditComment, isCanvasComment, type CommentAnchorInput } from '../../../shared/comments.ts'
import type { ActorKind, ElementComment, Frame } from '../../../shared/types.ts'
import { broadcast, stored, emitEvent, kickResident, edit, logActivity, resolveActor } from './effects.ts'
import { captureDecision } from './memory.ts'
import { canvasRoster, addressee } from './routing.ts'
import {
  loadComments,
  locateComment,
  loadedComments,
  loadedComment,
  prependComment,
  commentLists,
  requireComments,
} from './commentLog.ts'
import { type CommentAnchor, type FrameAnchorInput, frameAnchor, anchorFields } from './annotations.ts'

export async function addElementComment(
  frameId: string,
  input: FrameAnchorInput & { text: string; mentions?: ResolvedMentions },
  from: string,
  fromUserId?: string,
): Promise<ElementComment | undefined> {
  const frame = store.getFrame(frameId)
  if (!frame || !input.text.trim()) return undefined
  await loadComments(frame.canvasId)
  const anchor = await frameAnchor(frame, input, from)
  /* a frame deleted while its element was being stamped takes no comment */
  if (!store.getFrame(frameId)) return undefined
  return postComment(frame.canvasId, anchor, input.text, from, fromUserId, 'user', undefined, input.mentions)
}

/** Re-pin a thread where its root pin was dropped: on an element, on a
 *  frame as a whole or on the canvas, on any frame of the same canvas. The
 *  root and its replies move together, since replies inherit the anchor.
 *  Undefined when the comment, the frame or the page is not there. */
export const moveComment = atomic(async function moveComment(
  commentId: string,
  input: CommentAnchorInput,
  by: string,
): Promise<ElementComment | undefined> {
  const found = await locateComment(commentId)
  if (!found) return undefined
  const root = found.parentId ? loadedComment(found.parentId) : found
  if (!root) return undefined
  const canvas = store.getCanvas(root.canvasId)
  if (!canvas) return undefined
  let anchor: CommentAnchor
  if ('frameId' in input) {
    const frame = store.getFrame(input.frameId)
    if (!frame || frame.canvasId !== root.canvasId) return undefined
    anchor = await frameAnchor(frame, input, by)
    if (!store.getFrame(frame.id)) return undefined
  } else {
    if (!canvasPages(canvas).some((page) => page.id === input.pageId)) return undefined
    anchor = { pageId: input.pageId, x: input.x, y: input.y }
  }
  const fields = anchorFields(anchor)
  const list = loadedComments(root.canvasId)
  let moved = root
  list.forEach((c, i) => {
    if (c.id !== root.id && c.parentId !== root.id) return
    const {
      frameId: _frameId,
      elementId: _elementId,
      elementOrigin: _elementOrigin,
      pageId: _pageId,
      x: _x,
      y: _y,
      ...rest
    } = c
    const next: ElementComment = { ...rest, ...fields }
    list[i] = next
    recordUndo(() => {
      const at = list.indexOf(next)
      if (at !== -1) list[at] = c
    })
    if (c.id === root.id) moved = next
    stored.saveComment(next)
    broadcast(root.canvasId, { type: 'comment', comment: next })
  })
  const frame = 'frame' in anchor ? anchor.frame : undefined
  logActivity(
    root.canvasId,
    resolveActor({ name: by, kind: 'user' }),
    frame ? `moved a comment to “${frame.name}”` : 'moved a comment onto the canvas',
    frame?.id,
  )
  return moved
})

/** Re-read after the route's access and people lookups. A move replaces the
 *  object, and another tab may have saved or resolved it in the meantime. */
export const editComment = atomic(function editComment(
  original: ElementComment,
  userId: string,
  text: string,
  expectedEditedAt: number | undefined,
  people: readonly Mentionable[],
): ElementComment | 'conflict' | 'mentions_changed' {
  const c = loadedComments(original.canvasId).find((item) => item.id === original.id)
  if (!c || !canEditComment(c, userId) || c.editedAt !== expectedEditedAt) return 'conflict'
  if (text === c.text) return c
  if (c.text.includes('@') || text.includes('@')) {
    /* Compare the written names, including repetitions. The picker ids used
       to disambiguate names when posting are never stored or re-sent. */
    const roster = canvasRoster(c.canvasId)
    const names = [...people, ...roster.flatMap((role) => mentionsFor(role).map((name) => ({ id: role.id, name })))]
    /* The agent matcher also accepts spellings like @@doop. */
    const mentions = (body: string) => [
      ...findMentions(body, names).map((m) => m.person.name),
      ...mentionedRoles(body, roster).map((role) => role.id),
    ]
    const before = mentions(c.text)
    const after = mentions(text)
    if (before.length !== after.length || before.some((name, i) => name !== after[i])) return 'mentions_changed'
  }
  edit(c).text = text
  c.editedAt = Math.max(Date.now(), (c.editedAt ?? c.at) + 1)
  stored.saveComment(c)
  broadcast(c.canvasId, { type: 'comment', comment: c })
  return c
})

/** A comment pinned to a point on the canvas (world coordinates on one of
 *  its pages) rather than to an element — a note about the layout, a gap
 *  between frames, or a spot where something should go. */
export async function addCanvasComment(
  canvasId: string,
  input: { pageId: string; x: number; y: number; text: string; mentions?: ResolvedMentions },
  from: string,
  fromUserId?: string,
): Promise<ElementComment | undefined> {
  await loadComments(canvasId)
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !canvasPages(canvas).some((page) => page.id === input.pageId)) return undefined
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) return undefined
  return postComment(
    canvasId,
    { pageId: input.pageId, x: input.x, y: input.y },
    input.text,
    from,
    fromUserId,
    'user',
    undefined,
    input.mentions,
  )
}

/** Reply inside a thread: the reply inherits the root comment's anchor (its
 *  element, or its point on the canvas) so an @mention in it gives the agent
 *  the same anchor the conversation is about. */
export function replyToComment(
  commentId: string,
  text: string,
  from: string,
  fromUserId?: string,
  kind: ActorKind = 'user',
  mentions?: ResolvedMentions,
): Promise<ElementComment | undefined> {
  return unattended(async () => {
    await locateComment(commentId)
    /* checked and posted with nothing in between: a resolve cannot close the thread meanwhile */
    const open = openLoadedThread(commentId)
    if (!open) return undefined
    const anchor = replyAnchor(open)
    if (!anchor) return undefined
    return postComment(open.root.canvasId, anchor, text, from, fromUserId, kind, open.root.id, mentions)
  })
}

function replyAnchor({ root, frame }: { root: ElementComment; frame?: Frame }): CommentAnchor | undefined {
  if (frame) {
    const point = root.x !== undefined && root.y !== undefined ? { point: { x: root.x, y: root.y } } : {}
    return {
      frame,
      ...(root.elementId ? { elementId: root.elementId } : {}),
      snippet: root.snippet,
      ...point,
      ...(root.elementOrigin ? { elementOrigin: root.elementOrigin } : {}),
    }
  }
  return isCanvasComment(root) ? { pageId: root.pageId, x: root.x, y: root.y } : undefined
}

/** The root a reply to this comment would land under, with its frame when
 *  it is an element comment (a canvas comment has none), or undefined when
 *  the thread is resolved or its frame is gone — checked before any metering
 *  so a rejected reply never costs a resident task. */
export async function openThread(commentId: string): Promise<{ root: ElementComment; frame?: Frame } | undefined> {
  await locateComment(commentId)
  return openLoadedThread(commentId)
}

function openLoadedThread(commentId: string): { root: ElementComment; frame?: Frame } | undefined {
  const parent = loadedComment(commentId)
  if (!parent) return undefined
  const root = parent.parentId ? loadedComment(parent.parentId) : parent
  if (!root || root.resolvedAt) return undefined
  if (isCanvasComment(root)) return { root }
  const frame = root.frameId ? store.getFrame(root.frameId) : undefined
  if (!frame) return undefined
  return { root, frame }
}

const postComment = atomic(function postComment(
  canvasId: string,
  anchor: CommentAnchor,
  text: string,
  from: string,
  fromUserId?: string,
  kind: ActorKind = 'user',
  parentId?: string,
  /** the people the text @mentions, read by the caller (server/canvas/canvasPeople.ts) */
  mentions?: ResolvedMentions,
): ElementComment | undefined {
  const clean = text.trim()
  if (!clean) return undefined
  /* @Doop, @brand, @a11y… — whichever resident agent is mentioned picks it
     up; a person's name (`@Brand Smith`) is not an agent's */
  const mentioned = mentionedRole(mentions?.roleText ?? clean, canvasRoster(canvasId))
  const list = requireComments(canvasId)
  /* strictly increasing per canvas: thread order is reconstructed from `at`
     after a restart, so two messages must never share a timestamp */
  const at = Math.max(Date.now(), (list[0]?.at ?? 0) + 1)
  const frame = 'frame' in anchor ? anchor.frame : undefined
  const comment: ElementComment = {
    id: nanoid(8),
    canvasId,
    ...anchorFields(anchor),
    from,
    ...(fromUserId ? { fromUserId } : {}),
    authorKind: kind,
    text: clean,
    at,
    ...(mentioned ? { forAgent: true, targetAgent: mentioned.name } : {}),
    ...(parentId ? { parentId } : {}),
  }
  prependComment(canvasId, comment)
  stored.saveComment(comment)
  broadcast(canvasId, { type: 'comment', comment })
  const excerpt = clean.length > 80 ? clean.slice(0, 77) + '…' : clean
  const where = frame ? `in “${frame.name}”` : 'on the canvas'
  logActivity(
    canvasId,
    resolveActor({ name: from, kind }),
    parentId
      ? `replied to a comment ${where}: “${excerpt}”`
      : frame
        ? `commented on an element in “${frame.name}”: “${excerpt}”`
        : `commented on the canvas: “${excerpt}”`,
    frame?.id,
  )
  if (comment.forAgent) {
    /* @Doop mention: the resident agent picks it up instantly (no-op without
       an API key). Dynamic import: resident depends on this module. */
    kickResident(canvasId)
  }
  emitEvent(canvasId, {
    type: parentId ? 'comment.replied' : 'comment.created',
    comment,
    frame,
    actorKind: kind,
    ...(mentions?.ids.length ? { mentions: mentions.ids } : {}),
  })
  return comment
})

/** The whole conversation a comment belongs to, oldest first. */
export function commentThread(comment: ElementComment): ElementComment[] {
  const rootId = comment.parentId ?? comment.id
  /* the log is newest-first; reverse before the (stable) sort so replies
     posted within the same millisecond keep their arrival order */
  return [...loadedComments(comment.canvasId)]
    .reverse()
    .filter((c) => c.id === rootId || c.parentId === rootId)
    .sort((a, b) => a.at - b.at)
}

/** Open comments @mentioning this agent, claimed by it. */
/** A comment carries no pick, so it is claimed only by a run on the
 *  Settings default (`runner` '' or unset). */
export async function takeAgentCommentsFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): Promise<ElementComment[]> {
  return runner ? [] : unattended(async () => claimComments(canvasId, agentName, payer))
}

function claimComments(canvasId: string, agentName: string, payer?: string): ElementComment[] {
  const roster = canvasRoster(canvasId)
  const pending = loadedComments(canvasId).filter(
    (c) =>
      c.forAgent &&
      !c.claimedBy &&
      !c.failedAt &&
      !c.resolvedAt &&
      (addressee(c.targetAgent, roster) ?? DEFAULT_ROLE_NAME) === agentName &&
      (payer === undefined || (c.fromUserId ?? '') === payer),
  )
  for (const c of pending) {
    edit(c).claimedBy = agentName
    c.claimedAt = Date.now()
    stored.saveComment(c)
    broadcast(canvasId, { type: 'comment', comment: c }) // pins flip to "Doop is on it"
  }
  return pending
}

/** A comment about to be changed, its canvas opened and its comments read first when they are not
 *  in memory. What it is already may be somebody's change that is not stored yet. */
async function commentToChange(commentId: string): Promise<ElementComment | undefined> {
  const comment = await locateComment(commentId)
  if (comment) restOn(comment.canvasId)
  return comment
}

/** `commentToChange`, if it is still open. */
async function openComment(commentId: string): Promise<ElementComment | undefined> {
  const comment = await commentToChange(commentId)
  return comment?.resolvedAt ? undefined : comment
}

export const failComment = (commentId: string, reason: string) =>
  unattended(async () => {
    const comment = await openComment(commentId)
    if (!comment) return undefined
    edit(comment).failedAt = Date.now()
    comment.failureReason = reason
    stored.saveComment(comment)
    broadcast(comment.canvasId, { type: 'comment', comment })
    return comment
  })

export const retryComment = (commentId: string, by: string) =>
  unattended(async () => {
    const comment = await openComment(commentId)
    if (!comment?.failedAt) return comment
    edit(comment)
    delete comment.claimedBy
    delete comment.claimedAt
    delete comment.failedAt
    delete comment.failureReason
    stored.saveComment(comment)
    broadcast(comment.canvasId, { type: 'comment', comment })
    logActivity(comment.canvasId, resolveActor({ name: by, kind: 'user' }), 'retried a comment', comment.frameId)
    kickResident(comment.canvasId)
    return comment
  })

/**
 * The agent answered a request with a question: the request is handed back
 * to the person as an ordinary open thread (no claim, no agent status), so
 * their answer — an @mention reply — queues fresh work with the whole
 * conversation, and nothing is resolved behind their back.
 */
export const handBackComment = (commentId: string, by: string) =>
  unattended(async () => {
    const comment = await openComment(commentId)
    if (!comment) return undefined
    edit(comment)
    delete comment.claimedBy
    delete comment.claimedAt
    delete comment.failedAt
    delete comment.failureReason
    delete comment.forAgent
    delete comment.targetAgent
    stored.saveComment(comment)
    broadcast(comment.canvasId, { type: 'comment', comment })
    const actor = resolveActor({ name: by, kind: 'agent' })
    logActivity(comment.canvasId, actor, 'asked a question in a comment', comment.frameId)
    return comment
  })

export const resolveComment = (commentId: string, by: string) =>
  unattended(async () => {
    await commentToChange(commentId)
    return resolveLoadedComment(commentId, by)
  })

const resolveLoadedComment = atomic(function resolveComment(commentId: string, by: string): ElementComment | undefined {
  for (const [canvasId, list] of commentLists()) {
    const c = list.find((x) => x.id === commentId)
    if (!c) continue
    if (c.resolvedAt) return c
    /* resolving the root closes its whole thread: an open reply under a
       resolved pin would be invisible yet still queued for an agent */
    const closing = c.parentId ? [c] : list.filter((x) => x.id === c.id || (x.parentId === c.id && !x.resolvedAt))
    for (const item of closing) {
      edit(item).resolvedBy = by
      item.resolvedAt = Date.now()
      stored.saveComment(item)
      broadcast(canvasId, { type: 'comment', comment: item })
      /* a resolved @agent comment was an instruction that got carried out —
         capture it as a decision (plain human-to-human notes are not) */
      if (item.forAgent) {
        captureDecision(canvasId, {
          text: item.text,
          source: 'comment',
          frameId: item.frameId,
          from: item.from,
          agentName: item.claimedBy ?? (by !== item.from ? by : undefined),
        })
      }
    }
    emitEvent(canvasId, {
      type: 'comment.resolved',
      comment: c,
      frame: c.frameId ? store.getFrame(c.frameId) : undefined,
      by,
    })
    return c
  }
  return undefined
})
