import { nanoid } from 'nanoid'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { mustSave } from '../db/writes/notSaved.ts'
import type { AgentScope } from '../../shared/customAgents.ts'
import { MAX_SKILLS, type Skill } from '../../shared/skills.ts'
import type { SkillInput, SkillPatch } from '../../shared/api/skills.ts'
import { InputError } from '../http/inputError.ts'

/**
 * Skills (shared/skills.ts), read from and written to Postgres. Who may change a scope is the caller's
 * question (`library` in server/http/middleware/gates.ts asks workspace membership).
 */

function scopeKey(scope: AgentScope, userId: string): string {
  return 'workspaceId' in scope ? `ws:${scope.workspaceId}` : `user:${userId}`
}

function toSkill(row: typeof t.skills.$inferSelect): Skill {
  return {
    handle: row.handle,
    description: row.description,
    body: row.body,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function skillsIn(key: string): Promise<Skill[]> {
  const rows = await db.select().from(t.skills).where(eq(t.skills.scope, key)).orderBy(t.skills.createdAt)
  return rows.map(toSkill)
}

const oneSkill = (key: string, handle: string) => and(eq(t.skills.scope, key), eq(t.skills.handle, handle))

export function listSkills(scope: AgentScope, userId: string): Promise<Skill[]> {
  return skillsIn(scopeKey(scope, userId))
}

/** The skills a canvas's work may ask for: its workspace's, or its owner's. */
export async function skillsForCanvas(canvas: {
  workspaceId?: string | null
  ownerId?: string | null
}): Promise<Skill[]> {
  if (canvas.workspaceId) return skillsIn(`ws:${canvas.workspaceId}`)
  return canvas.ownerId ? skillsIn(`user:${canvas.ownerId}`) : []
}

export async function createSkill(scope: AgentScope, userId: string, input: SkillInput): Promise<Skill> {
  const key = scopeKey(scope, userId)
  const now = Date.now()
  const [row] = await mustSave(
    'skills.write',
    db.transaction(async (tx) => {
      /* one at a time for a scope, so two additions cannot both take the last place */
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`skills:${key}`}))`)
      if ((await tx.$count(t.skills, eq(t.skills.scope, key))) >= MAX_SKILLS)
        throw new InputError(`a team has room for ${MAX_SKILLS} skills — remove one first`)
      return tx
        .insert(t.skills)
        .values({ id: nanoid(10), scope: key, ...input, createdBy: userId, createdAt: now, updatedAt: now })
        .onConflictDoNothing()
        .returning()
    }),
  )
  if (!row) throw new InputError(`/${input.handle} is already taken here`)
  return toSkill(row)
}

export async function updateSkill(
  scope: AgentScope,
  userId: string,
  handle: string,
  patch: SkillPatch,
): Promise<Skill | undefined> {
  const [row] = await mustSave(
    'skills.write',
    db
      .update(t.skills)
      .set({ ...patch, updatedAt: Date.now() })
      .where(oneSkill(scopeKey(scope, userId), handle))
      .returning(),
  )
  return row && toSkill(row)
}

/** False when there is none. */
export async function deleteSkill(scope: AgentScope, userId: string, handle: string): Promise<boolean> {
  const rows = await mustSave(
    'skills.write',
    db
      .delete(t.skills)
      .where(oneSkill(scopeKey(scope, userId), handle))
      .returning({ id: t.skills.id }),
  )
  return rows.length > 0
}

/** Drop a deleted account's own skills. */
export async function dropPersonalSkills(userId: string): Promise<void> {
  await db.delete(t.skills).where(eq(t.skills.scope, `user:${userId}`))
}
