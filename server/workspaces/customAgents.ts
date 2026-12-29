import { nanoid } from 'nanoid'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '../db/index.ts'
import * as t from '../db/schema.ts'
import { mustSave } from '../db/writes/notSaved.ts'
import { AGENT_ROLES, type AgentRole, type Roster } from '../../shared/agents.ts'
import { MAX_CUSTOM_AGENTS, type AgentScope, type BuiltInAgent, type CustomAgent } from '../../shared/customAgents.ts'
import type { BuiltInAgentPatch, CustomAgentInput, CustomAgentPatch } from '../../shared/api/agents.ts'
import { InputError } from '../http/inputError.ts'

/**
 * Custom agents (shared/customAgents.ts) and each team's changes to the built-in ones
 * (`agent_overrides`), read from and written to Postgres. Who may change a scope is the caller's
 * question (`library` in server/http/middleware/gates.ts asks workspace membership).
 */

type OverrideRow = typeof t.agentOverrides.$inferSelect

/** What says whose agents a canvas has. */
type AgentCanvas = { workspaceId?: string | null; ownerId?: string | null }

function scopeKey(scope: AgentScope, userId: string): string {
  return 'workspaceId' in scope ? `ws:${scope.workspaceId}` : `user:${userId}`
}

/** The scope a canvas takes its agents from: its workspace's, or its owner's. */
function canvasScopeKey(canvas: AgentCanvas): string | undefined {
  if (canvas.workspaceId) return `ws:${canvas.workspaceId}`
  return canvas.ownerId ? `user:${canvas.ownerId}` : undefined
}

/* ---- reads ---- */

/** A built-in agent as one team has it: with the changes in its row, and whether it is on. */
function builtInAgent(role: AgentRole, row: OverrideRow | undefined): BuiltInAgent {
  if (!row) return { ...role, enabled: true, edited: false }
  return {
    ...role,
    ...(row.color ? { color: row.color } : {}),
    ...(row.blurb ? { blurb: row.blurb } : {}),
    ...(row.brief ? { brief: row.brief, briefByTeam: true } : {}),
    ...(row.reviewer !== null ? { reviewer: row.reviewer } : {}),
    enabled: !row.disabled,
    edited: !!row.color || !!row.blurb || !!row.brief || row.reviewer !== null,
  }
}

async function builtInsIn(key: string): Promise<BuiltInAgent[]> {
  const rows = await db.select().from(t.agentOverrides).where(eq(t.agentOverrides.scope, key))
  return AGENT_ROLES.map((role) =>
    builtInAgent(
      role,
      rows.find((row) => row.roleId === role.id),
    ),
  )
}

/** The built-in team as one scope has it, switched-off agents included. */
export function listBuiltInAgents(scope: AgentScope, userId: string): Promise<BuiltInAgent[]> {
  return builtInsIn(scopeKey(scope, userId))
}

function toAgent(row: typeof t.customAgents.$inferSelect): CustomAgent {
  return {
    id: row.handle,
    name: row.name,
    color: row.color,
    blurb: row.blurb,
    brief: row.brief,
    ...(row.reviewer ? { reviewer: true } : {}),
    custom: true,
    createdAt: row.createdAt,
  }
}

async function customAgentsIn(key: string): Promise<CustomAgent[]> {
  const agents = t.customAgents
  const rows = await db.select().from(agents).where(eq(agents.scope, key)).orderBy(agents.createdAt)
  return rows.map(toAgent)
}

export function listCustomAgents(scope: AgentScope, userId: string): Promise<CustomAgent[]> {
  return customAgentsIn(scopeKey(scope, userId))
}

export async function customAgentsForCanvas(canvas: AgentCanvas): Promise<CustomAgent[]> {
  const key = canvasScopeKey(canvas)
  return key ? customAgentsIn(key) : []
}

/** The team a canvas's work is addressed with: the built-in agents its team
 *  has on (with its changes), then its custom agents. The built-in team as it
 *  ships for a canvas that is gone or has no owner. */
export async function rosterFor(canvas: AgentCanvas | undefined): Promise<Roster> {
  const key = canvas && canvasScopeKey(canvas)
  if (!key) return AGENT_ROLES
  const [builtIns, custom] = await Promise.all([builtInsIn(key), customAgentsIn(key)])
  const on = builtIns.filter((role) => role.enabled)
  return [...on.map(({ enabled: _enabled, edited: _edited, ...role }) => role), ...custom]
}

/** A canvas's team as its viewers get it (the canvas GET, the room):
 *  everything the mention picker and the marks need, but no instructions,
 *  which stay with the people who manage the agents (anyone with a view link
 *  would read them otherwise). */
export async function teamOfCanvas(canvas: AgentCanvas): Promise<AgentRole[]> {
  return (await rosterFor(canvas)).map(({ briefByTeam: _briefByTeam, ...role }) => ({ ...role, brief: '' }))
}

