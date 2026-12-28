import { and, eq, inArray, or, isNull } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as authSchema from '../db/authSchema.ts'
import { workspaceMemberIds } from '../workspaces/workspaceMembers.ts'
import { durableHolders } from '../workspaces/access.ts'
import type { CanvasPerson } from '../../shared/api/members.ts'
import { avatarUrl } from '../../shared/avatar.ts'
import { resolvePersonMentions, type ResolvedMentions } from '../../shared/personMentions.ts'
import type { Canvas, ElementComment } from '../../shared/types.ts'
import { readThread } from '../db/persist.ts'
import { reportError } from '../ops/errorReports.ts'
import { blockedInteraction } from '../workspaces/userBlocks.ts'

/** The people a comment on this canvas may @mention: everyone who has it for
 *  good (the owner, invited members, the members of its workspace its folder
 *  lets in). Share-link
 *  visitors are not listed: a link is not a membership, and their names would
 *  reach everyone else holding it. */
export async function mentionableIds(canvas: Canvas): Promise<string[]> {
  const ids = new Set<string>()
  if (canvas.ownerId) ids.add(canvas.ownerId)
  for (const id of canvas.memberIds ?? []) ids.add(id)
  if (canvas.workspaceId) for (const id of await workspaceMemberIds(canvas.workspaceId)) ids.add(id)
  /* a workspace member outside the canvas's folder is not on it: one access read for them all */
  return durableHolders([...ids], canvas, 'view')
}

/** Those people with their names and faces, banned accounts left out. */
export async function mentionablePeople(canvas: Canvas): Promise<CanvasPerson[]> {
  return peopleByIds(await mentionableIds(canvas))
}

async function peopleByIds(ids: string[]): Promise<CanvasPerson[]> {
  if (!ids.length) return []
  const rows = await db
    .select({ id: authSchema.user.id, name: authSchema.user.name, image: authSchema.user.image })
    .from(authSchema.user)
    .where(and(inArray(authSchema.user.id, ids), or(isNull(authSchema.user.banned), eq(authSchema.user.banned, false))))
  const byId = new Map(rows.map((r) => [r.id, r]))
  return ids.flatMap((id) => {
    const row = byId.get(id)
    if (!row) return []
    const image = avatarUrl(row.image)
    return [{ id, name: row.name, ...(image ? { image } : {}) }]
  })
}

/* Resolve names against the full audience before filtering email opt-outs:
   a shorter name must never inherit someone else's mention. A failed lookup
   leaves the recipients unknown, so neither REST nor MCP can post. */
export async function checkCommentRecipients(
  canvas: Canvas,
  text: string,
  sender: string | undefined,
  { thread = [], picked }: { thread?: readonly ElementComment[]; picked?: unknown } = {},
): Promise<ResolvedMentions | 'blocked' | 'unavailable'> {
  try {
    let mentions: ResolvedMentions = { ids: [], roleText: text }
    if (text.includes('@')) {
      const [target] = thread
      const people = await readCommentPeople(canvas, target ? await threadAuthorIds(target) : [])
      mentions = resolvePersonMentions(text, people, pickedIds(picked))
    }
    if (await blockedInteraction(sender, mentions.ids, thread)) return 'blocked'
    return mentions
  } catch (err) {
    reportError(err, { where: 'comments.recipients', userId: sender, canvasId: canvas.id })
    return 'unavailable'
  }
}

export async function readCommentPeople(canvas: Canvas, authorIds: readonly string[]): Promise<CanvasPerson[]> {
  return peopleByIds([...new Set([...(await mentionableIds(canvas)), ...authorIds])])
}

/** Everyone a comment on this canvas may @mention, the thread's authors
 *  included; none when they cannot be read (nobody is then emailed). */
export async function commentPeople(canvas: Canvas, authorIds: readonly string[] = []): Promise<CanvasPerson[]> {
  try {
    return await readCommentPeople(canvas, authorIds)
  } catch (err) {
    console.error(`[comments] could not read the people on ${canvas.id}`, err)
    return []
  }
}

/** The accounts that already wrote in a comment's thread. */
export async function threadAuthorIds(comment: ElementComment): Promise<string[]> {
  return (await readThread(comment)).flatMap((c) => (c.fromUserId ? [c.fromUserId] : []))
}

/** The ids a request sent as its picks, if they are a short list of strings. */
function pickedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64).slice(0, 20)
}
