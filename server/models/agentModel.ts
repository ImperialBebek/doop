import { env } from '../env.ts'
import {
  DESCRIBER_ANTHROPIC_MODEL,
  DESCRIBER_MISTRAL_MODEL,
  DESCRIBER_MODELS,
  type AccountKindName,
} from '../../shared/modelMenu.ts'
import { localProviderOn, readConnections, usableAccount, type Connections } from './agentDefaults.ts'
import { NO_CLI_AGENTS } from './cliAgentPreferences.ts'
import { geminiCloudRuns, geminiCloudWorkerFor } from './geminiCloudRuns.ts'
import { localAgentRuns, type LocalHarnessRequest } from './localAgentRuns.ts'
import {
  CLI_AGENT_NAMES,
  CLI_DEFAULT_MODEL,
  cliAgentOf,
  isClaudeEffort,
  isClaudeModel,
  localAgentKindOf,
  type CliAgentProvider,
  type LocalAgentResult,
} from '../../shared/localAgent.ts'
import type { RunnerPick } from '../../shared/agentRunner.ts'
import Anthropic from '@anthropic-ai/sdk'
import {
  withFreshToken,
  accountModelFor,
  accountVisionFor,
  accountWithPick,
  customModelFor,
  lechatEffortFor,
  lechatMenu,
  lechatModelFor,
} from './modelAccounts.ts'
import type { ModelAccount } from './modelAccounts.ts'
import type { ModelAccountKind } from '../../shared/api/modelAccounts.ts'
import { customProviderFetch } from './customProviderFetch.ts'
import { isCustomProviderKind, type CustomModel, type CustomProviderConfig } from '../../shared/customProvider.ts'
import {
  ModelAuthError,
  ModelConfigurationError,
  ModelUnavailableError,
  effortFor,
  runAzureTurn,
  runOpenAiTurn,
} from './openaiAgent.ts'
import type { StopReason, TurnBlock } from './openaiAgent.ts'
import {
  IMAGE_OMITTED_NOTE,
  deepseekConfig,
  geminiConfig,
  kimiCodeConfig,
  kimiConfig,
  lechatConfig,
  mistralConfig,
  openrouterConfig,
  runChatCompletionsTurn,
  type ChatCompletionsConfig,
} from './chatCompletionsAgent.ts'

export type ServerProvider = 'anthropic' | 'azure' | 'mistral'
type Provider = ServerProvider | ModelAccountKind | 'claude-local' | CliAgentProvider | 'gemini-cloud'

export interface AgentTurnRequest {
  /** ordered system blocks; `cache` marks an Anthropic cache breakpoint */
  system: { text: string; cache?: boolean }[]
  tools: Anthropic.Tool[]
  messages: Anthropic.MessageParam[]
  maxTokens: number
  /** aborts the turn mid-generation: the run's work was stopped */
  signal?: AbortSignal
}

export interface AgentTurnResult {
  content: TurnBlock[]
  stop_reason: StopReason
}

export interface AgentModel {
  provider: Provider
  /** for logs and the canvas status line, e.g. "ChatGPT (gpt-5)" */
  label: string
  /** the user whose account pays, when it isn't the server's key */
  userId?: string
  /** Omitted means vision is supported. Set false to strip images before sending. */
  vision?: boolean
  runHarness?: (req: LocalHarnessRequest) => Promise<LocalAgentResult>
  run(req: AgentTurnRequest): Promise<AgentTurnResult>
}

export { ModelAuthError, ModelConfigurationError, ModelUnavailableError }

const ANTHROPIC_MODEL = env.DOOP_AGENT_MODEL

let anthropic: Anthropic | null = null

function anthropicTier(model: string = ANTHROPIC_MODEL): AgentModel | null {
  if (!env.ANTHROPIC_API_KEY) {
    warnOnce(
      '[doop-agent] ANTHROPIC_API_KEY not set — the free Doop Agent tier is off. Users who connect a model account of their own still get the agent; everyone else sees queued cards and @mentions go unpicked. See README → "The Doop Agent".',
    )
    return null
  }
  if (!anthropic) anthropic = new Anthropic()
  const client = anthropic
  return {
    provider: 'anthropic',
    label: `Doop (${model})`,
    run: (req) => runAnthropicTurn(client, model, req),
  }
}

