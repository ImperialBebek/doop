import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { env } from '../env.ts'
import type { ModelAccount } from './modelAccounts.ts'
import type { ModelCatalog } from '../../shared/api/modelAccounts.ts'
import {
  ACCOUNT_KIND_LABELS,
  openaiDisplayName,
  openaiGeneration,
  openaiModelName,
  type AccountKindName,
  type ModelOption,
} from '../../shared/modelMenu.ts'

/* the output budget resident.ts asks for per turn; a model capped lower would 400 */
const TURN_OUTPUT_TOKENS = 16_000

/** Filter incompatible models before offering them to the agent. */
export const CLAUDE_API_MODEL = /^claude-[a-z0-9][a-z0-9.-]{0,98}$/
export const OPENAI_API_MODEL = /^(?:gpt-(?:[5-9]|\d{2,})|o[1-9])[a-z0-9.-]{0,98}$/
export const GEMINI_API_MODEL = /^gemini-[a-z0-9][a-z0-9.-]{0,98}$/

/* catalog entries that are not a chat model the agent could drive */
const NOT_AN_AGENT_MODEL = /realtime|audio|tts|transcribe|embedding|image|moderation|search|instruct|chat|live|robotics/

class CatalogAccessError extends Error {}

/** Provider response bodies can contain sensitive data. Expose only the status on failure. */
async function fetchCatalog(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { headers, signal, redirect: 'error' })
  if (!res.ok) {
    await res.body?.cancel()
    if (res.status === 401 || res.status === 403) throw new CatalogAccessError()
    throw new Error(`catalog request failed with ${res.status}`)
  }
  return res.json()
}

async function anthropicModels(apiKey: string, signal: AbortSignal): Promise<ModelOption[]> {
  const client = new Anthropic({ apiKey, maxRetries: 0 })
  const models: (ModelOption & { createdAt: string })[] = []
  try {
    for await (const model of client.models.list({ limit: 1000 }, { signal })) {
      if (!CLAUDE_API_MODEL.test(model.id)) continue
      if (model.capabilities && !model.capabilities.image_input.supported) continue
      if (model.max_tokens != null && model.max_tokens < TURN_OUTPUT_TOKENS) continue
      models.push({ id: model.id, name: model.display_name, blurb: '', vision: true, createdAt: model.created_at })
    }
  } catch (error) {
    if (error instanceof Anthropic.APIError && (error.status === 401 || error.status === 403))
      throw new CatalogAccessError()
    throw error
  }
  return models
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
    .map(({ createdAt: _createdAt, ...model }) => model)
}

const openaiPage = z.object({ data: z.array(z.object({ id: z.string(), created: z.number() }).loose()) })

/** The catalog omits capabilities. The transport requires reasoning support. */
async function openaiModels(apiKey: string, signal: AbortSignal): Promise<ModelOption[]> {
  const page = openaiPage.parse(
    await fetchCatalog(new URL(env.OPENAI_MODELS_URL), { Authorization: `Bearer ${apiKey}` }, signal),
  )
  return page.data
    .filter((model) => OPENAI_API_MODEL.test(model.id) && !NOT_AN_AGENT_MODEL.test(model.id))
    .sort((a, b) => b.created - a.created || a.id.localeCompare(b.id))
    .map((model) => ({ id: model.id, name: openaiModelName(model.id), blurb: '', vision: true }))
}

const geminiPage = z.object({
  models: z.array(
    z
      .object({
        name: z.string(),
        displayName: z.string().optional(),
        supportedGenerationMethods: z.array(z.string()).default([]),
        outputTokenLimit: z.number().optional(),
      })
      .loose(),
  ),
  nextPageToken: z.string().optional(),
})

