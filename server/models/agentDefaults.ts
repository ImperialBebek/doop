/**
 * Which of a person's connections runs work nobody picked one for: an
 * @mention comment, feedback on an old task, an automation. The person marks
 * one in Settings (`agent_defaults`); a mark that names a connection they no
 * longer have, or switched off, is passed over, and so is no mark at all:
 * then the Claude Plan while it is on (it always won before there was a
 * mark), else the account connected first that is on, else a CLI agent on
 * their desktop (last: it runs only while that desktop is open).
 */
import { eq } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { agentDefaults } from '../db/schema.ts'
import { getAccounts, runsAgent, type ModelAccount } from './modelAccounts.ts'
import { getLocalAgentPreference } from './localAgentPreferences.ts'
import { getCliAgentPreferences, NO_CLI_AGENTS, type CliAgentPreferences } from './cliAgentPreferences.ts'
import { isRunnerProvider, type RunnerProvider } from '../../shared/agentRunner.ts'
import {
  CLI_AGENTS,
  cliAgentOf,
  cliAgentProvider,
  localAgentKindOf,
  type CliAgentProvider,
  type LocalAgentPreference,
} from '../../shared/localAgent.ts'

export async function getStoredDefault(userId: string): Promise<RunnerProvider | undefined> {
  const [row] = await db.select().from(agentDefaults).where(eq(agentDefaults.userId, userId))
  return isRunnerProvider(row?.provider) ? row.provider : undefined
}

export async function setStoredDefault(userId: string, provider: RunnerProvider): Promise<void> {
  const row = { userId, provider, updatedAt: Date.now() }
  await db
    .insert(agentDefaults)
    .values(row)
    .onConflictDoUpdate({ target: agentDefaults.userId, set: { provider, updatedAt: row.updatedAt } })
}

/** The default among what is connected and on now (`accounts` oldest first). */
export function resolveDefault(
  stored: RunnerProvider | undefined,
  planOn: boolean,
  accounts: readonly ModelAccount[],
  cliOn: readonly CliAgentProvider[] = [],
): RunnerProvider | undefined {
  /* an image-only provider is a connection, but never the agent's */
  const on = accounts.filter((account) => account.enabled && runsAgent(account))
  if (stored === 'claude-local' && planOn) return stored
  if (stored && cliOn.some((provider) => provider === stored)) return stored
  if (stored && on.some((account) => account.kind === stored)) return stored
  if (planOn) return 'claude-local'
  return on[0]?.kind ?? cliOn[0]
}

/** The CLI agents that are switched on, as the connections they are. */
function cliAgentsOn(cli: CliAgentPreferences): CliAgentProvider[] {
  return CLI_AGENTS.filter((agent) => cli[agent].enabled).map(cliAgentProvider)
}

/** Everything one decision needs, read together. */
export interface Connections {
  plan: LocalAgentPreference
  /** the CLI agents on the person's desktop; absent reads as all off */
  cli?: CliAgentPreferences
  accounts: ModelAccount[]
  default: RunnerProvider | undefined
}

export async function readConnections(userId: string): Promise<Connections> {
  const [plan, cli, accounts, stored] = await Promise.all([
    getLocalAgentPreference(userId),
    getCliAgentPreferences(userId),
    getAccounts(userId),
    /* an unreadable mark is no mark: the fallback order still runs the work */
    getStoredDefault(userId).catch((err: unknown) => {
      console.error('[doop-agent] could not read the default connection', err)
      return undefined
    }),
  ])
  return { plan, cli, accounts, default: resolveDefault(stored, plan.enabled, accounts, cliAgentsOn(cli)) }
}

/** Whether a connection the desktop carries out (the Plan, a CLI agent) is switched on. */
export function localProviderOn(connections: Connections, provider: RunnerProvider): boolean {
  if (provider === 'claude-local') return connections.plan.enabled
  const agent = cliAgentOf(provider)
  return !!agent && (connections.cli ?? NO_CLI_AGENTS)[agent].enabled
}

/** The account a provider names, when it is connected and on. */
export function usableAccount(connections: Connections, provider: RunnerProvider | undefined): ModelAccount | null {
  if (!provider || localAgentKindOf(provider)) return null
  return (
    connections.accounts.find((account) => account.kind === provider && account.enabled && runsAgent(account)) ?? null
  )
}