/** Large token budgets can require streaming. SSE pings keep proxies from closing an idle connection. */
export async function runAnthropicTurn(
  client: Anthropic,
  model: string,
  req: AgentTurnRequest,
): Promise<AgentTurnResult> {
  const res = await client.messages
    .stream(
      {
        model,
        max_tokens: req.maxTokens,
        system: req.system.map((block) => ({
          type: 'text' as const,
          text: block.text,
          ...(block.cache ? { cache_control: { type: 'ephemeral' as const } } : {}),
        })),
        tools: req.tools,
        messages: req.messages,
      },
      { signal: req.signal },
    )
    .finalMessage()
  const stop: StopReason =
    res.stop_reason === 'refusal'
      ? 'refusal'
      : res.stop_reason === 'max_tokens'
        ? 'max_tokens'
        : res.stop_reason === 'tool_use'
          ? 'tool_use'
          : 'end_turn'
  return { content: res.content as TurnBlock[], stop_reason: stop }
}

function azureTier(): AgentModel | null {
  const endpoint = env.AZURE_OPENAI_ENDPOINT
  const deployment = env.AZURE_OPENAI_DEPLOYMENT
  const apiKey = env.AZURE_OPENAI_API_KEY
  if (!endpoint || !deployment || !apiKey) {
    warnOnce(
      '[doop-agent] DOOP_AGENT_PROVIDER=azure needs AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_DEPLOYMENT and AZURE_OPENAI_API_KEY — the free Doop Agent tier is off until all three are set.',
    )
    return null
  }
  const config = { endpoint, deployment, apiKey }
  return {
    provider: 'azure',
    label: `Doop (${deployment})`,
    async run(req) {
      try {
        return await runAzureTurn(config, {
          system: joinSystem(req),
          tools: req.tools,
          messages: req.messages,
          maxTokens: req.maxTokens,
          signal: req.signal,
        })
      } catch (err) {
        /* Server credential failures must never ask the requester to reconnect. */
        if (err instanceof ModelAuthError) {
          throw new Error(
            'Azure OpenAI rejected this server’s credentials — check AZURE_OPENAI_API_KEY and AZURE_OPENAI_DEPLOYMENT',
            { cause: err },
          )
        }
        throw err
      }
    },
  }
}

/** A user-controlled endpoint would let requests reach the server's private network. */
function mistralTier(model: string = env.DOOP_AGENT_MISTRAL_MODEL): AgentModel | null {
  if (!env.MISTRAL_API_KEY) {
    warnOnce(
      '[doop-agent] DOOP_AGENT_PROVIDER=mistral needs MISTRAL_API_KEY — the free Doop Agent tier is off. Users who connect a model account of their own still get the agent. See README → "The Doop Agent".',
    )
    return null
  }
  const apiKey = env.MISTRAL_API_KEY
  return {
    provider: 'mistral',
    label: `Doop (${model})`,
    vision: true,
    async run(req) {
      try {
        return await runChatCompletionsTurn(mistralConfig(apiKey, model, true), {
          system: joinSystem(req),
          tools: req.tools,
          messages: req.messages,
          maxTokens: req.maxTokens,
          signal: req.signal,
        })
      } catch (err) {
        if (err instanceof ModelAuthError) {
          throw new Error('Mistral rejected this server’s credentials — check MISTRAL_API_KEY', { cause: err })
        }
        throw err
      }
    },
  }
}

const serverTiers: Record<ServerProvider, () => AgentModel | null> = {
  anthropic: anthropicTier,
  azure: azureTier,
  mistral: mistralTier,
}

/* an unknown DOOP_AGENT_PROVIDER fails at boot (server/env.ts) */
function serverProvider(): ServerProvider {
  return env.DOOP_AGENT_PROVIDER
}

export function serverTierInfo(): { provider: ServerProvider; ready: boolean } {
  const provider = serverProvider()
  return { provider, ready: serverTiers[provider]() !== null }
}

