import { and, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { db } from '../db/index.ts'
import { integrations } from '../db/schema.ts'

/** A person's connection to an outside service: one row for each service. */
export type Connection = typeof integrations.$inferSelect

const one = (userId: string, provider: string) =>
  and(eq(integrations.userId, userId), eq(integrations.provider, provider))

export async function readConnection(userId: string, provider: string): Promise<Connection | undefined> {
  const [row] = await db.select().from(integrations).where(one(userId, provider))
  return row
}

/** Connects, or connects again: what was stored of the service before is replaced. */
export async function saveConnection(
  userId: string,
  provider: string,
  connection: Pick<Connection, 'accessToken' | 'accountName' | 'accounts'> &
    Partial<Pick<Connection, 'refreshToken' | 'expiresAt' | 'apiBase'>>,
): Promise<void> {
  const now = Date.now()
  const values = { refreshToken: null, expiresAt: null, apiBase: null, ...connection, connectedAt: now, updatedAt: now }
  await db
    .insert(integrations)
    .values({ id: nanoid(8), userId, provider, ...values })
    .onConflictDoUpdate({ target: [integrations.userId, integrations.provider], set: values })
}

export async function removeConnection(userId: string, provider: string): Promise<void> {
  await db.delete(integrations).where(one(userId, provider))
}
