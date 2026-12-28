import { findMentions, type Mentionable, type ResolvedMentions } from '../../../shared/personMentions.ts'
import { nanoid } from 'nanoid'
import { atomic, detached, stand, unattended } from '../../db/writes/journal.ts'
import { mustSave } from '../../db/writes/notSaved.ts'
import * as persist from '../../db/persist.ts'
import { store } from '../store.ts'
import { DEFAULT_ROLE_NAME, mentionedRole, mentionedRoles, mentionsFor } from '../../../shared/agents.ts'
import { canvasPages } from '../../../shared/pages.ts'
import { isCanvasComment, type CommentAnchorInput, type CommentPlace } from '../../../shared/comments.ts'
import type { ActorKind, ElementComment, Frame } from '../../../shared/types.ts'
import { broadcast, emitEvent, kickResident, logActivity, resolveActor } from './effects.ts'
import { captureDecision } from './memory.ts'
import { canvasRoster, addressee } from './routing.ts'
import { type CommentAnchor, type FrameAnchorInput, frameAnchor, anchorFields } from './annotations.ts'

/* Comments: pinned to an element inside a frame, to a frame, or to a point on the canvas. One that @mentions an agent
   (@Doop) is work for it; the rest are notes for the people in the room. Nothing of them is in memory: they are read
   from Postgres each time (`persist.readComment`, `readComments`, `readThread`). */

/** Store a change of comments at once and tell the room. What else the operation stores (its line of activity, a
 *  decision) goes after it, and no longer undoes it. */
async function change(write: () => Promise<ElementComment[]>): Promise<ElementComment[]> {
  stand()
  const changed = await mustSave('comments', write())
  detached(() => {
    for (const comment of changed) broadcast(comment.canvasId, { type: 'comment', comment })
  })
  return changed
}

export async function addElementComment(
  frameId: string,
  input: FrameAnchorInput & { text: string; mentions?: ResolvedMentions },
  from: string,
  fromUserId?: string,
): Promise<ElementComment | undefined> {
  const frame = store.getFrame(frameId)
  if (!frame || !input.text.trim()) return undefined
  const anchor = await frameAnchor(frame, input, from)
  /* a frame deleted while its element was being stamped takes no comment */
  if (!store.getFrame(frameId)) return undefined
  return postComment(frame.canvasId, anchorFields(anchor), input.text, from, fromUserId, 'user', input.mentions)
}

/** Re-pin a thread where its root pin was dropped: on an element, on a
 *  frame as a whole or on the canvas, on any frame of the same canvas. The
 *  root and its replies move together, since replies inherit the anchor.
 *  Undefined when the comment, the frame or the page is not there. */
export async function moveComment(
  commentId: string,
  input: CommentAnchorInput,
  by: string,
): Promise<ElementComment | undefined> {
  const root = await rootOf(commentId)
  const canvas = root && store.getCanvas(root.canvasId)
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
  const moved = await change(() => persist.moveThread(root, anchorFields(anchor)))
  const frame = 'frame' in anchor ? anchor.frame : undefined
  logActivity(
    root.canvasId,
    resolveActor({ name: by, kind: 'user' }),
    frame ? `moved a comment to “${frame.name}”` : 'moved a comment onto the canvas',
    frame?.id,
  )
  return moved.find((comment) => comment.id === root.id)
}

async function rootOf(commentId: string): Promise<ElementComment | undefined> {
  const comment = await persist.readComment(commentId)
  return comment?.parentId ? persist.readComment(comment.parentId) : comment
}

/** Reword a comment its author may edit (`canEditComment`), as it was read. Another tab may have saved or resolved it
 *  since: that is a conflict. */
export async function editComment(
  c: ElementComment,
  text: string,
  expectedEditedAt: number | undefined,
  people: readonly Mentionable[],
): Promise<ElementComment | 'conflict' | 'mentions_changed'> {
  if (c.editedAt !== expectedEditedAt) return 'conflict'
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
  const [edited] = await change(() => persist.rewordComment(c, text))
  return edited ?? 'conflict'
}

/** A comment pinned to a point on the canvas (world coordinates on one of
 *  its pages) rather than to an element — a note about the layout, a gap
 *  between frames, or a spot where something should go. */
export async function addCanvasComment(
  canvasId: string,
  input: { pageId: string; x: number; y: number; text: string; mentions?: ResolvedMentions },
  from: string,
  fromUserId?: string,
): Promise<ElementComment | undefined> {
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !canvasPages(canvas).some((page) => page.id === input.pageId)) return undefined
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) return undefined
  return postComment(
    canvasId,
    { snippet: '', pageId: input.pageId, x: input.x, y: input.y },
    input.text,
    from,
    fromUserId,
    'user',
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
    const open = await openThread(commentId)
    if (!open) return undefined
    /* its place is the thread's, as it is when the reply is stored */
    const place = { snippet: '', parentId: open.root.id }
    return postComment(open.root.canvasId, place, text, from, fromUserId, kind, mentions)
  })
}