const warnedAbout = new Set<string>()
function warnOnce(message: string) {
  if (warnedAbout.has(message)) return
  warnedAbout.add(message)
  console.log(message)
}

const BYO_LABELS: Record<AccountKindName, string> = {
  chatgpt: 'ChatGPT',
  'openai-key': 'OpenAI',
  'anthropic-key': 'Claude API',
  'openrouter-key': 'OpenRouter',
  'gemini-key': 'Gemini',
  'deepseek-key': 'DeepSeek',
  'kimi-key': 'Kimi',
  'kimi-code': 'Kimi Code',
  'mistral-key': 'Mistral',
  'mistral-sub': 'Le Chat',
}

/* the account kinds that run on the Chat Completions transport */
const CHAT_COMPLETIONS_CONFIGS: Partial<
  Record<AccountKindName, (apiKey: string, model: string, vision: boolean) => ChatCompletionsConfig>
> = {
  'openrouter-key': openrouterConfig,
  'gemini-key': geminiConfig,
  'deepseek-key': deepseekConfig,
  'kimi-key': kimiConfig,
  'kimi-code': kimiCodeConfig,
  'mistral-key': mistralConfig,
}

/* Only Anthropic understands the cache breakpoints. */
function joinSystem(req: AgentTurnRequest): string {
  return req.system.map((block) => block.text).join('\n\n')
}

/** Where a custom provider's turns go and with what credentials. */
export interface CustomTarget {
  config: CustomProviderConfig
  apiKey?: string
  headers?: Record<string, string>
}

export const CUSTOM_ANTHROPIC_VERSION = '2023-06-01'

