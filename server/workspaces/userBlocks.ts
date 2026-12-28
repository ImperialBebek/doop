import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { userBlocks } from '../db/schema.ts'
import type { ActorKind, ElementComment } from '../../shared/types.ts'

export async function blockedRecipients(sender: string | undefined, recipients: string[]): Promise<Set<string>> {
  if (!sender || !recipients.length) return new Set()
  const rows = await db
    .select({ id: userBlocks.userId })
    .from(userBlocks)
    .where(and(eq(userBlocks.blockedId, sender), inArray(userBlocks.userId, recipients)))
  return new Set(rows.map((row) => row.id))
}

export async function blockedAuthors(recipient: string): Promise<Set<string>> {
  const rows = await db.select({ id: userBlocks.blockedId }).from(userBlocks).where(eq(userBlocks.userId, recipient))
  return new Set(rows.map((row) => row.id))
}

// Agent replies carry the operator’s ID, and legacy replies may lack authorKind.
export function humanAuthor(comment: {
  authorKind?: ActorKind | null
  parentId?: string | null
  fromUserId?: string | null
}): string | undefined {
  const human = comment.authorKind === 'user' || (!comment.authorKind && !comment.parentId)
  return human ? (comment.fromUserId ?? undefined) : undefined
}

export async function blockedInteraction(
  sender: string | undefined,
  mentions: readonly string[],
  thread: readonly ElementComment[] = [],
): Promise<boolean> {
  const recipients = new Set(mentions)
  for (const comment of thread) {
    const author = humanAuthor(comment)
    if (author) recipients.add(author)
  }
  return (await blockedRecipients(sender, [...recipients])).size > 0
}
