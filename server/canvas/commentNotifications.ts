import { blockedAuthors, blockedRecipients } from '../workspaces/userBlocks.ts'
import * as actions from './actions.ts'
import { store } from './store.ts'
import { workspaceMemberIds } from '../workspaces/workspaceMembers.ts'
import { canAccessCanvas, durableHolders, readersOf } from '../workspaces/access.ts'
import { mailerConfigured, sendMail } from '../ops/mailer.ts'
import { mailableForComments, type Mailable } from '../accounts/notificationPrefs.ts'
import { commentLink, settingsLink } from '../lib/links.ts'
import type { CanvasEvent } from './events.ts'
import type { ActorKind, Canvas, ElementComment } from '../../shared/types.ts'

/**
 * Comment email: tells the people a canvas is shared with about comments and
 * replies they were not in the room to see. Listens to the canvas event bus
 * (server/canvas/events.ts), so REST and MCP comments both count.
 *
 * Who: the owner, invited members, the members of the canvas's workspace, and
 * everyone who already wrote in the thread — minus the person who just wrote,
 * and minus anyone who can no longer open the canvas by the time it sends.
 * An agent's reply is news to everyone, including the account whose key or
 * session ran the agent: that account did not type the words.
 *
 * When: not instantly. A review session is a burst of comments, so each
 * recipient's mail for a canvas is held for COALESCE_MS and sent as one
 * message. Held mail is in memory only — a restart during the window drops
 * it, which is acceptable for a courtesy email and keeps this state-free.
 *
 * Someone a comment @mentions is told at once instead (tellMentioned).
 *
 * Requires SMTP (server/ops/mailer.ts). Without it nothing is queued: an email
 * nobody receives is not worth logging on every comment.
 */

export const COALESCE_MS = 2 * 60_000

export interface PendingComment {
  comment: ElementComment
  /** the frame an element comment is on; a canvas comment has none */
  frameName?: string
  actorKind: ActorKind
}

interface Batch {
  userId: string
  canvasId: string
  items: PendingComment[]
  timer: ReturnType<typeof setTimeout>
}

const batches = new Map<string, Batch>() // `${userId}\n${canvasId}`

/** User ids a comment is news to: two access reads, whoever is asked about. */
export async function recipientsFor(canvas: Canvas, comment: ElementComment, actorKind: ActorKind): Promise<string[]> {
  /* the people it is shared with for good, as far as that still holds: the
     share link counts for nobody here, or one link at any level would mail a
     private folder's comments to the rest of its workspace */
  const durable = [canvas.ownerId, ...(canvas.memberIds ?? [])].filter((id): id is string => !!id)
  if (canvas.workspaceId) durable.push(...(await workspaceMemberIds(canvas.workspaceId)))
  /* share-link visitors leave no durable trace — the thread they wrote in is
     the only record that they care about it, and the link may still let them in */
  const writers = actions.commentThread(comment).flatMap((c) => (c.fromUserId ? [c.fromUserId] : []))
  const [holders, readers] = await Promise.all([
    durableHolders([...new Set(durable)], canvas, 'view'),
    readersOf([...new Set(writers)], canvas),
  ])
  const ids = new Set([...holders, ...readers])
  if (actorKind === 'user' && comment.fromUserId) ids.delete(comment.fromUserId)
  return [...ids]
}

export function onCanvasEvent(canvasId: string, event: CanvasEvent): void {
  if (event.type !== 'comment.created' && event.type !== 'comment.replied') return
  if (!mailerConfigured) return
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return
  const item: PendingComment = {
    comment: event.comment,
    ...(event.frame ? { frameName: event.frame.name } : {}),
    actorKind: event.actorKind,
  }
  /* someone the comment @mentions hears about it at once, on its own, and
     not again in the digest; the author's own mention tells nobody */
  const author = event.actorKind === 'user' ? event.comment.fromUserId : undefined
  const mentioned = (event.mentions ?? []).filter((id) => id !== author)
  const told = new Set(mentioned)
  recipientsFor(canvas, event.comment, event.actorKind)
    .then((recipients) => {
      for (const userId of recipients) if (!told.has(userId)) queue(userId, canvasId, item)
    })
    .catch((err: unknown) => console.error('[comments] could not tell who a comment is for', err))
  if (mentioned.length) void tellMentioned(canvasId, item, mentioned)
}

/** Email the people a comment @mentions (resolved when it was posted,
 *  server/canvas/canvasPeople.ts), each once. Someone who switched comment emails
 *  off, was banned or can no longer open the canvas is not written to. */
