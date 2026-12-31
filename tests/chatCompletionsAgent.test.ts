import { expectText } from './support/expectText.ts'
import { requestUrl } from './support/requestUrl.ts'
import { describe, expect, it, vi, afterEach } from 'vitest'
import type Anthropic from '@anthropic-ai/sdk'
import {
  _internal,
  IMAGE_OMITTED_NOTE,
  deepseekConfig,
  geminiConfig,
  kimiConfig,
  lechatConfig,
  openrouterConfig,
  runChatCompletionsTurn,
} from '../server/models/chatCompletionsAgent.ts'
import { IMAGE_NOTE, ModelAuthError, ModelUnavailableError } from '../server/models/openaiAgent.ts'

/**
 * The Chat Completions transport speaks the same Anthropic message shape the
 * agent loop is written in. These tests pin the mapping in both directions,
 * the degraded no-vision path (images become text notes), and the fixed
 * request/headers — without ever calling OpenRouter, Google, DeepSeek or
 * Moonshot.
 */

const { toMessages, toTools, fromCompletion } = _internal

const TOOL: Anthropic.Tool = {
  name: 'create_frame',
  description: 'Make a frame',
  input_schema: { type: 'object', properties: { name: { type: 'string' } } },
}

const PNG = 'iVBORw0KGgoAAAANSUhEUg=='

function toolResultWithImage(): Anthropic.MessageParam {
  return {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'toolu_1',
        content: [
          { type: 'text', text: 'screenshot of Hero' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
        ],
      },
    ],
  }
}

afterEach(() => vi.restoreAllMocks())

describe('toMessages', () => {
  it('puts the system prompt first and round-trips tool calls under one id', () => {
    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: 'make a hero' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'On it.' },
          { type: 'tool_use', id: 'call_9', name: 'create_frame', input: { name: 'Hero' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_9', content: 'created' }] },
    ]
    const out = toMessages('be a designer', messages, true)
    expect(out[0]).toEqual({ role: 'system', content: 'be a designer' })
    expect(out[1]).toEqual({ role: 'user', content: 'make a hero' })
    expect(out[2]).toMatchObject({
      role: 'assistant',
      content: 'On it.',
      tool_calls: [
        { id: 'call_9', type: 'function', function: { name: 'create_frame', arguments: '{"name":"Hero"}' } },
      ],
    })
    expect(out[3]).toEqual({ role: 'tool', tool_call_id: 'call_9', content: 'created' })
  })

  it('re-attaches tool-result images as a following user message', () => {
    const out = toMessages('sys', [toolResultWithImage()], true)
    const tool = out[1] as { role: string; content: string }
    expect(tool.role).toBe('tool')
    expect(tool.content).toContain('[image returned — see the attached image below]')
    const trailing = out[2] as { role: string; content: { type: string; image_url?: { url: string }; text?: string }[] }
    expect(trailing.role).toBe('user')
    expect(trailing.content[0]).toMatchObject({ type: 'image_url' })
    expect(trailing.content[0]!.image_url!.url).toContain(PNG)
    expect(trailing.content.at(-1)).toEqual({ type: 'text', text: IMAGE_NOTE })
  })

  it('replaces every image with a text note for a model without vision', () => {
    const out = toMessages(
      'sys',
      [
        toolResultWithImage(),
        {
          role: 'user',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }],
        },
      ],
      false,
    )
    expect(JSON.stringify(out)).not.toContain('image_url')
    const tool = out[1] as { content: string }
    expect(tool.content).toContain(IMAGE_OMITTED_NOTE)
    const user = out[2] as { content: { type: string; text?: string }[] }
    expect(user.content[0]).toEqual({ type: 'text', text: IMAGE_OMITTED_NOTE })
    /* and no trailing image message is emitted at all */
    expect(out).toHaveLength(3)
  })
})

describe('toTools', () => {
  it('nests the schema under function{}, the Chat Completions shape', () => {
    expect(toTools([TOOL])).toEqual([
      {
        type: 'function',
        function: { name: 'create_frame', description: 'Make a frame', parameters: TOOL.input_schema },
      },
    ])
  })
})

