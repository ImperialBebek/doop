import type { ModelKeyKind } from '../../../shared/api/modelAccounts.ts'
import { getAccount, save } from './rows.ts'

/* Check only the key's shape here. The first request establishes whether the provider accepts it. */
const KEY_SHAPES: Record<ModelKeyKind, { test(key: string): boolean; hint: string }> = {
  'openai-key': {
    test: (key) => key.startsWith('sk-'),
    hint: 'That does not look like an OpenAI API key (they start with "sk-")',
  },
  'anthropic-key': {
    test: (key) => key.startsWith('sk-ant-') && !/\s/.test(key),
    hint: 'That does not look like an Anthropic API key (they start with "sk-ant-")',
  },
  'openrouter-key': {
    test: (key) => key.startsWith('sk-or-') && !/\s/.test(key),
    hint: 'That does not look like an OpenRouter API key (they start with "sk-or-")',
  },
  'gemini-key': {
    /* Avoid requiring a provider-specific prefix that may change. */
    test: (key) => key.length >= 30 && !/\s/.test(key),
    hint: 'That does not look like a Gemini API key (a long single token, usually starting with "AIza")',
  },
  'deepseek-key': {
    test: (key) => key.startsWith('sk-') && key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a DeepSeek API key (they start with "sk-")',
  },
  'kimi-key': {
    test: (key) => key.startsWith('sk-') && key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Kimi API key (they start with "sk-")',
  },
  'kimi-code': {
    test: (key) => key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Kimi Code key (copy it from the Kimi Code console)',
  },
  'mistral-key': {
    test: (key) => key.length >= 20 && !/\s/.test(key),
    hint: 'That does not look like a Mistral API key (copy it from the Mistral console, La Plateforme)',
  },
}

export const KEY_KINDS = Object.keys(KEY_SHAPES) as ModelKeyKind[]

export async function connectKey(userId: string, kind: ModelKeyKind, apiKey: string): Promise<void> {
  const key = apiKey.trim()
  const shape = KEY_SHAPES[kind]
  if (!shape.test(key)) throw new Error(shape.hint)
  const previous = await getAccount(userId, kind)
  await save({
    userId,
    kind,
    apiKey: key,
    /* Preserve the model and effort when rotating a key. */
    ...(previous ? { model: previous.model, effort: previous.effort } : {}),
  })
}
