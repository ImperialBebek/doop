/**
 * The connections a person's composer may send a task to, as
 * `GET /api/agent-runners` lists them: the Claude Plan and each CLI agent
 * while it is on, and every model account that is on. `default` is what work carrying no pick
 * runs on (agentDefaults.ts). The Settings pane gets every account, on or
 * off, through `accountsView`.
 */
import { AGENT_MODELS, effortFor } from './openaiAgent.ts'
import { geminiCloudWorkerFor } from './geminiCloudRuns.ts'
import { localAgentRuns } from './localAgentRuns.ts'
import { readConnections } from './agentDefaults.ts'
import {
  accountModelFor,
  chatgptConnectEnabled,
  isSignedOut,
  runsAgent,
  lechatEffortFor,
  lechatMenu,
  mistralSubConnectEnabled,
  statusOf,
  takesReasoningEffort,
  type AccountStatus,
  type BuiltinAccountKind,
  type ModelAccount,
} from './modelAccounts.ts'
import { customMenu } from './customProviders.ts'
import { customProvidersEnabled } from './customProviderFetch.ts'
import {
  CLAUDE_EFFORT_OPTIONS,
  CLAUDE_MODELS,
  CLI_AGENTS,
  CLI_AGENT_NAMES,
  CLI_DEFAULT_MODEL,
  cliAgentProvider,
  cliModelOption,
  type CliAgentId,
  type CliAgentPreference,
} from '../../shared/localAgent.ts'
import { NO_CLI_AGENTS } from './cliAgentPreferences.ts'
import {
  ANTHROPIC_MODELS,
  DEEPSEEK_MODELS,
  GEMINI_MODELS,
  KIMI_CODE_MODELS,
  KIMI_MODELS,
  LECHAT_MODELS,
  MISTRAL_MODELS,
  OPENROUTER_MODELS,
  reasoningEffortOptions,
} from '../../shared/modelMenu.ts'
import type { ModelOption } from '../../shared/modelMenu.ts'
import { RUNNER_NAMES, type AgentRunner, type AgentRunners, type RunnerProvider } from '../../shared/agentRunner.ts'

/** the curated menu each built-in account kind's picker opens with */
const MODEL_MENUS: Record<BuiltinAccountKind, ModelOption[]> = {
  chatgpt: AGENT_MODELS.map((m) => ({ ...m, vision: true })),
  'openai-key': AGENT_MODELS.map((m) => ({ ...m, vision: true })),
  'anthropic-key': ANTHROPIC_MODELS,
  'openrouter-key': OPENROUTER_MODELS,
  'gemini-key': GEMINI_MODELS,
  'deepseek-key': DEEPSEEK_MODELS,
  'kimi-key': KIMI_MODELS,
  'kimi-code': KIMI_CODE_MODELS,
  'mistral-key': MISTRAL_MODELS,
  'mistral-sub': LECHAT_MODELS,
}

/** The menu one connected account's picker opens with: the curated one, or
 *  the models a custom provider's person listed. */
export function menuFor(account: ModelAccount): ModelOption[] {
  if (account.custom) return customMenu(account.custom)
  return MODEL_MENUS[account.kind as BuiltinAccountKind]
}

/** What the composer and the meter call a connection. */
function nameOf(account: ModelAccount): string {
  return account.custom?.name ?? RUNNER_NAMES[account.kind as BuiltinAccountKind]
}

/** Catalog discovery may sign out a refused subscription. Read its resulting
 *  state before showing it, and discard a menu from an intervening reconnect. */
async function connectionsWithMenu(userId: string) {
  let connections = await readConnections(userId)
  const sub = connections.accounts.find((account) => account.kind === 'mistral-sub')
  if (!sub) return { connections, subMenu: undefined }
  const menu = await lechatMenu(sub)
  connections = await readConnections(userId)
  const current = connections.accounts.find((account) => account.kind === 'mistral-sub')
  const subMenu =
    current &&
    !isSignedOut(current) &&
    current.connectedAt === sub.connectedAt &&
    current.accountId === sub.accountId &&
    current.plan === sub.plan
      ? menu
      : undefined
  return { connections, subMenu }
}

/** A CLI agent's menu: its own default first, then what its CLI listed (and
 *  the model it is set to, should a later listing have dropped it). */