async function tellMentioned(canvasId: string, item: PendingComment, ids: string[]) {
  try {
    const people = await mailableForComments(ids)
    const blocked = await blockedRecipients(item.comment.fromUserId, ids)
    /* access is read after the lookup: it may have changed meanwhile */
    const canvas = store.canvasIfLoaded(canvasId) ?? (await store.open(canvasId))
    if (!canvas) return
    const readers = new Set(
      await readersOf(
        people.map((person) => person.id),
        canvas,
      ),
    )
    await Promise.all(
      people
        .filter((person) => readers.has(person.id) && !blocked.has(person.id))
        .map((person) =>
          sendMail(mentionEmail(person, canvas, item)).catch((err: unknown) => {
            console.error(`[comments] mention email to ${person.id} failed`, err)
          }),
        ),
    )
  } catch (err) {
    console.error(`[comments] could not read the people mentioned on ${canvasId}`, err)
  }
}

/** The email for one comment that names the person. */
function mentionEmail(
  person: Mailable,
  canvas: Pick<Canvas, 'id' | 'name'>,
  { comment, frameName }: PendingComment,
): { to: string; subject: string; text: string } {
  const where = frameName ? `in ${quote(frameName)}` : 'on the canvas'
  const text = comment.text.length > 600 ? `${comment.text.slice(0, 597)}…` : comment.text
  return {
    to: person.email,
    subject: `${comment.from} mentioned you on ${quote(canvas.name)}`,
    text: `Hi ${person.name || 'there'},\n\n${comment.from} mentioned you ${where}:\n\n  ${quote(text.replace(/\n/g, '\n  '))}\n\nReply in the thread:\n${commentLink(comment)}\n\n—\nYou get this because you collaborate on ${quote(canvas.name)}. Turn comment emails off under Settings → Your account: ${settingsLink('account')}\n`,
  }
}

function queue(userId: string, canvasId: string, item: PendingComment) {
  const key = `${userId}\n${canvasId}`
  let batch = batches.get(key)
  if (!batch) {
    const timer = setTimeout(() => void flush(key), COALESCE_MS)
    /* a pending courtesy email must not keep the process alive */
    timer.unref?.()
    batch = { userId, canvasId, items: [], timer }
    batches.set(key, batch)
  }
  batch.items.push(item)
}

async function flush(key: string) {
  const batch = batches.get(key)
  batches.delete(key)
  if (!batch) return
  try {
    /* the canvas may have been deleted, the person removed from it (or the
       share link turned off), banned or opted out during the window — all
       of which mean: send nothing. Access is checked here, not only when
       the batch opened, so a comment never reaches someone who could no
       longer open the canvas to read it. */
    const canvas = store.canvasIfLoaded(batch.canvasId) ?? (await store.open(batch.canvasId))
    if (!canvas || !(await canAccessCanvas(batch.userId, canvas))) return
    const [person] = await mailableForComments([batch.userId])
    if (!person) return
    const blocked = await blockedAuthors(batch.userId)
    const items = batch.items.filter(({ comment }) => !comment.fromUserId || !blocked.has(comment.fromUserId))
    if (!items.length) return
    /* A pin move replaces the object we queued. Use the latest wording
       even when the author edited after moving it. */
    for (const item of items) {
      const current = actions.commentThread(item.comment).find((c) => c.id === item.comment.id)
      if (current?.editedAt) item.comment = current
    }
    await sendMail(digest(person, canvas, items))
  } catch (err) {
    console.error(`[comments] notification email to ${batch.userId} failed`, err)
  }
}

const quote = (s: string) => `“${s}”`

/** One plain-text email for everything that landed on a canvas during the window. */
export function digest(
  person: Mailable,
  canvas: Pick<Canvas, 'id' | 'name'>,
  items: PendingComment[],
): { to: string; subject: string; text: string } {
  const authors = [...new Set(items.map((i) => i.comment.from))]
  const n = items.length
  const first = items[0]
  const subject =
    n === 1 && first
      ? `${first.comment.from} ${first.comment.parentId ? 'replied' : 'commented'} on ${quote(canvas.name)}`
      : authors.length === 1
        ? `${authors[0]} left ${n} comments on ${quote(canvas.name)}`
        : `${n} new comments on ${quote(canvas.name)}`
  const body = items
    .map(({ comment, frameName }) => {
      const verb = comment.parentId ? 'replied in' : 'commented on'
      const where = frameName ? quote(frameName) : 'the canvas'
      const text = comment.text.length > 600 ? `${comment.text.slice(0, 597)}…` : comment.text
      return `${comment.from} ${verb} ${where}:\n\n  ${quote(text.replace(/\n/g, '\n  '))}\n  ${commentLink(comment)}`
    })
    .join('\n\n')
  const text = `Hi ${person.name || 'there'},\n\n${body}\n\n—\nYou get this because you collaborate on ${quote(canvas.name)}. Turn comment emails off under Settings → Your account: ${settingsLink('account')}\n`
  return { to: person.email, subject, text }
}

/** Test seam: how many recipient batches are waiting to go out. */
export function pendingBatches(): number {
  return batches.size
}