describe('fromCompletion', () => {
  it('maps text, tool calls and finish reasons', () => {
    const res = fromCompletion(
      {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: 'Adding it now.',
              tool_calls: [{ id: 'call_1', function: { name: 'create_frame', arguments: '{"name":"Hero"}' } }],
            },
          },
        ],
      },
      'OpenRouter',
    )
    expect(res.stop_reason).toBe('tool_use')
    expect(res.content[0]).toEqual({ type: 'text', text: 'Adding it now.' })
    expect(res.content[1]).toMatchObject({
      type: 'tool_use',
      id: 'call_1',
      name: 'create_frame',
      input: { name: 'Hero' },
    })
  })

  it('degrades malformed tool arguments to an empty call', () => {
    const res = fromCompletion(
      { choices: [{ message: { tool_calls: [{ id: 'c', function: { name: 'create_frame', arguments: '{oops' } }] } }] },
      'OpenRouter',
    )
    expect(res.content[0]).toMatchObject({ type: 'tool_use', input: {} })
  })

  it('reports a truncated turn as max_tokens', () => {
    const res = fromCompletion({ choices: [{ finish_reason: 'length', message: { content: 'partial…' } }] }, 'X')
    expect(res.stop_reason).toBe('max_tokens')
  })

  it('reports a refusal', () => {
    const res = fromCompletion({ choices: [{ message: { content: 'no', refusal: 'cannot do that' } }] }, 'X')
    expect(res.stop_reason).toBe('refusal')
  })

  it('makes an empty response a visible failure', () => {
    expect(() => fromCompletion({ choices: [{ message: {} }] }, 'OpenRouter')).toThrow(/empty response/)
  })

  it('surfaces an in-body error object, classified like an HTTP error', () => {
    expect(() => fromCompletion({ error: { message: 'No endpoints found for this model' } }, 'OpenRouter')).toThrow(
      ModelUnavailableError,
    )
    expect(() => fromCompletion({ error: { message: 'internal blip' } }, 'OpenRouter')).toThrow(/internal blip/)
  })

  it('reads content given as an array of parts (Mistral reasoning models)', () => {
    const res = fromCompletion(
      {
        choices: [
          {
            finish_reason: 'end_turn',
            message: {
              content: [
                {
                  type: 'thinking',
                  thinking: [{ type: 'text', text: 'let me think' }],
                  signature: 'opaque',
                  closed: true,
                },
                { type: 'text', text: 'Here it is.' },
              ],
            },
          },
        ],
      },
      'Le Chat',
    )
    expect(res.stop_reason).toBe('end_turn')
    expect(res.content).toEqual([
      { type: 'thinking', thinking: 'let me think', signature: '' },
      { type: 'text', text: 'Here it is.' },
    ])
  })
})

