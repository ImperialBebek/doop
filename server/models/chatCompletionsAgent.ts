import { env } from '../env.ts'
import packageJson from '../../package.json' with { type: 'json' }
import { randomUUID } from 'node:crypto'
import type Anthropic from '@anthropic-ai/sdk'
import {
  IMAGE_NOTE,
  ModelUnavailableError,
  flattenToolResult,
  imagePart,
  isModelUnavailable,
  responseError,
} from './openaiAgent.ts'
import type { StopReason, TurnBlock, TurnRequest, TurnResult } from './openaiAgent.ts'
import type { CustomTokenParam } from '../../shared/customProvider.ts'

const OPENROUTER_URL = env.OPENROUTER_CHAT_URL
const GEMINI_OPENAI_URL = env.GEMINI_OPENAI_CHAT_URL
const DEEPSEEK_URL = env.DEEPSEEK_CHAT_URL
const KIMI_URL = env.KIMI_CHAT_URL
const KIMI_CODE_URL = env.KIMI_CODE_CHAT_URL
const MISTRAL_URL = env.MISTRAL_CHAT_URL

export const IMAGE_OMITTED_NOTE = '[image omitted — the selected model cannot view images]'

const APP_ORIGIN = env.BETTER_AUTH_URL

export interface ChatCompletionsConfig {
  /** User-supplied URLs must use customProviderFetch. */
  url: string
  headers: Record<string, string>
  model: string
  /** for error messages, e.g. "OpenRouter" */
  label: string
  /** false = strip every image into a text note before sending */
  vision: boolean
  /** true = send earlier turns' reasoning back as `reasoning_content` */
  echoReasoning?: boolean
  /** Mistral replays native content chunks, including signed thinking. */
  nativeContent?: boolean
  reasoningEffort?: string
  /** the field the output budget goes in; `max_tokens` when unset */
  tokenParam?: CustomTokenParam
  /** the transport for the request; the global fetch when unset */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}

export function openrouterConfig(apiKey: string, model: string, vision: boolean): ChatCompletionsConfig {
  return {
    url: OPENROUTER_URL,
    /* the attribution headers are how OpenRouter credits the calling app */
    headers: { Authorization: `Bearer ${apiKey}`, 'HTTP-Referer': APP_ORIGIN, 'X-Title': 'Doop' },
    model,
    label: 'OpenRouter',
    vision,
  }
}

export function geminiConfig(apiKey: string, model: string, vision: boolean): ChatCompletionsConfig {
  return {
    url: GEMINI_OPENAI_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    model,
    label: 'Gemini',
    vision,
  }
}

export function deepseekConfig(apiKey: string, model: string, vision: boolean): ChatCompletionsConfig {
  return {
    url: DEEPSEEK_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    model,
    label: 'DeepSeek',
    vision,
    echoReasoning: true,
  }
}

export function kimiConfig(apiKey: string, model: string, vision: boolean): ChatCompletionsConfig {
  return {
    url: KIMI_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    model,
    label: 'Kimi',
    vision,
    echoReasoning: true,
  }
}

export function kimiCodeConfig(apiKey: string, model: string, vision: boolean): ChatCompletionsConfig {
  return {
    url: KIMI_CODE_URL,
    /* Identify this client honestly to avoid violating Kimi Code's terms. */
    headers: { Authorization: `Bearer ${apiKey}`, 'User-Agent': `Doop/${packageJson.version}` },
    model,
    label: 'Kimi Code',
    vision,
    echoReasoning: true,
  }
}

export function mistralConfig(apiKey: string, model: string, vision: boolean): ChatCompletionsConfig {
  return {
    url: MISTRAL_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    model,
    label: 'Mistral',
    vision,
    nativeContent: true,
  }
}

/** A Le Chat subscription: the OIDC id token is the bearer the chat endpoint
 *  authenticates, and the caller's organization/workspace ride in the
 *  x-external-* headers. Model ids are the plain ones the Mistral Vibe CLI
 *  sends (e.g. mistral-large-4-0). */