export function customTurn(target: CustomTarget, model: CustomModel): AgentModel['run'] {
  const { config, apiKey, headers = {} } = target
  const budget = (req: AgentTurnRequest) => Math.min(req.maxTokens, model.maxOutputTokens ?? req.maxTokens)
  if (config.apiType === 'anthropic') {
    const client = new Anthropic({
      apiKey: apiKey || null,
      baseURL: config.baseUrl,
      fetch: customProviderFetch,
      /*
       * Explicitly omit unused auth headers so the SDK cannot send server credentials to a custom endpoint.
       * Match the API version and key header used for discovery.
       */
      defaultHeaders: {
        'anthropic-version': CUSTOM_ANTHROPIC_VERSION,
        Authorization: null,
        ...(apiKey ? { 'X-Api-Key': apiKey } : {}),
        ...headers,
        ...(apiKey ? {} : { 'X-Api-Key': null }),
      },
    })
    return async (req) => {
      try {
        return await runAnthropicTurn(client, model.id, {
          ...req,
          messages: model.vision ? req.messages : withoutImages(req.messages),
          maxTokens: budget(req),
        })
      } catch (error) {
        if (error instanceof Anthropic.APIError && (error.status === 401 || error.status === 403)) {
          throw new ModelAuthError(`${config.name} rejected the API key. Update it in Settings.`)
        }
        throw error
      }
    }
  }
  const chat: ChatCompletionsConfig = {
    url: `${config.baseUrl}/chat/completions`,
    headers: { ...headers, ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    model: model.id,
    label: config.name,
    vision: model.vision,
    ...(config.echoReasoning ? { echoReasoning: true } : {}),
    ...(config.tokenParam ? { tokenParam: config.tokenParam } : {}),
    fetch: customProviderFetch,
  }
  return (req) =>
    runChatCompletionsTurn(chat, {
      system: joinSystem(req),
      tools: req.tools,
      messages: req.messages,
      maxTokens: budget(req),
      signal: req.signal,
    })
}

/** Text-only providers also reject images nested inside tool results. */
export function withoutImages(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const note = { type: 'text' as const, text: IMAGE_OMITTED_NOTE }
  return messages.map((message) => {
    /* a mid-conversation system message is text only: nothing to swap */
    if (message.role === 'system' || typeof message.content === 'string') return message
    return {
      ...message,
      content: message.content.map((block) => {
        if (block.type === 'image') return note
        if (block.type === 'tool_result' && Array.isArray(block.content)) {
          return { ...block, content: block.content.map((part) => (part.type === 'image' ? note : part)) }
        }
        return block
      }),
    }
  })
}

function customModel(account: ModelAccount): AgentModel {
  const config = account.custom
  const model = customModelFor(account)
  if (!config || !model) throw new ModelConfigurationError('Add a model to this custom provider in Settings.')
  return {
    provider: account.kind,
    label: `${config.name} (${model.id})`,
    userId: account.userId,
    vision: model.vision,
    run: customTurn(
      {
        config,
        ...(account.apiKey ? { apiKey: account.apiKey } : {}),
        ...(account.headers ? { headers: account.headers } : {}),
      },
      model,
    ),
  }
}

function byoModel(account: ModelAccount): AgentModel {
  const kind = account.kind
  if (isCustomProviderKind(kind)) return customModel(account)
  if (kind === 'anthropic-key') {
    if (!account.apiKey) throw new ModelAuthError('Reconnect your Claude API key in Settings.')
    const client = new Anthropic({ apiKey: account.apiKey })
    const model = accountModelFor(account)
    return {
      provider: account.kind,
      label: `Claude API (${model})`,
      userId: account.userId,
      async run(req) {
        try {
          return await runAnthropicTurn(client, model, req)
        } catch (error) {
          if (
            error instanceof Anthropic.APIError &&
            (error.status === 400 || error.status === 404) &&
            /anthropic-workspace-id|workspace/i.test(error.message)
          ) {
            throw new ModelConfigurationError(
              'Create an Anthropic API key scoped to one workspace, then use Rotate key in Settings → Claude API key and retry.',
            )
          }
          if (error instanceof Anthropic.APIError && (error.status === 401 || error.status === 403)) {
            throw new ModelAuthError('Anthropic rejected your API key. Reconnect it in Settings.')
          }
          throw error
        }
      },
    }
  }
  if (kind === 'mistral-sub') {
    /* a Le Chat subscription: the refreshed id token is the bearer and the
       tenant headers come from the sign-in */
    const model = accountModelFor(account)
    const option = lechatModelFor(account)
    const effort = lechatEffortFor(account)
    return {
      provider: account.kind,
      label: `Le Chat (${model}${effort ? `, ${effort} effort` : ''})`,
      userId: account.userId,
      vision: option?.vision ?? false,
      async run(req) {
        const live = await withFreshToken(account)
        /* Surface provider errors on the claimed task. */
        if (!option)
          throw new ModelUnavailableError(`Le Chat model ${model} is unavailable. Refresh the model list and retry.`)
        if (!live.accessToken || !live.accountId || !live.plan) {
          throw new ModelAuthError('Reconnect your Le Chat subscription in Settings.')
        }
        return runChatCompletionsTurn(
          lechatConfig(live.accessToken, live.accountId, live.plan, model, option.vision, effort),
          {
            system: joinSystem(req),
            tools: req.tools,
            messages: req.messages,
            maxTokens: req.maxTokens,
            signal: req.signal,
          },
        )
      },
    }
  }
  const chatCompletionsConfig = CHAT_COMPLETIONS_CONFIGS[kind]
  if (chatCompletionsConfig) {
    if (!account.apiKey) throw new ModelAuthError(`Reconnect your ${BYO_LABELS[kind]} key in Settings.`)
    const model = accountModelFor(account)
    const vision = accountVisionFor(account)
    const config = chatCompletionsConfig(account.apiKey, model, vision)
    return {
      provider: account.kind,
      label: `${BYO_LABELS[kind]} (${model})`,
      userId: account.userId,
      vision,
      run: (req) =>
        runChatCompletionsTurn(config, {
          system: joinSystem(req),
          tools: req.tools,
          messages: req.messages,
          maxTokens: req.maxTokens,
          signal: req.signal,
        }),
    }
  }
  return {
    provider: account.kind,
    label: `${BYO_LABELS[kind]} (${accountModelFor(account)}, ${effortFor(account)} effort)`,
    userId: account.userId,
    async run(req) {
      /* A run can outlast the access token. Refresh per turn. */
      const live = await withFreshToken(account)
      return runOpenAiTurn(live, {
        system: joinSystem(req),
        tools: req.tools,
        messages: req.messages,
        maxTokens: req.maxTokens,
        signal: req.signal,
      })
    },
  }
}

/**
 * Resolve one requester's work at a time. A card's model and effort belong only to the connection it names. Null
 * leaves work queued when no runner is available.
 */
export async function pickModel(payerId?: string, pick?: RunnerPick): Promise<AgentModel | null> {
  if (!payerId) return serverTiers[serverProvider()]()
  const worker = geminiCloudWorkerFor(payerId)
  if (worker) {
    return {
      provider: 'gemini-cloud',
      label: 'Gemini CLI (cloud pilot)',
      userId: payerId,
      runHarness: (req) => geminiCloudRuns.start(payerId, worker, req),
      run: () =>
        Promise.reject(
          new Error('Gemini cloud pilot supports canvas tasks only. Repository imports require a server provider.'),
        ),
    }
  }
  const connections = await readConnections(payerId).catch((err): Connections => {
    console.error('[doop-agent] could not read the connected model accounts', err)
    return { plan: { enabled: false, model: 'default' }, accounts: [], default: undefined }
  })
  const picked =
    pick &&
    (localAgentKindOf(pick.provider)
      ? localProviderOn(connections, pick.provider)
      : usableAccount(connections, pick.provider))
  const provider = picked ? pick.provider : connections.default
  /* the pick's model and effort apply only to the connection it named */
  const own = picked ? pick : undefined
  if (provider === 'claude-local') {
    /* the Plan never hands its work to another connection while the desktop is away */
    if (!localAgentRuns.online(payerId)) return null
    const plan = connections.plan
    const run = {
      model: own && isClaudeModel(own.model) ? own.model : plan.model,
      effort: own && isClaudeEffort(own.effort) ? own.effort : plan.effort,
    }
    return {
      provider: 'claude-local',
      label: `Claude CLI (${run.model}${run.effort ? `, ${run.effort} effort` : ''})`,
      userId: payerId,
      runHarness: (req) => localAgentRuns.start(payerId, run, req),
      run: () =>
        Promise.reject(
          new Error('Repository imports require a server provider. Select your connected account in Settings.'),
        ),
    }
  }
  const cliAgent = cliAgentOf(provider)
  if (cliAgent) {
    /* like the Plan, a CLI agent never hands its work on while the desktop is away */
    if (!localAgentRuns.online(payerId, cliAgent)) return null
    const preference = (connections.cli ?? NO_CLI_AGENTS)[cliAgent]
    /* a pick names a model the CLI listed, or the CLI's own default */
    const listed = (id: string | undefined) => id === CLI_DEFAULT_MODEL || (!!id && preference.models.includes(id))
    const run = { agent: cliAgent, model: own && listed(own.model) ? own.model! : preference.model }
    const name = CLI_AGENT_NAMES[cliAgent]
    return {
      provider: provider as CliAgentProvider,
      label: run.model === CLI_DEFAULT_MODEL ? name : `${name} (${run.model})`,
      userId: payerId,
      runHarness: (req) => localAgentRuns.start(payerId, run, req),
      run: () =>
        Promise.reject(
          new Error('Repository imports require a server provider. Select your connected account in Settings.'),
        ),
    }
  }
  const account = usableAccount(connections, provider)
  if (account) {
    if (account.kind === 'mistral-sub') await lechatMenu(account)
    return byoModel(accountWithPick(account, own))
  }
  return serverTiers[serverProvider()]()
}

/** Null lets image descriptions fall back to the server tier when this account lacks vision. */
export function accountDescriber(account: ModelAccount): AgentModel | null {
  const small: ModelAccount = {
    ...account,
    model: DESCRIBER_MODELS[account.kind] ?? account.model,
    effort: 'low',
  }
  if (!accountVisionFor(small)) return null
  return byoModel(small)
}

export function serverDescriber(provider: ServerProvider = serverProvider()): AgentModel | null {
  if (provider === 'anthropic') return anthropicTier(DESCRIBER_ANTHROPIC_MODEL)
  if (provider === 'mistral') return mistralTier(DESCRIBER_MISTRAL_MODEL)
  return azureTier()
}
