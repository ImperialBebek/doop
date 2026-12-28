import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import * as authSchema from '../server/db/auth-schema.ts'

const rig = vi.hoisted(() => ({ db: undefined as unknown as NodePgDatabase<typeof authSchema> }))
vi.mock('../server/db/index.ts', () => ({
  get db() {
    return rig.db
  },
}))
import { pruneExpiredMcpTokens } from '../server/accounts/mcpTokens.ts'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-11-01T12:00:00Z')
const pg = new PGlite()

beforeAll(async () => {
  rig.db = drizzle(pg, { schema: authSchema }) as unknown as NodePgDatabase<typeof authSchema>
  /* the two token tables as the migration makes them, less the foreign keys to tables this test has no use for */
  await pg.exec(`create table oauth_refresh_token (
    id text primary key, token text not null unique, client_id text not null, session_id text, user_id text not null,
    reference_id text, expires_at timestamp not null, created_at timestamp not null, revoked timestamp,
    rotated_at timestamp, rotation_replay_response text, rotation_replay_expires_at timestamp,
    auth_time timestamp, scopes text[] not null, requested_user_info_claims text[], resources text[],
    confirmation jsonb, authorization_code_id text);
  create table oauth_opaque_access_token (
    id text primary key, token text not null unique, client_id text not null, session_id text, user_id text,
    reference_id text, refresh_id text references oauth_refresh_token(id) on delete set null,
    expires_at timestamp not null, created_at timestamp not null, revoked timestamp, scopes text[] not null,
    requested_user_info_claims text[], resources text[], confirmation jsonb, authorization_code_id text,
    last_used_at timestamp)`)
})
afterAll(async () => {
  await pg.close()
})
beforeEach(async () => {
  await rig.db.delete(authSchema.oauthAccessToken)
  await rig.db.delete(authSchema.oauthRefreshToken)
})

const HOUR = 60 * 60 * 1000
const SCOPES = ['openid', 'offline_access']

/** One sign-in's pair: a refresh token good for `ttlDays` and the hour-long access token issued with it. */
async function token(id: string, userId: string, clientId: string, issuedDaysAgo: number, ttlDays: number) {
  const createdAt = new Date(NOW.getTime() - issuedDaysAgo * DAY)
  await rig.db.insert(authSchema.oauthRefreshToken).values({
    id,
    token: `rt-${id}`,
    clientId,
    userId,
    scopes: SCOPES,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + ttlDays * DAY),
  })
  await rig.db.insert(authSchema.oauthAccessToken).values({
    id,
    token: `at-${id}`,
    clientId,
    userId,
    refreshId: id,
    scopes: SCOPES,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + HOUR),
  })
}

async function remaining() {
  const rows = await rig.db.select({ id: authSchema.oauthAccessToken.id }).from(authSchema.oauthAccessToken)
  return rows.map((r) => r.id).sort()
}

async function remainingRefresh() {
  const rows = await rig.db.select({ id: authSchema.oauthRefreshToken.id }).from(authSchema.oauthRefreshToken)
  return rows.map((r) => r.id).sort()
}

it('deletes expired rows but keeps the newest per user and client', async () => {
  await token('old', 'alice', 'claude', 40, 7)
  await token('older', 'alice', 'claude', 50, 7)
  await token('newest', 'alice', 'claude', 20, 7)
  await token('codex', 'alice', 'codex', 60, 7)
  await token('bob', 'bob', 'claude', 45, 7)

  /* two access tokens, and all five refresh tokens: none can be used again */
  expect(await pruneExpiredMcpTokens(NOW)).toBe(7)
  expect(await remaining()).toEqual(['bob', 'codex', 'newest'])
  expect(await remainingRefresh()).toEqual([])
})

it('leaves refresh tokens that are still valid alone', async () => {
  await token('live-old', 'alice', 'claude', 10, 30)
  await token('live-new', 'alice', 'claude', 1, 30)

  /* the older sign-in's access token ran out long ago; its refresh token still makes new ones */
  expect(await pruneExpiredMcpTokens(NOW)).toBe(1)
  expect(await remaining()).toEqual(['live-new'])
  expect(await remainingRefresh()).toEqual(['live-new', 'live-old'])
})

it('compares expiry in UTC whatever time zone the process runs in', async () => {
  /* node-postgres writes a Date parameter in the process's local time, and a `timestamp` column
     reads that as UTC: in Berlin, an access token with an hour left was deleted. PGlite sends a
     Date as UTC, so the parameter itself is what this checks. */
  const execute = vi.spyOn(rig.db, 'execute')
  await pruneExpiredMcpTokens(NOW)
  const params = execute.mock.calls.flatMap(([query]) => new PgDialect().sqlToQuery(query as SQL).params)
  execute.mockRestore()
  expect(params).toEqual([NOW.toISOString(), NOW.toISOString()])
})