export function lechatConfig(
  idToken: string,
  organizationId: string,
  workspaceId: string,
  model: string,
  vision: boolean,
  effort?: string,
): ChatCompletionsConfig {
  return {
    url: MISTRAL_URL,
    headers: {
      Authorization: `Bearer ${idToken}`,
      'x-external-organization-id': organizationId,
      'x-external-workspace-id': workspaceId,
    },
    model,
    label: 'Le Chat',
    vision,
    nativeContent: true,
    ...(effort ? { reasoningEffort: effort } : {}),
  }
}

type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

type ChatMessage =
  | { role: 'system' | 'user'; content: string | ChatPart[] }
  | {
      role: 'assistant'
      content: string | CompletionContentPart[] | null
      tool_calls?: ChatToolCall[]
      reasoning_content?: string
    }
  | { role: 'tool'; tool_call_id: string; content: string }

interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
  /** provider data the call must carry back, e.g. Gemini's thought signature */
  extra_content?: unknown
}

/** Preserve extra_content on the same tool call. Gemini can reject the next turn without its signature. */
type ChatToolUseBlock = Anthropic.ToolUseBlockParam & { extra_content?: unknown }
type MistralBlock = TurnBlock & { mistralContent?: CompletionContentPart[] }

function toMessages(
  system: string,
  messages: Anthropic.MessageParam[],
  vision: boolean,
  echoReasoning = false,
  nativeContent = false,
): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: system }]
  for (const message of messages) {
    if (typeof message.content === 'string') {
      out.push(
        message.role === 'assistant'
          ? { role: 'assistant', content: message.content }
          : { role: 'user', content: message.content },
      )
      continue
    }
    if (message.role === 'assistant') {
      const texts: string[] = []
      const thoughts: string[] = []
      const calls: ChatToolCall[] = []
      for (const block of message.content) {
        if (block.type === 'text') texts.push(block.text)
        else if (block.type === 'thinking') thoughts.push(block.thinking)
        else if (block.type === 'tool_use') {
          const { extra_content } = block as ChatToolUseBlock
          calls.push({
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
            ...(extra_content === undefined ? {} : { extra_content }),
          })
        }
      }
      out.push({
        role: 'assistant',
        content:
          (nativeContent
            ? (message.content.find((block) => (block as MistralBlock).mistralContent) as MistralBlock | undefined)
                ?.mistralContent
            : undefined) ?? (texts.length > 0 ? texts.join('\n') : null),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
        ...(echoReasoning && thoughts.length > 0 ? { reasoning_content: thoughts.join('\n') } : {}),
      })
      continue
    }
    /* Tool replies must immediately follow the assistant's calls. Images require a separate user message. */
    const userParts: ChatPart[] = []
    const trailingImages: ChatPart[] = []
    for (const block of message.content) {
      switch (block.type) {
        case 'tool_result': {
          const { text, images } = flattenToolResult(block)
          out.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: vision
              ? text
              : text.replaceAll('[image returned — see the attached image below]', IMAGE_OMITTED_NOTE),
          })
          if (vision) {
            for (const image of images) {
              if (image.type === 'input_image')
                trailingImages.push({ type: 'image_url', image_url: { url: image.image_url } })
            }
          }
          break
        }
        case 'text':
          userParts.push({ type: 'text', text: block.text })
          break
        case 'image': {
          if (!vision) {
            userParts.push({ type: 'text', text: IMAGE_OMITTED_NOTE })
            break
          }
          const image = imagePart(block.source as never)
          if (image && image.type === 'input_image') {
            userParts.push({ type: 'image_url', image_url: { url: image.image_url } })
          }
          break
        }
        default:
          break
      }
    }
    if (userParts.length > 0) out.push({ role: 'user', content: userParts })
    if (trailingImages.length > 0) {
      out.push({ role: 'user', content: [...trailingImages, { type: 'text', text: IMAGE_NOTE }] })
    }
  }
  return out
}

function toTools(tools: Anthropic.Tool[]): unknown[] {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description ?? '', parameters: tool.input_schema },
  }))
}

interface CompletionContentPart {
  type?: string
  text?: string
  thinking?: string | { type?: string; text?: string; [key: string]: unknown }[]
  [key: string]: unknown
}

