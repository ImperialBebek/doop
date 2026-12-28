/**
 * What a person set each CLI agent on their desktop to (OpenCode, driven over
 * ACP): on or off, the model, and the models its CLI listed. The desktop app
 * writes it; every browser of theirs reads it, so the composer can offer the
 * agent and its models wherever they are.
 */
import { eq } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { cliAgentPreferences } from '../db/schema.ts'
import {
  CLI_AGENTS,
  CLI_DEFAULT_MODEL,
  MAX_CLI_MODELS,
  NO_CLI_AGENT,
  isCliAgentId,
  isCliModel,
  type CliAgentId,
  type CliAgentPreference,
} from '../../shared/localAgent.ts'

export type CliAgentPreferences = Record<CliAgentId, CliAgentPreference>

export const NO_CLI_AGENTS = Object.fromEntries(CLI_AGENTS.map((agent) => [agent, NO_CLI_AGENT])) as CliAgentPreferences

/** A stored or submitted preference as it will be used: only model ids, the
 *  list capped, and a model that is no id on the CLI's default. */
export function normalizeCliAgentPreference(preference: {
  enabled: boolean
  model: unknown
  models: unknown
}): CliAgentPreference {
  const listed = Array.isArray(preference.models) ? preference.models : []
  const models = [...new Set(listed.filter((id): id is string => isCliModel(id) && id !== CLI_DEFAULT_MODEL))]
  return {
    enabled: preference.enabled,
    model: isCliModel(preference.model) ? preference.model : CLI_DEFAULT_MODEL,
    models: models.slice(0, MAX_CLI_MODELS),
  }
}

export async function getCliAgentPreferences(userId: string): Promise<CliAgentPreferences> {
  const rows = await db.select().from(cliAgentPreferences).where(eq(cliAgentPreferences.userId, userId))
  const preferences = { ...NO_CLI_AGENTS }
  for (const row of rows) if (isCliAgentId(row.agent)) preferences[row.agent] = normalizeCliAgentPreference(row)
  return preferences
}

/**
 * Save the settings given and leave the rest of the row as it is, in one statement: a request
 * that sends the model list alone (the desktop's refresh) cannot write back an on/off or a model
 * it read before someone changed it. Answers the row as it now is.
 */
export async function saveCliAgentPreference(
  userId: string,
  agent: CliAgentId,
  changes: Partial<CliAgentPreference>,
): Promise<CliAgentPreference> {
  const fresh = normalizeCliAgentPreference({ ...NO_CLI_AGENT, ...changes })
  const set: Partial<CliAgentPreference> = {}
  if (changes.enabled !== undefined) set.enabled = fresh.enabled
  if (changes.model !== undefined) set.model = fresh.model
  if (changes.models !== undefined) set.models = fresh.models
  if (Object.keys(set).length === 0) return (await getCliAgentPreferences(userId))[agent]
  const [row] = await db
    .insert(cliAgentPreferences)
    .values({ userId, agent, ...fresh })
    .onConflictDoUpdate({ target: [cliAgentPreferences.userId, cliAgentPreferences.agent], set })
    .returning()
  return normalizeCliAgentPreference(row ?? fresh)
}