async function geminiModels(apiKey: string, signal: AbortSignal): Promise<ModelOption[]> {
  const models: ModelOption[] = []
  const url = new URL(env.GEMINI_MODELS_URL)
  url.searchParams.set('pageSize', '1000')
  for (let pages = 0; pages < 20; pages++) {
    const page = geminiPage.parse(await fetchCatalog(url, { 'x-goog-api-key': apiKey }, signal))
    for (const model of page.models) {
      const id = model.name.replace(/^models\//, '')
      if (!GEMINI_API_MODEL.test(id) || NOT_AN_AGENT_MODEL.test(id)) continue
      if (!model.supportedGenerationMethods.includes('generateContent')) continue
      if (model.outputTokenLimit != null && model.outputTokenLimit < TURN_OUTPUT_TOKENS) continue
      models.push({ id, name: model.displayName || id, blurb: '', vision: true })
    }
    if (!page.nextPageToken) return models
    url.searchParams.set('pageToken', page.nextPageToken)
  }
  throw new Error('Gemini catalog did not end')
}

const codexPage = z.object({
  models: z.array(
    z
      .object({
        slug: z.string(),
        display_name: z.string().optional(),
        description: z.string().optional(),
        visibility: z.string().optional(),
        input_modalities: z.array(z.string()).default([]),
      })
      .loose(),
  ),
})

/** Keep the account's own catalog order because this endpoint supplies no release dates. */
async function chatgptModels(account: ModelAccount, signal: AbortSignal): Promise<ModelOption[]> {
  if (!account.accessToken) throw new CatalogAccessError()
  const url = new URL(env.CHATGPT_MODELS_URL)
  url.searchParams.set('client_version', env.CHATGPT_CODEX_CLIENT_VERSION)
  const page = codexPage.parse(
    await fetchCatalog(
      url,
      {
        Authorization: `Bearer ${account.accessToken}`,
        'User-Agent': env.CHATGPT_AUTH_USER_AGENT,
        originator: env.CHATGPT_ORIGINATOR,
        ...(account.accountId ? { 'chatgpt-account-id': account.accountId } : {}),
      },
      signal,
    ),
  )
  return page.models
    .filter(
      (model) =>
        (model.visibility ?? 'list') === 'list' &&
        model.input_modalities.includes('text') &&
        model.input_modalities.includes('image') &&
        OPENAI_API_MODEL.test(model.slug) &&
        !NOT_AN_AGENT_MODEL.test(model.slug),
    )
    .map((model) => ({
      id: model.slug,
      name: openaiDisplayName(model.slug, model.display_name),
      blurb: model.description ?? '',
      vision: true,
    }))
}

const keyed =
  (load: (apiKey: string, signal: AbortSignal) => Promise<ModelOption[]>): Loader =>
  (account, signal) => {
    if (!account.apiKey) throw new CatalogAccessError()
    return load(account.apiKey, signal)
  }

type Loader = (account: ModelAccount, signal: AbortSignal) => Promise<ModelOption[]>

const LOADERS: Partial<Record<AccountKindName, Loader>> = {
  chatgpt: chatgptModels,
  'anthropic-key': keyed(anthropicModels),
  'openai-key': keyed(openaiModels),
  'gemini-key': keyed(geminiModels),
}

/* How new a model's generation is, for the providers whose ids say it. */
type Generation = (id: string) => readonly number[]

const GENERATIONS: Partial<Record<AccountKindName, Generation>> = {
  chatgpt: openaiGeneration,
  'openai-key': openaiGeneration,
}

/** Descending, element by element: [6, 2] before [6, 1] before [6, 0]. */
function newerFirst(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const order = (b[i] ?? 0) - (a[i] ?? 0)
    if (order) return order
  }
  return 0
}

/** Never recommend a model missing from the account's live catalog. */
export function mergeCatalog(curated: ModelOption[], live: ModelOption[], generation?: Generation): ModelOption[] {
  const liveById = new Map(live.map((model) => [model.id, model]))
  const recommended = curated.flatMap((option) => {
    if (!liveById.delete(option.id)) return []
    return [{ ...option, recommended: true }]
  })
  const merged = [...recommended, ...liveById.values()]
  /* the sort is stable, so each generation keeps the order above */
  return generation ? merged.sort((a, b) => newerFirst(generation(a.id), generation(b.id))) : merged
}

export async function modelCatalogFor(account: ModelAccount, curated: ModelOption[]): Promise<ModelCatalog> {
  /* For custom providers the configured list is authoritative. */
  if (account.custom) return { models: curated, live: true }
  const kind = account.kind as AccountKindName
  const load = LOADERS[kind]
  const label = ACCOUNT_KIND_LABELS[kind]
  if (!load) return { models: curated, live: false }
  try {
    const models = mergeCatalog(curated, await load(account, AbortSignal.timeout(8_000)), GENERATIONS[kind])
    /* Keep the picker usable when the provider reports no eligible models. */
    if (!models.length) {
      return {
        models: curated,
        live: false,
        error: `${label} listed no models the agent can run. Showing the built-in list.`,
      }
    }
    return { models, live: true }
  } catch (error) {
    return {
      models: curated,
      live: false,
      error:
        error instanceof CatalogAccessError
          ? `${label} rejected the connected key. Reconnect it to see its models.`
          : `Could not load models from ${label}. Showing the built-in list.`,
    }
  }
}