interface CompletionBody {
  /* OpenRouter reports some failures as an error object on a 200 */
  error?: { message?: string } | null
  choices?: {
    finish_reason?: string
    message?: {
      /* a plain string when the model does not reason; an array of parts —
         text and thinking — when it does (Mistral's Large 4 does) */
      content?: string | CompletionContentPart[] | null
      reasoning_content?: string | null
      refusal?: string | null
      tool_calls?: { id?: string; function?: { name?: string; arguments?: string }; extra_content?: unknown }[]
    }
  }[]
}

function fromCompletion(body: CompletionBody, label: string, nativeContent = false): TurnResult {
  if (body.error?.message) {
    throw isModelUnavailable(body.error.message)
      ? new ModelUnavailableError(`${label}: ${body.error.message}`)
      : new Error(`${label}: ${body.error.message}`)
  }
  const choice = body.choices?.[0]
  if (!choice?.message) throw new Error(`${label} returned an empty response`)
  const content: TurnBlock[] = []
  /* Keep reasoning in history for providers that require it on subsequent turns. */
  if (choice.message.reasoning_content) {
    content.push({ type: 'thinking', thinking: choice.message.reasoning_content, signature: '' })
  }
  const raw = choice.message.content
  const parts: CompletionContentPart[] =
    typeof raw === 'string' ? (raw ? [{ type: 'text', text: raw }] : []) : (raw ?? [])
  for (const part of parts) {
    if (part.type === 'thinking' || part.type === 'reasoning') {
      const thought = Array.isArray(part.thinking)
        ? part.thinking
            .filter((chunk) => chunk.type === 'text' && typeof chunk.text === 'string')
            .map((chunk) => chunk.text)
            .join('\n')
        : (part.thinking ?? part.text)
      if (thought) content.push({ type: 'thinking', thinking: thought, signature: '' })
    } else if (part.text) {
      content.push({ type: 'text', text: part.text })
    }
  }
  const refused = Boolean(choice.message.refusal)
  let toolCalls = 0
  for (const call of choice.message.tool_calls ?? []) {
    toolCalls++
    let input: unknown
    try {
      input = call.function?.arguments ? JSON.parse(call.function.arguments) : {}
    } catch {
      /* Let the tool report invalid arguments so the model can retry. */
      input = {}
    }
    const block: ChatToolUseBlock = {
      type: 'tool_use',
      id: call.id || `call_${randomUUID()}`,
      name: call.function?.name || 'unknown',
      input: input as Record<string, unknown>,
      ...(call.extra_content === undefined ? {} : { extra_content: call.extra_content }),
    }
    content.push(block)
  }
  const truncated = choice.finish_reason === 'length'
  const stop: StopReason = refused ? 'refusal' : toolCalls > 0 ? 'tool_use' : truncated ? 'max_tokens' : 'end_turn'
  /* Empty responses would silently end the tool loop. */
  if (!content.some((block) => block.type !== 'thinking') && !refused)
    throw new Error(`${label} returned an empty response`)
  /* Keep the exact native assistant content, including non-text references
     and opaque thinking signatures, for Mistral's next turn. */
  if (nativeContent && Array.isArray(raw) && content[0]) {
    ;(content[0] as MistralBlock).mistralContent = raw
  }
  return { content, stop_reason: stop }
}

export async function runChatCompletionsTurn(config: ChatCompletionsConfig, req: TurnRequest): Promise<TurnResult> {
  const send = config.fetch ?? fetch
  const res = await send(config.url, {
    method: 'POST',
    headers: { ...config.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.model,
      messages: toMessages(req.system, req.messages, config.vision, config.echoReasoning, config.nativeContent),
      tools: toTools(req.tools),
      tool_choice: 'auto',
      [config.tokenParam ?? 'max_tokens']: req.maxTokens,
      ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
    }),
    ...(req.signal ? { signal: req.signal } : {}),
  })
  if (!res.ok) throw await responseError(res, config.label)
  return fromCompletion((await res.json()) as CompletionBody, config.label, config.nativeContent)
}

/* exported for tests */
export const _internal = { toMessages, toTools, fromCompletion }