describe('the request', () => {
  const req = {
    system: 'sys',
    tools: [TOOL],
    messages: [{ role: 'user' as const, content: 'hi' }],
    maxTokens: 16000,
  }

  it('sends the fixed OpenRouter URL with auth and attribution headers', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }))
    await runChatCompletionsTurn(openrouterConfig('sk-or-abc', 'moonshotai/kimi-k2.6', true), req)
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(requestUrl(url)).toBe('https://openrouter.ai/api/v1/chat/completions')
    const headers = init!.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer sk-or-abc')
    expect(headers['X-Title']).toBe('Doop')
    expect(headers['HTTP-Referer']).toBeTruthy()
    const body = JSON.parse(expectText(init!.body)) as Record<string, unknown>
    expect(body.model).toBe('moonshotai/kimi-k2.6')
    expect(body.max_tokens).toBe(16000)
    expect(body.tool_choice).toBe('auto')
  })

  it('sends a Le Chat turn with the id token, tenant headers and reasoning effort', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }))
    await runChatCompletionsTurn(lechatConfig('id-token', 'org-1', 'ws-1', 'glm-5.3', false, 'high'), req)
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(requestUrl(url)).toBe('https://api.mistral.ai/v1/chat/completions')
    const headers = init!.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer id-token')
    expect(headers['x-external-organization-id']).toBe('org-1')
    expect(headers['x-external-workspace-id']).toBe('ws-1')
    const body = JSON.parse(expectText(init!.body)) as Record<string, unknown>
    expect(body.model).toBe('glm-5.3')
    expect(body.reasoning_effort).toBe('high')
  })

  it('sends Gemini turns to Google’s OpenAI-compatibility endpoint', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }))
    await runChatCompletionsTurn(geminiConfig('AIzaKey', 'gemini-3.7-flash', true), req)
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(requestUrl(url)).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer AIzaKey')
  })

  it('sends DeepSeek and Kimi turns to their own fixed endpoints', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })))
    await runChatCompletionsTurn(deepseekConfig('sk-deep', 'deepseek-flash', true), req)
    await runChatCompletionsTurn(kimiConfig('sk-kimi', 'kimi-k3.1-pro', true), req)
    const [[deepUrl, deepInit], [kimiUrl, kimiInit]] = fetchSpy.mock.calls as [
      [string, RequestInit],
      [string, RequestInit],
    ]
    expect(String(deepUrl)).toBe('https://api.deepseek.com/chat/completions')
    expect((deepInit.headers as Record<string, string>).Authorization).toBe('Bearer sk-deep')
    expect(String(kimiUrl)).toBe('https://api.moonshot.ai/v1/chat/completions')
    expect((kimiInit.headers as Record<string, string>).Authorization).toBe('Bearer sk-kimi')
    /* Kimi refuses a temperature other than its own; the transport sends none */
    expect(JSON.parse(expectText(kimiInit.body))).not.toHaveProperty('temperature')
  })

  it('classifies a 401 as a dead credential and a missing model as unavailable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 401 }))
    await expect(runChatCompletionsTurn(openrouterConfig('sk-or-x', 'm', true), req)).rejects.toThrow(ModelAuthError)
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":{"message":"kimi-k9 is not a valid model ID"}}', { status: 400 }),
    )
    await expect(runChatCompletionsTurn(openrouterConfig('sk-or-x', 'kimi-k9', true), req)).rejects.toThrow(
      ModelUnavailableError,
    )
  })
})

describe('reasoning_content', () => {
  const reasoned = {
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          content: null,
          reasoning_content: 'A hero needs a headline first.',
          tool_calls: [{ id: 'call_1', function: { name: 'create_frame', arguments: '{"name":"Hero"}' } }],
        },
      },
    ],
  }

  it('keeps the reasoning as a thinking block ahead of the call', () => {
    const result = fromCompletion(reasoned, 'DeepSeek')
    expect(result.stop_reason).toBe('tool_use')
    expect(result.content[0]).toEqual({ type: 'thinking', thinking: 'A hero needs a headline first.', signature: '' })
    expect(result.content[1]).toMatchObject({ type: 'tool_use', id: 'call_1' })
  })

  it('sends it back only where the provider asks for it', () => {
    const history: Anthropic.MessageParam[] = [
      { role: 'user', content: 'make a hero' },
      { role: 'assistant', content: fromCompletion(reasoned, 'Kimi').content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'created' }] },
    ]
    expect(toMessages('sys', history, true, true)[2]).toMatchObject({
      role: 'assistant',
      content: null,
      reasoning_content: 'A hero needs a headline first.',
      tool_calls: [{ id: 'call_1' }],
    })
    expect(toMessages('sys', history, true)[2]).not.toHaveProperty('reasoning_content')
  })

  it('round-trips the reasoning through a DeepSeek run', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response(JSON.stringify(reasoned)))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Done' } }] })))
    const config = deepseekConfig('sk-deep', 'deepseek-flash', true)
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'make a hero' }]
    const first = await runChatCompletionsTurn(config, { system: 'sys', tools: [TOOL], messages, maxTokens: 16000 })
    messages.push({ role: 'assistant', content: first.content })
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'created' }] })
    await runChatCompletionsTurn(config, { system: 'sys', tools: [TOOL], messages, maxTokens: 16000 })
    const second = JSON.parse(expectText(fetchSpy.mock.calls[1]![1]!.body)) as { messages: Record<string, unknown>[] }
    expect(second.messages[2]).toMatchObject({ role: 'assistant', reasoning_content: 'A hero needs a headline first.' })
  })

  it('still fails a response that only thought', () => {
    expect(() => fromCompletion({ choices: [{ message: { reasoning_content: 'hmm' } }] }, 'Kimi')).toThrow(
      /empty response/,
    )
  })
})

