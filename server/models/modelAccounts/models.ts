import type { RunnerPick } from '../../../shared/agentRunner.ts'
import type { CustomModel, CustomProviderConfig } from '../../../shared/customProvider.ts'
import {
  DEEPSEEK_MODELS,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_LECHAT_MODEL,
  GEMINI_MODELS,
  KIMI_CODE_MODELS,
  KIMI_MODELS,
  LECHAT_MODELS,
  MISTRAL_MODELS,
  OPENROUTER_MODELS,
  type AccountKindName,
  type ModelOption,
} from '../../../shared/modelMenu.ts'
import { env } from '../../env.ts'
import { CLAUDE_API_MODEL, GEMINI_API_MODEL, OPENAI_API_MODEL } from '../modelCatalog.ts'
import { effortFor, modelFor } from '../openaiAgent.ts'
import { isAccountEffort, isBuiltinAccountKind, takesReasoningEffort, type ModelAccount } from './account.ts'
import { cachedLechatMenu } from './lechatCatalog.ts'

const DEFAULT_OPENROUTER = env.DOOP_AGENT_OPENROUTER_MODEL
const DEFAULT_GEMINI = env.DOOP_AGENT_GEMINI_MODEL
const DEFAULT_DEEPSEEK = env.DOOP_AGENT_DEEPSEEK_MODEL
const DEFAULT_KIMI = env.DOOP_AGENT_KIMI_MODEL
const DEFAULT_KIMI_CODE = env.DOOP_AGENT_KIMI_CODE_MODEL
const DEFAULT_MISTRAL = env.DOOP_AGENT_MISTRAL_MODEL

/* Restrict these providers to models with known vision support. Catalogs can include non-chat models. */
const ROSTERS: Partial<Record<AccountKindName, ModelOption[]>> = {
  'openrouter-key': OPENROUTER_MODELS,
  'deepseek-key': DEEPSEEK_MODELS,
  'kimi-key': KIMI_MODELS,
  'kimi-code': KIMI_CODE_MODELS,
  'mistral-key': MISTRAL_MODELS,
}

function rosterPolicy(roster: ModelOption[], fallback: string) {
  return {
    resolve: (model?: string) => model || fallback,
    isKnown: (model: string) => roster.some((option) => option.id === model),
  }
}

interface ModelPolicy {
  resolve(model?: string): string
  isKnown(model: string): boolean
}

const MODEL_POLICY: Record<AccountKindName, ModelPolicy> = {
  /* A catalog may lag a valid model ID. The provider makes the final check. */
  chatgpt: { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  'openai-key': { resolve: (model) => modelFor({ model }), isKnown: (model) => OPENAI_API_MODEL.test(model) },
  /* Older builds stored aliases that the Messages API cannot use. */
  'anthropic-key': {
    resolve: (model) => (model && CLAUDE_API_MODEL.test(model) ? model : DEFAULT_ANTHROPIC_MODEL),
    isKnown: (model) => CLAUDE_API_MODEL.test(model),
  },
  'openrouter-key': rosterPolicy(OPENROUTER_MODELS, DEFAULT_OPENROUTER),
  'gemini-key': {
    resolve: (model) => model || DEFAULT_GEMINI,
    isKnown: (model) => GEMINI_API_MODEL.test(model),
  },
  'deepseek-key': rosterPolicy(DEEPSEEK_MODELS, DEFAULT_DEEPSEEK),
  'kimi-key': rosterPolicy(KIMI_MODELS, DEFAULT_KIMI),
  'kimi-code': rosterPolicy(KIMI_CODE_MODELS, DEFAULT_KIMI_CODE),
  'mistral-key': rosterPolicy(MISTRAL_MODELS, DEFAULT_MISTRAL),
  'mistral-sub': rosterPolicy(LECHAT_MODELS, DEFAULT_LECHAT_MODEL),
}

/* Fall back to the first configured model if the saved choice was removed. */
function customPolicy(config: CustomProviderConfig): ModelPolicy {
  const isKnown = (model: string) => config.models.some((option) => option.id === model)
  return {
    resolve: (model) => (model && isKnown(model) ? model : (config.models[0]?.id ?? '')),
    isKnown,
  }
}

type PolicySubject = Pick<ModelAccount, 'kind' | 'custom' | 'userId'> &
  Partial<Pick<ModelAccount, 'accountId' | 'plan' | 'connectedAt'>>

function policyFor(account: PolicySubject): ModelPolicy {
  if (account.kind === 'mistral-sub') return mistralSubPolicy(account)
  if (isBuiltinAccountKind(account.kind)) return MODEL_POLICY[account.kind]
  if (!account.custom) throw new Error(`${account.kind} has no provider description`)
  return customPolicy(account.custom)
}

function mistralSubPolicy(account: PolicySubject): ModelPolicy {
  const menu = () => cachedLechatMenu(account) ?? LECHAT_MODELS
  const isKnown = (model: string) => LECHAT_MODELS.some((o) => o.id === model) || menu().some((o) => o.id === model)
  return {
    /* A saved choice outlives this process's catalog cache. An unavailable
       model must fail explicitly, never silently run a different one. */
    resolve: (model) => model || DEFAULT_LECHAT_MODEL,
    isKnown,
  }
}

export function accountModelFor(account: PolicySubject & Pick<ModelAccount, 'model'>): string {
  return policyFor(account).resolve(account.model)
}

export function isKnownAccountModel(account: PolicySubject, model: string): boolean {
  return policyFor(account).isKnown(model)
}

export function customModelFor(account: ModelAccount): CustomModel | undefined {
  const model = accountModelFor(account)
  return account.custom?.models.find((option) => option.id === model)
}

/** Apply the card's choices to this run only. */
export function accountWithPick(account: ModelAccount, pick: RunnerPick | undefined): ModelAccount {
  if (!pick || pick.provider !== account.kind) return account
  return {
    ...account,
    ...(pick.model && (account.kind === 'mistral-sub' || isKnownAccountModel(account, pick.model))
      ? { model: pick.model }
      : {}),
    ...(takesReasoningEffort(account.kind) && isAccountEffort(account.kind, pick.effort)
      ? { effort: pick.effort }
      : {}),
  }
}

/** For roster-based providers, assume unknown models cannot accept screenshots. */
export function accountVisionFor(account: PolicySubject & Pick<ModelAccount, 'model'>): boolean {
  const model = accountModelFor(account)
  if (account.kind === 'mistral-sub') return lechatModelFor(account)?.vision ?? false
  if (account.custom) return account.custom.models.find((option) => option.id === model)?.vision ?? false
  if (!isBuiltinAccountKind(account.kind)) return false
  const roster = ROSTERS[account.kind]
  const menu = roster ?? (account.kind === 'gemini-key' ? GEMINI_MODELS : null)
  if (!menu) return true
  const option = menu.find((entry) => entry.id === model)
  if (option) return option.vision
  return !roster
}

export function lechatModelFor(account: PolicySubject & Pick<ModelAccount, 'model'>): ModelOption | undefined {
  const menu = cachedLechatMenu(account) ?? LECHAT_MODELS
  return menu.find((option) => option.id === accountModelFor(account))
}

/** A saved effort may be unavailable on the newly selected model. */
export function lechatEffortFor(account: ModelAccount): string | undefined {
  const supported = lechatModelFor(account)?.efforts
  if (!supported?.length) return undefined
  const want = effortFor(account)
  if (supported.includes(want)) return want
  return supported.includes('high') ? 'high' : supported.at(-1)
}
