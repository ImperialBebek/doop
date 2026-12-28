import { and, eq, gt, isNull } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from '../db/auth-schema.ts'

/** One MCP client a person authorized over OAuth, as Settings lists it. */
export interface McpConnection {
  clientId: string
  /** the OAuth client's registered name ("Claude Code (doop)", "Cursor") */
  name: string
  /** when the person first authorized it (their approval, else the oldest token row still kept) */
  connectedAt: number
  /** when it last called /mcp or refreshed its token */
  lastUsedAt: number
}

interface Seen {
  name: string | null
  connectedAt: number
  lastUsedAt: number
  live: boolean
}

function isLive(row: { expiresAt: Date; revoked: Date | null }, now: Date): boolean {
  return !row.revoked && row.expiresAt > now
}

/** The clients that can still reach this person's account: those holding an
 *  access or refresh token that has neither expired nor been retired. A client
 *  whose tokens all ran out has to sign in again anyway, so it is not listed;
 *  its newest access-token row stays in the table as `allowance.ts`'s proof
 *  that an agent once connected. */
export async function listMcpConnections(userId: string, now = new Date()): Promise<McpConnection[]> {
  const [access, refresh, consents] = await Promise.all([
    db
      .select({
        clientId: oauthAccessToken.clientId,
        name: oauthClient.name,
        createdAt: oauthAccessToken.createdAt,
        lastUsedAt: oauthAccessToken.lastUsedAt,
        expiresAt: oauthAccessToken.expiresAt,
        revoked: oauthAccessToken.revoked,
      })
      .from(oauthAccessToken)
      .leftJoin(oauthClient, eq(oauthClient.clientId, oauthAccessToken.clientId))
      .where(eq(oauthAccessToken.userId, userId)),
    db
      .select({
        clientId: oauthRefreshToken.clientId,
        name: oauthClient.name,
        createdAt: oauthRefreshToken.createdAt,
        expiresAt: oauthRefreshToken.expiresAt,
        revoked: oauthRefreshToken.revoked,
      })
      .from(oauthRefreshToken)
      .leftJoin(oauthClient, eq(oauthClient.clientId, oauthRefreshToken.clientId))
      .where(eq(oauthRefreshToken.userId, userId)),
    db
      .select({ clientId: oauthConsent.clientId, createdAt: oauthConsent.createdAt })
      .from(oauthConsent)
      .where(eq(oauthConsent.userId, userId)),
  ])

  const byClient = new Map<string, Seen>()
  const note = (clientId: string, name: string | null, created: number, used: number, live: boolean) => {
    const seen = byClient.get(clientId)
    if (!seen) return void byClient.set(clientId, { name, connectedAt: created, lastUsedAt: used, live })
    seen.connectedAt = Math.min(seen.connectedAt, created)
    seen.lastUsedAt = Math.max(seen.lastUsedAt, used)
    seen.live ||= live
  }
  for (const row of access) {
    const created = row.createdAt.getTime()
    note(row.clientId, row.name, created, Math.max(created, row.lastUsedAt?.getTime() ?? 0), isLive(row, now))
  }
  for (const row of refresh) {
    const created = row.createdAt.getTime()
    note(row.clientId, row.name, created, created, isLive(row, now))
  }
  /* token rows come and go with every refresh; the approval is the first thing written */
  for (const consent of consents) {
    const seen = byClient.get(consent.clientId)
    if (seen) seen.connectedAt = Math.min(seen.connectedAt, consent.createdAt.getTime())
  }
  return [...byClient.entries()]
    .filter(([, seen]) => seen.live)
    .map(([clientId, seen]) => ({
      clientId,
      name: seen.name ?? 'Unknown client',
      connectedAt: seen.connectedAt,
      lastUsedAt: seen.lastUsedAt,
    }))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
}

/** Signs one client out of this person's account: every access and refresh
 *  token it holds stops working at once (`/mcp` reads the row on each call),
 *  and its consent is forgotten, so connecting it again shows the consent
 *  page. Other people's tokens for the same client are left alone. Returns
 *  false when the person had nothing live for that client. */
export async function disconnectMcpClient(userId: string, clientId: string, now = new Date()): Promise<boolean> {
  const ownedAccess = and(eq(oauthAccessToken.userId, userId), eq(oauthAccessToken.clientId, clientId))
  const ownedRefresh = and(eq(oauthRefreshToken.userId, userId), eq(oauthRefreshToken.clientId, clientId))
  const [[liveAccess], [liveRefresh]] = await Promise.all([
    db
      .select({ id: oauthAccessToken.id })
      .from(oauthAccessToken)
      .where(and(ownedAccess, gt(oauthAccessToken.expiresAt, now), isNull(oauthAccessToken.revoked)))
      .limit(1),
    db
      .select({ id: oauthRefreshToken.id })
      .from(oauthRefreshToken)
      .where(and(ownedRefresh, gt(oauthRefreshToken.expiresAt, now), isNull(oauthRefreshToken.revoked)))
      .limit(1),
  ])
  if (!liveAccess && !liveRefresh) return false
  await db.transaction(async (tx) => {
    await tx.delete(oauthAccessToken).where(ownedAccess)
    await tx.delete(oauthRefreshToken).where(ownedRefresh)
    await tx.delete(oauthConsent).where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, clientId)))
  })
  return true
}

/* lastUsedAt is display metadata ("is this still in use?"): one design task
   is dozens of MCP calls, so a token row is touched at most once a minute,
   as agent keys are. `last_used_at` is Doop's own column on the provider's
   access-token table; the provider neither reads nor writes it. */
const touched = new Map<string, number>()
const TOUCH_INTERVAL_MS = 60_000

/** Notes that the access-token row `tokenId` was just used at `/mcp`. */
export function touchMcpToken(tokenId: string, now = Date.now()) {
  if (now - (touched.get(tokenId) ?? 0) <= TOUCH_INTERVAL_MS) return
  touched.set(tokenId, now)
  if (touched.size > 10_000) touched.clear()
  db.update(oauthAccessToken)
    .set({ lastUsedAt: new Date(now) })
    .where(eq(oauthAccessToken.id, tokenId))
    .catch((err: unknown) => console.error('[mcp-connections] last-used write failed', err))
}