describe('Gemini thought signatures', () => {
  /* the shape gemini-4-hydrogen returns for parallel calls: only the first
     carries the signature, which the next request must send back on it */
  const signed = {
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'set_status', arguments: '{"status":"Designing"}' },
              extra_content: { google: { thought_signature: 'Es0ECsoEAWkU' } },
            },
            { id: 'call_2', type: 'function', function: { name: 'create_frame', arguments: '{"name":"Hero"}' } },
          ],
        },
      },
    ],
  }

  it('sends each call back with the extra_content it came with', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => new Response(JSON.stringify(signed)))
      .mockImplementationOnce(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Done' } }] })))
    const config = geminiConfig('AIzaKey', 'gemini-4-hydrogen', true)
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'make a hero' }]
    const first = await runChatCompletionsTurn(config, { system: 'sys', tools: [TOOL], messages, maxTokens: 16000 })
    messages.push({ role: 'assistant', content: first.content })
    messages.push({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: 'ok' },
        { type: 'tool_result', tool_use_id: 'call_2', content: 'created' },
      ],
    })
    await runChatCompletionsTurn(config, { system: 'sys', tools: [TOOL], messages, maxTokens: 16000 })
    const second = JSON.parse(expectText(fetchSpy.mock.calls[1]![1]!.body)) as {
      messages: { tool_calls?: Record<string, unknown>[] }[]
    }
    const [signedCall, plainCall] = second.messages[2]!.tool_calls!
    expect(signedCall).toEqual({
      id: 'call_1',
      type: 'function',
      function: { name: 'set_status', arguments: '{"status":"Designing"}' },
      extra_content: { google: { thought_signature: 'Es0ECsoEAWkU' } },
    })
    expect(plainCall).not.toHaveProperty('extra_content')
  })
})

it('replays native Mistral thinking chunks and signatures on the next tool turn', async () => {
  const native = [
    {
      type: 'thinking',
      thinking: [
        { type: 'text', text: 'Consider the layout' },
        { type: 'reference', reference_ids: [1] },
      ],
      signature: 'opaque-signature',
      closed: true,
    },
    { type: 'text', text: 'I will inspect it.' },
  ]
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: native,
                tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'screenshot', arguments: '{}' } }],
              },
            },
          ],
        }),
      ),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: 'Done' } }] })))
  const config = lechatConfig('id', 'org', 'ws', 'mistral-large-4-0', true, 'high')
  const first = await runChatCompletionsTurn(config, {
    system: 'sys',
    tools: [TOOL],
    messages: [{ role: 'user', content: 'inspect' }],
    maxTokens: 1024,
  })
  expect(first.content[0]).toMatchObject({ type: 'thinking', thinking: 'Consider the layout' })
  await runChatCompletionsTurn(config, {
    system: 'sys',
    tools: [TOOL],
    messages: [{ role: 'assistant', content: first.content }, toolResultWithImage()],
    maxTokens: 1024,
  })
  const sent = JSON.parse(expectText(fetch.mock.calls[1]?.[1]?.body))
  expect(sent.messages[1].content).toEqual(native)
  expect(sent.messages[1].tool_calls[0].id).toBe('toolu_1')
  expect(sent.messages[1]).not.toHaveProperty('reasoning_content')
})