export function cliAgentModels(agent: CliAgentId, preference: CliAgentPreference): AgentRunner['models'] {
  const name = CLI_AGENT_NAMES[agent]
  const ids = preference.models.includes(preference.model)
    ? preference.models
    : [preference.model, ...preference.models]
  return [
    { id: CLI_DEFAULT_MODEL, name: `${name} default`, blurb: `Whatever model your ${name} is set to.` },
    ...ids.filter((id) => id !== CLI_DEFAULT_MODEL).map(cliModelOption),
  ]
}

export async function listRunners(userId: string): Promise<AgentRunners> {
  const { connections, subMenu } = await connectionsWithMenu(userId)
  const runners: AgentRunner[] = []
  const { plan } = connections
  if (plan.enabled) {
    runners.push({
      provider: 'claude-local',
      name: RUNNER_NAMES['claude-local'],
      online: localAgentRuns.online(userId),
      model: plan.model,
      ...(plan.effort ? { effort: plan.effort } : {}),
      models: CLAUDE_MODELS,
      efforts: CLAUDE_EFFORT_OPTIONS,
    })
  }
  const cli = connections.cli ?? NO_CLI_AGENTS
  for (const agent of CLI_AGENTS) {
    if (!cli[agent].enabled) continue
    runners.push({
      provider: cliAgentProvider(agent),
      name: RUNNER_NAMES[cliAgentProvider(agent)],
      online: localAgentRuns.online(userId, agent),
      model: cli[agent].model,
      models: cliAgentModels(agent, cli[agent]),
    })
  }
  for (const account of connections.accounts) {
    if (!account.enabled || !runsAgent(account)) continue
    /* a Le Chat subscription's lineup is the account's live catalog, and its
       effort options are what the selected model's catalog entry supports */
    const models = account.kind === 'mistral-sub' && subMenu ? subMenu : menuFor(account)
    const effort =
      account.kind === 'mistral-sub'
        ? lechatEffortFor(account)
        : takesReasoningEffort(account.kind)
          ? effortFor(account)
          : undefined
    const modelEfforts = models.find((m) => m.id === accountModelFor(account))?.efforts
    const efforts = effort ? reasoningEffortOptions(effort, modelEfforts) : undefined
    runners.push({
      provider: account.kind,
      name: nameOf(account),
      ...(account.email ? { email: account.email } : {}),
      ...(isSignedOut(account) ? { signedOut: true as const } : {}),
      model: accountModelFor(account),
      ...(effort ? { effort } : {}),
      models: models.map(({ id, name, blurb, efforts }) => ({ id, name, blurb, ...(efforts ? { efforts } : {}) })),
      ...(efforts ? { efforts } : {}),
    })
  }
  const fallback = geminiCloudWorkerFor(userId) ? ('gemini-cloud' as const) : connections.default
  return { runners, ...(fallback ? { default: fallback } : {}) }
}

/** What the Settings pane renders: every connected account, on or off, and
 *  which connection is the default. Every account route answers with it, so
 *  the pane re-renders straight from the response. */
export interface AccountsView {
  accounts: AccountStatus[]
  default?: RunnerProvider
  chatgptEnabled: boolean
  mistralSubEnabled: boolean
  /** the menu per kind: the built-in curated ones, and each connected
   *  custom provider's own list */
  menus: Record<string, ModelOption[]>
  /** whether this server lets people add custom providers at all */
  customProviders: boolean
}

export async function accountsView(userId: string): Promise<AccountsView> {
  const { connections, subMenu } = await connectionsWithMenu(userId)
  return {
    accounts: connections.accounts.map(statusOf),
    ...(connections.default ? { default: connections.default } : {}),
    chatgptEnabled: chatgptConnectEnabled(),
    mistralSubEnabled: mistralSubConnectEnabled(),
    menus: {
      ...MODEL_MENUS,
      /* a connected Le Chat subscription's menu is its live catalog (hosted
         third-party models included), cached server-side */
      ...(subMenu ? { 'mistral-sub': subMenu } : {}),
      ...Object.fromEntries(connections.accounts.flatMap((a) => (a.custom ? [[a.kind, customMenu(a.custom)]] : []))),
    },
    customProviders: customProvidersEnabled(),
  }
}
