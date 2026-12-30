export interface ModelOption {
  id: string
  name: string
  blurb: string
  /** false = the model cannot see images: runs skip visual review entirely */
  vision: boolean
  /** true on a curated entry the provider's live catalog confirmed */
  recommended?: boolean
  /** the reasoning_effort wire values this model supports, when its catalog
   *  entry lists them (Mistral's /model-catalog does) */
  efforts?: string[]
}

/* a GPT or o-series id: its family and version, then its words, then an
   optional snapshot date (`gpt-6.2-sol-2026-11-01`) */
const OPENAI_ID = /^(gpt-\d+(?:\.\d+)?|o\d+)((?:-[a-z0-9.]+)*?)(-\d{4}-\d{2}-\d{2})?$/

export function openaiModelName(id: string): string {
  const match = OPENAI_ID.exec(id)
  if (!match) return id
  const [, family = '', words = '', date = ''] = match
  return [
    family.replace(/^gpt-/, 'GPT-'),
    ...words
      .split('-')
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1)),
    ...(date ? [date.slice(1)] : []),
  ].join(' ')
}

export function openaiDisplayName(id: string, displayName: string | undefined): string {
  const name = displayName?.trim()
  if (name && name.toLowerCase().replace(/\s+/g, '-') !== id) return name
  return openaiModelName(id)
}

export function openaiGeneration(id: string): [number, number] {
  const match = /^gpt-(\d+)(?:\.(\d+))?/.exec(id)
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : [0, 0]
}

/** Verify image input support before enabling screenshots for a model. */
export const OPENROUTER_MODELS: ModelOption[] = [
  {
    id: 'moonshotai/kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    blurb: 'Moonshot’s flagship — strong agentic design work. A good default.',
    vision: true,
  },
  {
    id: 'moonshotai/kimi-k3',
    name: 'Kimi K3',
    blurb: 'The previous flagship, still dependable.',
    vision: true,
  },
  {
    id: 'moonshotai/kimi-k2.6',
    name: 'Kimi K2.6',
    blurb: 'Older open-weight all-rounder; Moonshot retires it end of 2026.',
    vision: true,
  },
  {
    id: 'moonshotai/kimi-k2.7-code',
    name: 'Kimi K2.7 Code',
    blurb: 'Coding specialist — precise HTML/CSS edits.',
    vision: true,
  },
  {
    id: 'qwen/qwen3.8-max-0902',
    name: 'Qwen3.8 Max',
    blurb: 'Alibaba’s flagship for demanding, multi-step tasks.',
    vision: true,
  },
  { id: 'qwen/qwen3.7-plus', name: 'Qwen3.7 Plus', blurb: 'Multimodal workhorse — fast and dependable.', vision: true },
  {
    id: 'google/gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    blurb: 'Google’s coding and agent workhorse.',
    vision: true,
  },
  {
    id: 'google/gemini-3.7-flash',
    name: 'Gemini 3.7 Flash',
    blurb: 'The previous Flash; Google retired it for 3.8.',
    vision: true,
  },
  { id: 'z-ai/glm-5.3-flash', name: 'GLM-5.3 Flash', blurb: 'Zhipu’s fast tier, with vision.', vision: true },
  {
    id: 'z-ai/glm-5.3',
    name: 'GLM-5.3',
    blurb: 'Zhipu’s flagship. Text-only: no visual review of frames.',
    vision: false,
  },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    blurb: 'Cheap and capable, with vision.',
    vision: true,
  },
  {
    id: 'deepseek/deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    blurb: 'DeepSeek’s strongest. Text-only: no visual review of frames.',
    vision: false,
  },
  { id: 'minimax/minimax-m3', name: 'MiniMax M3', blurb: 'Multimodal agent model from MiniMax.', vision: true },
  { id: 'xiaomi/mimo-v2.6-pro', name: 'MiMo V2.6 Pro', blurb: 'Xiaomi’s multimodal pro tier.', vision: true },
]

export const DEFAULT_OPENROUTER_MODEL = 'moonshotai/kimi-k3.1-pro'

/** Gemini direct (Google AI Studio API key). */
export const GEMINI_MODELS: ModelOption[] = [
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    blurb: 'Google’s everyday Gemini 4 model. A good default for design work.',
    vision: true,
  },
  {
    id: 'gemini-3.1-pro-preview',
    name: 'Gemini 3.1 Pro',
    blurb: 'Google’s reasoning flagship — the most thorough.',
    vision: true,
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    blurb: 'The previous Flash, cheaper per token.',
    vision: true,
  },
]

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen'

/** The catalog lacks vision metadata. Unconfirmed models must stay text-only to avoid failed screenshot requests. */
export const DEEPSEEK_MODELS: ModelOption[] = [
  {
    id: 'deepseek-flash',
    name: 'DeepSeek V4.1 Flash',
    blurb: 'Cheap and capable, with vision. A good default.',
    vision: true,
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    blurb: 'DeepSeek’s strongest. Text-only: no visual review of frames.',
    vision: false,
  },
]