/** The root a reply to this comment would land under, with its frame when
 *  it is an element comment (a canvas comment has none), or undefined when
 *  the thread is resolved or its frame is gone — checked before any metering
 *  so a rejected reply never costs a resident task. */
export async function openThread(commentId: string): Promise<{ root: ElementComment; frame?: Frame } | undefined> {
  const root = await rootOf(commentId)
  if (!root || root.resolvedAt) return undefined
  if (isCanvasComment(root)) return { root }
  const frame = root.frameId ? store.getFrame(root.frameId) : undefined
  if (!frame) return undefined
  return { root, frame }
}

/** Undefined when there is nothing to say, or the thread was resolved or the canvas deleted meanwhile. */
const postComment = atomic(async function postComment(
  canvasId: string,
  place: CommentPlace & Pick<ElementComment, 'parentId'>,
  text: string,
  from: string,
  fromUserId?: string,
  kind: ActorKind = 'user',
  /** the people the text @mentions, read by the caller (server/canvas/canvasPeople.ts) */
  mentions?: ResolvedMentions,
): Promise<ElementComment | undefined> {
  const clean = text.trim()
  if (!clean) return undefined
  /* @Doop, @brand, @a11y… — whichever resident agent is mentioned picks it
     up; a person's name (`@Brand Smith`) is not an agent's */
  const mentioned = mentionedRole(mentions?.roleText ?? clean, canvasRoster(canvasId))
  const posted: ElementComment = {
    id: nanoid(8),
    canvasId,
    ...place,
    from,
    ...(fromUserId ? { fromUserId } : {}),
    authorKind: kind,
    text: clean,
    at: Date.now(),
    ...(mentioned ? { forAgent: true, targetAgent: mentioned.name } : {}),
  }
  const [comment] = await change(() => persist.insertComment(posted))
  if (!comment) return undefined
  const { frameId, parentId } = comment
  const frame = frameId ? store.getFrame(frameId) : undefined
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

/** Open comments @mentioning this agent, claimed by it. A comment carries no
 *  pick, so it is claimed only by a run on the Settings default (`runner` ''
 *  or unset). */
export async function takeAgentCommentsFor(
  canvasId: string,
  agentName: string,
  payer?: string,
  runner?: string,
): Promise<ElementComment[]> {
  if (runner) return []
  return unattended(async () => {
    const roster = canvasRoster(canvasId)
    const waiting = (await persist.readWaitingComments(canvasId)).filter(
      (c) =>
        (addressee(c.targetAgent, roster) ?? DEFAULT_ROLE_NAME) === agentName &&
        (payer === undefined || (c.fromUserId ?? '') === payer),
    )
    if (!waiting.length) return []
    /* pins flip to "Doop is on it" */
    const claim = { claimedBy: agentName, claimedAt: Date.now() }
    const ids = waiting.map((c) => c.id)
    return change(() => persist.changeComments(ids, 'waiting', claim))
  })
}

/** Undefined for a comment that is resolved, as below. */
export const failComment = (commentId: string, reason: string) =>
  unattended(async () => {
    const failure = { failedAt: Date.now(), failureReason: reason }
    const [comment] = await change(() => persist.changeComments([commentId], 'open', failure))
    return comment
  })

const UNCLAIMED = { claimedBy: null, claimedAt: null, failedAt: null, failureReason: null }

export const retryComment = (commentId: string, by: string) =>
  unattended(async () => {
    const [comment] = await change(() => persist.changeComments([commentId], 'failed', UNCLAIMED))
    if (!comment) {
      const found = await persist.readComment(commentId)
      return found?.resolvedAt ? undefined : found
    }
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
    const theirs = { ...UNCLAIMED, forAgent: false, targetAgent: null }
    const [comment] = await change(() => persist.changeComments([commentId], 'open', theirs))
    if (!comment) return undefined
    const actor = resolveActor({ name: by, kind: 'agent' })
    logActivity(comment.canvasId, actor, 'asked a question in a comment', comment.frameId)
    return comment
  })

/** Resolving the root closes its whole thread: an open reply under a resolved
 *  pin would be invisible yet still queued for an agent. */
export const resolveComment = (commentId: string, by: string) =>
  unattended(async () => {
    const found = await persist.readComment(commentId)
    if (!found || found.resolvedAt) return found
    const { canvasId } = found
    const closed = await change(() => persist.resolveComments(found, by))
    const comment = closed.find((item) => item.id === commentId)
    /* somebody else was first */
    if (!comment) return persist.readComment(commentId)
    for (const item of closed) {
      /* a resolved @agent comment was an instruction that got carried out —
         capture it as a decision (plain human-to-human notes are not) */
      if (!item.forAgent) continue
      captureDecision(canvasId, {
        text: item.text,
        source: 'comment',
        frameId: item.frameId,
        from: item.from,
        agentName: item.claimedBy ?? (by !== item.from ? by : undefined),
      })
    }
    const frame = comment.frameId ? store.getFrame(comment.frameId) : undefined
    emitEvent(canvasId, { type: 'comment.resolved', comment, frame, by })
    return comment
  })
