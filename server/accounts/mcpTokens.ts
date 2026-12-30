import { sql } from 'drizzle-orm'
import { db } from '../db/index.ts'

/** An agent idle for less than this keeps its sign-in: every refresh issues a
 *  new refresh token with a fresh lifetime, so only a client unused for the
 *  whole window has to sign in again. The provider's default is shorter, which
 *  logged out anyone who skipped a week. A refresh retires the token it used
 *  (the provider keeps the row, marked revoked, to notice it being used
 *  again), so a leaked refresh token is good only until the agent's next
 *  refresh. */
export const MCP_REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60

const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000
const FIRST_PRUNE_AFTER_MS = 60_000

/* node-postgres reports rowCount, PGlite affectedRows */
function deletedRows(result: unknown): number {
  const counts = result as { rowCount?: number | null; affectedRows?: number }
  return counts.rowCount ?? counts.affectedRows ?? 0
}

/** Deletes the token rows that can no longer be used: refresh tokens past
 *  their expiry (a retired one stays until then, so its reuse is still
 *  recognised) and expired access tokens, keeping the newest access token per
 *  user and client. That newest row stays because `hasOwnAgent` in
 *  `allowance.ts` reads any row, expired or not, as proof the user once
 *  connected an agent. Returns the number of rows deleted. */
export async function pruneExpiredMcpTokens(now = new Date()): Promise<number> {
  /* The columns are `timestamp` holding UTC, as drizzle writes them. A Date handed to node-postgres
     as it is goes out in the process's own time zone, which the column would read as UTC: east of
     UTC that called access tokens expired hours early, and they are only an hour long. */
  const before = now.toISOString()
  const access = await db.execute(sql`
    delete from oauth_opaque_access_token where id in (
      select id from (
        select id, expires_at,
          row_number() over (partition by user_id, client_id order by created_at desc, id desc) as newest
        from oauth_opaque_access_token
      ) ranked
      where newest > 1 and expires_at < ${before}
    )`)
  /* an access token outlives the refresh token it came from only as that kept row */
  const refresh = await db.execute(sql`delete from oauth_refresh_token where expires_at < ${before}`)
  return deletedRows(access) + deletedRows(refresh)
}

function prune() {
  pruneExpiredMcpTokens()
    .then((deleted) => {
      if (deleted) console.log(`[mcp-tokens] pruned ${deleted} expired token rows`)
    })
    .catch((err: unknown) => console.error('[mcp-tokens] prune failed', err))
}

export function startMcpTokenPrune() {
  setTimeout(prune, FIRST_PRUNE_AFTER_MS).unref()
  setInterval(prune, PRUNE_EVERY_MS).unref()
}