export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash'

export const KIMI_MODELS: ModelOption[] = [
  {
    id: 'kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    blurb: 'Moonshot’s flagship — strong agentic design work.',
    vision: true,
  },
  {
    id: 'kimi-k3.1-pro-highspeed',
    name: 'Kimi K3.1 Pro Highspeed',
    blurb: 'The flagship, faster and pricier per token.',
    vision: true,
  },
  { id: 'kimi-k3', name: 'Kimi K3', blurb: 'The previous flagship, still dependable.', vision: true },
]

export const DEFAULT_KIMI_MODEL = 'kimi-k3.1-pro'

export const KIMI_CODE_MODELS: ModelOption[] = [
  {
    id: 'k3.1-pro',
    name: 'Kimi K3.1 Pro',
    blurb: 'Moonshot’s flagship, on your membership.',
    vision: true,
  },
  {
    id: 'k3.1-pro-highspeed',
    name: 'Kimi K3.1 Pro Highspeed',
    blurb: 'The flagship, faster; uses the plan’s quota quicker.',
    vision: true,
  },
  { id: 'k3', name: 'Kimi K3', blurb: 'The previous flagship, still dependable.', vision: true },
]

export const DEFAULT_KIMI_CODE_MODEL = 'k3.1-pro'

export const MISTRAL_MODELS: ModelOption[] = [
  {
    id: 'mistral-large-4',
    name: 'Mistral Large 4',
    blurb: 'Mistral’s flagship — vision, reasoning and a 1M context. A good default.',
    vision: true,
  },
  {
    id: 'mistral-small-4',
    name: 'Mistral Small 4',
    blurb: 'One model for reasoning, vision and coding — fast and cheap per token.',
    vision: true,
  },
  {
    id: 'ministral-14b-2512',
    name: 'Ministral 14B',
    blurb: 'The largest of Mistral’s open-weight edge line, with vision.',
    vision: true,
  },
]

export const DEFAULT_MISTRAL_MODEL = 'mistral-large-4'

export const LECHAT_MODELS: ModelOption[] = [
  {
    id: 'mistral-large-4-0',
    name: 'Mistral Large 4',
    blurb: 'Mistral’s flagship on your subscription. A good default.',
    vision: true,
    efforts: ['low', 'medium', 'high'],
  },
  {
    id: 'mistral-vibe-cli-latest',
    name: 'Mistral Medium 3.5',
    blurb: 'Mistral’s mid-size model on your subscription, with vision.',
    vision: true,
    efforts: ['none', 'high'],
  },
]

export const DEFAULT_LECHAT_MODEL = 'mistral-large-4-0'

/** ChatGPT ignores the image tool's model field. Only API keys can select specific OpenAI image models. */
export type ImageProvider = 'openai' | 'openai-api' | 'gemini' | 'ark'

export interface ImageModelOption {
  id: string
  name: string
  blurb: string
  provider: ImageProvider
  /** the Settings row it sits in: a family with several entries is one row,
   *  the entry picked from its dropdown by name; the pick is still its id */
  family?: string
}

export const IMAGE_MODELS: ImageModelOption[] = [
  {
    id: 'gpt-image-2',
    name: 'GPT Image 2',
    family: 'GPT Image via ChatGPT subscription',
    blurb: 'ChatGPT picks the model (GPT Image 2 today). Also runs on an OpenAI API key.',
    provider: 'openai',
  },
  {
    id: 'gpt-image-2.6-sunburst',
    name: 'GPT Image 2.6 Sunburst',
    family: 'GPT Image API',
    blurb: 'OpenAI’s newest image model — detailed visual work and editing.',
    provider: 'openai-api',
  },
  {
    id: 'gpt-image-2.6-flare',
    name: 'GPT Image 2.6 Flare',
    family: 'GPT Image API',
    blurb: 'OpenAI’s newest image model, tuned for fast iteration.',
    provider: 'openai-api',
  },
  {
    id: 'gpt-image-2.5-sunburst',
    name: 'GPT Image 2.5 Sunburst',
    family: 'GPT Image API',
    blurb: 'OpenAI’s most capable image model — precise edits and detail.',
    provider: 'openai-api',
  },
  {
    id: 'gpt-image-2.5-flare',
    name: 'GPT Image 2.5 Flare',
    family: 'GPT Image API',
    blurb: 'Fast, high-quality everyday images from OpenAI.',
    provider: 'openai-api',
  },
  {
    id: 'chatgpt-image-latest',
    name: 'ChatGPT Image (latest)',
    family: 'GPT Image API',
    blurb: 'The image model ChatGPT uses now, kept current by OpenAI.',
    provider: 'openai-api',
  },
  {
    id: 'gpt-image-1.5',
    name: 'GPT Image 1.5',
    family: 'GPT Image API',
    blurb: 'OpenAI’s previous-generation image model.',
    provider: 'openai-api',
  },
  {
    id: 'gpt-image-1-mini',
    name: 'GPT Image 1 Mini',
    family: 'GPT Image API',
    blurb: 'OpenAI’s low-cost image model, for drafts and volume.',
    provider: 'openai-api',
  },
  {
    id: 'gemini-nano-banana-3',
    name: 'Nano Banana 3',
    family: 'Nano Banana',
    blurb: 'Google’s newest image model — native transparency, layered editing, up to 8K.',
    provider: 'gemini',
  },
  {
    id: 'gemini-nano-banana-2.1',
    name: 'Nano Banana 2.1',
    family: 'Nano Banana',
    blurb: 'High-efficiency Google image model — 1K–4K outputs and multi-turn consistency.',
    provider: 'gemini',
  },
  {
    id: 'gemini-3.1-flash-image',
    name: 'Nano Banana 2',
    family: 'Nano Banana',
    blurb: 'Google’s image model — photoreal scenes, editing, 4K.',
    provider: 'gemini',
  },
  {
    id: 'seedream-5-0-pro',
    name: 'Seedream 5 Pro',
    blurb: 'ByteDance’s top image model — rich, painterly quality.',
    provider: 'ark',
  },
  { id: 'seedream-5-0-lite', name: 'Seedream 5 Lite', blurb: 'Faster, cheaper Seedream tier.', provider: 'ark' },
]

