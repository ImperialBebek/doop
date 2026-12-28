import { and, count, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import * as authSchema from '../db/auth-schema.ts'

/**
 * Per-user feature flags, one `feature_flags` row per user a flag is on for.
 * The server keeps the table in memory and reads it again every
 * REFRESH_MS, so `bun run flags` (another process) takes effect without a
 * restart. Lookups are synchronous: callers decide on the hot path.
 */
class FeatureFlags {
  private enabled = new Map<string, Set<string>>()
  private timer: ReturnType<typeof setInterval> | undefined
  /* Read starts and committed signups share an order. Don't let an older read
     undo a newer one. Keep each signup until a read started after it succeeds. */
  private enrolments: { seq: number; flag: string; userId: string }[] = []
  private seq = 0
  private lastApplied = 0

  /** Load the table, then keep it fresh until `stop`. A failed read leaves
   *  every flag off rather than holding up boot. */
  async start(): Promise<void> {
    await this.refresh().catch(logRefreshFailure)
    this.timer ??= setInterval(() => void this.refresh().catch(logRefreshFailure), REFRESH_MS)
    this.timer.unref()
  }

  stop() {
    clearInterval(this.timer)
    this.timer = undefined
  }

  async refresh(): Promise<void> {
    const started = ++this.seq
    const rows = await db.select({ flag: t.featureFlags.flag, userId: t.featureFlags.userId }).from(t.featureFlags)
    if (started < this.lastApplied) return
    this.lastApplied = started
    const enabled = new Map<string, Set<string>>()
    const add = (flag: string, userId: string) => enabled.set(flag, (enabled.get(flag) ?? new Set()).add(userId))
    for (const { flag, userId } of rows) add(flag, userId)
    this.enrolments = this.enrolments.filter((enrolment) => enrolment.seq > started)
    for (const { flag, userId } of this.enrolments) add(flag, userId)
    this.enabled = enabled
  }

  has(userId: string | undefined, flag: FeatureFlag): boolean {
    return !!userId && !!this.enabled.get(flag)?.has(userId)
  }

  /** Turn `flag` on for the accounts with these emails; returns the emails it found. */
  async enable(flag: FeatureFlag, emails: readonly string[]): Promise<string[]> {
    const users = await usersByEmail(emails)
    if (users.length)
      await db
        .insert(t.featureFlags)
        .values(users.map((user) => ({ flag, userId: user.id, createdAt: Date.now() })))
        .onConflictDoNothing()
    await this.refresh()
    return users.map((user) => user.email)
  }

  /** Turn `flag` off for the accounts with these emails; returns the emails it found. */
  async disable(flag: FeatureFlag, emails: readonly string[]): Promise<string[]> {
    const users = await usersByEmail(emails)
    if (users.length)
      await db.delete(t.featureFlags).where(
        and(
          eq(t.featureFlags.flag, flag),
          inArray(
            t.featureFlags.userId,
            users.map((user) => user.id),
          ),
        ),
      )
    await this.refresh()
    return users.map((user) => user.email)
  }

  /** A new account gets `flag` while fewer than `cap` existing accounts
   *  have it; returns whether it did. Called before the account's first
   *  canvas is made, so that canvas counts. Signups take a transaction-scoped
   *  lock per flag, so concurrent ones never pass the cap. A statement
   *  that takes longer than SIGNUP_TIMEOUT_MS aborts the transaction. */
  async enableWhileUnder(flag: FeatureFlag, userId: string, cap: number): Promise<boolean> {
    if (cap <= 0) return false
    const enrolled = await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${SIGNUP_TIMEOUT_MS}`))
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`feature-flag-signups:${flag}`}))`)
      /* rows of deleted accounts do not hold a place */
      const [row] = await tx
        .select({ holders: count() })
        .from(t.featureFlags)
        .innerJoin(authSchema.user, eq(authSchema.user.id, t.featureFlags.userId))
        .where(eq(t.featureFlags.flag, flag))
      if ((row?.holders ?? 0) >= cap) return false
      await tx.insert(t.featureFlags).values({ flag, userId, createdAt: Date.now() }).onConflictDoNothing()
      return true
    })
    if (enrolled) {
      this.enrolments.push({ seq: ++this.seq, flag, userId })
      this.enabled.set(flag, new Set(this.enabled.get(flag)).add(userId))
    }
    return enrolled
  }

  /** Who has `flag` on, by email. */
  async list(flag: FeatureFlag): Promise<string[]> {
    const rows = await db
      .select({ email: authSchema.user.email })
      .from(t.featureFlags)
      .innerJoin(authSchema.user, eq(authSchema.user.id, t.featureFlags.userId))
      .where(eq(t.featureFlags.flag, flag))
      .orderBy(authSchema.user.email)
    return rows.map((row) => row.email)
  }
}

export const featureFlags = new FeatureFlags()

/** Canvases made by someone with this flag keep their frames in a
 *  canvas actor (server/canvas/actor/actorFrames.ts); everyone else's work as on main. */
export const CANVAS_ACTORS = 'canvas-actors'

export const FEATURE_FLAGS = [CANVAS_ACTORS] as const
export type FeatureFlag = (typeof FEATURE_FLAGS)[number]

export function isFeatureFlag(value: string): value is FeatureFlag {
  return (FEATURE_FLAGS as readonly string[]).includes(value)
}

/** The accounts with these emails (case-insensitive); unknown emails are left out. */
export async function usersByEmail(emails: readonly string[]): Promise<{ id: string; email: string }[]> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))]
  if (!wanted.length) return []
  return db
    .select({ id: authSchema.user.id, email: authSchema.user.email })
    .from(authSchema.user)
    .where(inArray(authSchema.user.email, wanted))
}

const REFRESH_MS = 30_000
const SIGNUP_TIMEOUT_MS = 3_000

function logRefreshFailure(error: unknown) {
  console.error('[feature flags] refresh failed', error)
}