/* ---- custom agents ---- */

const oneAgent = (key: string, handle: string) => and(eq(t.customAgents.scope, key), eq(t.customAgents.handle, handle))

export async function createCustomAgent(
  scope: AgentScope,
  userId: string,
  input: CustomAgentInput,
): Promise<CustomAgent> {
  const key = scopeKey(scope, userId)
  const now = Date.now()
  const [row] = await mustSave(
    'agents.write',
    db.transaction(async (tx) => {
      /* one at a time for a scope, so two additions cannot both take the last place, or one name */
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`agents:${key}`}))`)
      const team = await tx
        .select({ name: t.customAgents.name })
        .from(t.customAgents)
        .where(eq(t.customAgents.scope, key))
      if (team.length >= MAX_CUSTOM_AGENTS)
        throw new InputError(`a team has room for ${MAX_CUSTOM_AGENTS} custom agents — remove one first`)
      if (team.some(({ name }) => name.toLowerCase() === input.name.toLowerCase()))
        throw new InputError(`${input.name} is already on the team`)
      return tx
        .insert(t.customAgents)
        .values({ id: nanoid(10), scope: key, ...input, createdBy: userId, createdAt: now, updatedAt: now })
        .onConflictDoNothing()
        .returning()
    }),
  )
  if (!row) throw new InputError(`@${input.handle} is already taken here`)
  return toAgent(row)
}

export async function updateCustomAgent(
  scope: AgentScope,
  userId: string,
  handle: string,
  patch: CustomAgentPatch,
): Promise<CustomAgent | undefined> {
  const [row] = await mustSave(
    'agents.write',
    db
      .update(t.customAgents)
      .set({ ...patch, updatedAt: Date.now() })
      .where(oneAgent(scopeKey(scope, userId), handle))
      .returning(),
  )
  return row && toAgent(row)
}

/** Remove an agent; false when there is none. Work still waiting on it goes to the default agent
 *  (`roleName` falls back), and its finished work keeps its name. */
export async function deleteCustomAgent(scope: AgentScope, userId: string, handle: string): Promise<boolean> {
  const rows = await mustSave(
    'agents.write',
    db
      .delete(t.customAgents)
      .where(oneAgent(scopeKey(scope, userId), handle))
      .returning({ id: t.customAgents.id }),
  )
  return rows.length > 0
}

/* ---- changes to the built-in ones ---- */

/** Change a built-in agent for one scope. Fields left out keep their current value. */
export async function updateBuiltInAgent(
  scope: AgentScope,
  userId: string,
  roleId: string,
  patch: BuiltInAgentPatch,
): Promise<BuiltInAgent | undefined> {
  const stock = AGENT_ROLES.find((role) => role.id === roleId)
  if (!stock) return undefined
  /* a value equal to how the agent ships is stored as no change, so
     "Reset" and an edit back to the original read the same */
  const change = <T>(value: T | undefined, shipped: T) => (value === shipped ? null : value)
  const set = {
    disabled: patch.disabled,
    color: change(patch.color, stock.color.toUpperCase()),
    blurb: change(patch.blurb, stock.blurb),
    brief: change(patch.brief, stock.brief),
    reviewer: change(patch.reviewer, stock.reviewer ?? false),
    updatedBy: userId,
    updatedAt: Date.now(),
  }
  const [row] = await mustSave(
    'agents.write',
    db
      .insert(t.agentOverrides)
      .values({ scope: scopeKey(scope, userId), roleId, ...set })
      .onConflictDoUpdate({ target: [t.agentOverrides.scope, t.agentOverrides.roleId], set })
      .returning(),
  )
  return builtInAgent(stock, row)
}

/** Undo a team's edits to a built-in agent; whether it is on stays as it is. */
export async function resetBuiltInAgent(
  scope: AgentScope,
  userId: string,
  roleId: string,
): Promise<BuiltInAgent | undefined> {
  const stock = AGENT_ROLES.find((role) => role.id === roleId)
  if (!stock) return undefined
  const [row] = await mustSave(
    'agents.write',
    db
      .update(t.agentOverrides)
      .set({ color: null, blurb: null, brief: null, reviewer: null, updatedBy: userId, updatedAt: Date.now() })
      .where(and(eq(t.agentOverrides.scope, scopeKey(scope, userId)), eq(t.agentOverrides.roleId, roleId)))
      .returning(),
  )
  return builtInAgent(stock, row)
}

/** Drop a deleted account's own agents. */
export async function dropPersonalAgents(userId: string): Promise<void> {
  const key = `user:${userId}`
  await db.delete(t.customAgents).where(eq(t.customAgents.scope, key))
  await db.delete(t.agentOverrides).where(eq(t.agentOverrides.scope, key))
}