/** One place for "what do we call this account kind" — Settings, meter lines. */
export const ANTHROPIC_MODELS: ModelOption[] = [
  {
    id: 'claude-fable-5-1',
    name: 'Fable 5.1',
    blurb: 'For the hardest problems and longer, multi-step design tasks.',
    vision: true,
  },
  {
    id: 'claude-opus-5-5',
    name: 'Opus 5.5',
    blurb: 'Anthropic’s recommended start — complex layouts and demanding work.',
    vision: true,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Sonnet 5.5',
    blurb: 'Faster and cheaper, for everyday design work.',
    vision: true,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Haiku 5.5',
    blurb: 'For quick edits and straightforward tasks.',
    vision: true,
  },
  {
    id: 'claude-opus-5',
    name: 'Opus 5',
    blurb: 'For complex layouts and demanding design or coding work.',
    vision: true,
  },
  { id: 'claude-sonnet-5', name: 'Sonnet 5', blurb: 'A balanced default for everyday design work.', vision: true },
  {
    id: 'claude-haiku-4-5-20251001',
    name: 'Haiku 4.5',
    blurb: 'For quick edits and straightforward tasks.',
    vision: true,
  },
]

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5'

/** ChatGPT has no override because available models vary by plan. */
export const DESCRIBER_MODELS: Readonly<Record<string, string>> = {
  'anthropic-key': 'claude-haiku-5-5',
  'gemini-key': 'gemini-3.8-flash',
  'openrouter-key': 'google/gemini-3.8-flash',
  'mistral-key': 'mistral-small-4',
  'mistral-sub': 'mistral-vibe-cli-latest',
}

/** The server tier's describer when DOOP_AGENT_PROVIDER is anthropic. */
export const DESCRIBER_ANTHROPIC_MODEL = 'claude-haiku-5-5'

/** The server tier's describer when DOOP_AGENT_PROVIDER is mistral. */
export const DESCRIBER_MISTRAL_MODEL = 'mistral-small-4'

const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

export const REASONING_EFFORT_OPTIONS: { id: ReasoningEffort; name: string; blurb: string }[] = [
  { id: 'low', name: 'Low', blurb: 'Fastest and cheapest — fine for small, mechanical edits' },
  { id: 'medium', name: 'Medium', blurb: 'The everyday setting. A good default for design work' },
  { id: 'high', name: 'High', blurb: 'More thinking per turn — for layouts that have to be right' },
  { id: 'xhigh', name: 'Extra high', blurb: 'The most thinking, and the slowest and priciest turns' },
]

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return REASONING_EFFORTS.some((effort) => effort === value)
}

/** Include the effective effort even when it falls outside the usual choices. */
export function reasoningEffortOptions(
  active: string,
  supported?: readonly string[],
): { id: string; name: string; blurb: string }[] {
  if (supported) {
    return supported.map(
      (id) =>
        REASONING_EFFORT_OPTIONS.find((option) => option.id === id) ?? {
          id,
          name: id === 'none' ? 'None' : id,
          blurb: id === 'none' ? 'No reasoning' : 'Supported by this model',
        },
    )
  }
  if (REASONING_EFFORT_OPTIONS.some((option) => option.id === active)) return REASONING_EFFORT_OPTIONS
  return [...REASONING_EFFORT_OPTIONS, { id: active, name: active, blurb: 'The server’s default' }]
}

export const ACCOUNT_KIND_LABELS = {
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
} as const

export type AccountKindName = keyof typeof ACCOUNT_KIND_LABELS
