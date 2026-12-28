import { env } from '../env.ts'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { getAccounts, withFreshToken } from '../models/modelAccounts.ts'
import type { ModelAccount } from '../models/modelAccounts.ts'
import { getImagePref } from './imagePrefs.ts'
import { customProviderFetch, reachableUrl } from '../models/customProviderFetch.ts'
import { ACCOUNT_KIND_LABELS, IMAGE_MODELS } from '../../shared/modelMenu.ts'
import { drawsOnly } from '../../shared/customProvider.ts'
import type { AccountKindName, ImageModelOption } from '../../shared/modelMenu.ts'
import {
  CHATGPT_URL,
  DEFAULT_OPENAI_MODEL,
  ModelAuthError,
  modelFor,
  OPENAI_URL,
  ORIGINATOR,
  readEventStream,
  responseError,
} from '../models/openaiAgent.ts'

/**
 * AI image generation for design agents (the generate_image tool, MCP and
 * resident). Powers the same "make me a hero illustration" moment Paper's
 * paper-gen:// URLs do, but as a tool call that returns a stored asset.
 *
 * There is no image model of our own: the user picks one from the shared
 * IMAGE_MODELS registry in Settings (else the server default), and each
 * entry's provider names the credentials that can run it:
 *
 *  - `openai` (GPT Image) rides the Responses API's hosted `image_generation`
 *    tool — a connected ChatGPT subscription through the Codex backend or an
 *    OpenAI key, else the server's OPENAI_API_KEY. The Codex backend ignores
 *    the tool's `model` (ChatGPT picks), so the subscription has no choice;
 *  - `openai-api` (the GPT Image API row: 2.6, 2.5, chatgpt-image-latest, 1.5, 1 Mini) calls OpenAI's Image API
 *    (`/v1/images/generations`) on an OpenAI key only — the user's, else the
 *    server's — where those models are documented and the model id is
 *    honoured;
 *  - `gemini` (Nano Banana) calls generateContent with image output — a
 *    connected Gemini key, else the server's GEMINI_API_KEY;
 *  - `ark` (Seedream, BytePlus ModelArk) — server-only via ARK_API_KEY; there
 *    is no ByteDance BYO account.
 *
 * Any catalogue entry can also run on a custom provider (an OpenAI-compatible
 * gateway the person connected) that lists it among its image models: Doop
 * calls that endpoint's Images API (`{base}/images/generations`) with the id
 * the endpoint knows the model by. A connected account of the model's own
 * provider goes first, then such a gateway, then a server key.
 *
 * Whoever pays for the agent run pays for its images; nobody's subscription
 * ever draws for someone else, and an unavailable choice refuses with the fix
 * rather than quietly billing a different key.
 *
 * The Codex path is Codex's current app behaviour, not a published contract:
 * keep every request detail in this one module so a change upstream is a
 * local fix.
 */

/* the registry entry used when a user never picked one */
const DEFAULT_IMAGE_MODEL = env.DOOP_IMAGE_MODEL
/* the text model that fronts OpenAI's hosted tool; unset = the account's own tier */
const ROUTER_MODEL = env.DOOP_IMAGE_ROUTER_MODEL
const FETCH_TIMEOUT_MS = 5 * 60 * 1000
const PREVIEW_PX = 512

export const IMAGE_ASPECTS = ['square', 'landscape', 'portrait'] as const
export type ImageAspect = (typeof IMAGE_ASPECTS)[number]
export const IMAGE_QUALITIES = ['low', 'medium', 'high'] as const
export type ImageQuality = (typeof IMAGE_QUALITIES)[number]

/* the sizes gpt-image accepts; one dimension is always 1024 */
const SIZES: Record<ImageAspect, string> = {
  square: '1024x1024',
  landscape: '1536x1024',
  portrait: '1024x1536',
}

export interface ImageRequest {
  prompt: string
  aspect?: ImageAspect
  quality?: ImageQuality
}

export interface GeneratedImage {
  /** the finished image, recompressed to webp for the frame */
  buf: Buffer
  mime: 'image/webp'
  width: number
  height: number
  /** a small preview the agent can look at without paying for the full image */
  preview: { data: string; mime: 'image/jpeg' }
  /** who paid: "ChatGPT", "OpenAI", "Gemini", or "server" */
  billedTo: string
}

/** Something that can generate an image for a given payer, or the reason it cannot. */
export type Generator =
  | {
      ok: true
      label: string
      /** set on server-key generators: the env var to blame when auth fails */
      authHint?: string
      /** set when a custom provider draws a catalogue model: its name */
      via?: string
      run: (req: ImageRequest) => Promise<Buffer>
    }
  | { ok: false; reason: string }

export function serverImageGenEnabled(): boolean {
  return Boolean(env.OPENAI_API_KEY || env.GEMINI_API_KEY || env.ARK_API_KEY)
}

/* ---------------------------------------------------------------- */
/* the Responses request                                            */
/* ---------------------------------------------------------------- */

const INSTRUCTIONS =
  'You are an image generation service. Call the image_generation tool exactly once with the user prompt as given; do not rewrite, expand, soften or discuss it. Pass the required size through unchanged — the caller sized it for a specific slot in a design. Reply with nothing else.'

/* gpt-image-2 on this path refuses `background: transparent` ("not supported
   for this model"), so cut-outs are not offered: a design places the image in
   a box or masks it with CSS. */
function requestBody(routerModel: string, imageModel: string, req: ImageRequest) {
  const size = SIZES[req.aspect ?? 'square']
  /* the fronting model chooses the tool's arguments itself and will pick a
     square for a mascot however the tool is configured, so the size is stated
     in the prompt as well as on the tool */
  const text = `${req.prompt}\n\nRequired size: ${size}`
  return {
    model: routerModel,
    instructions: INSTRUCTIONS,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
    tools: [
      {
        type: 'image_generation',
        model: imageModel,
        size,
        quality: req.quality ?? 'medium',
        output_format: 'png',
      },
    ],
    tool_choice: { type: 'image_generation' },
    store: false,
    stream: true,
  }
}

async function generateViaResponses(url: string, headers: Record<string, string>, label: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw await responseError(res, label)
  const response = await readEventStream(res)
  const call = (response.output ?? []).find((item) => item.type === 'image_generation_call')
  if (!call) {
    /* the router answered in prose instead of drawing — typically a policy
       refusal, and the text says why */
    const text = (response.output ?? [])
      .flatMap((item) => item.content ?? [])
      .map((part) => part.text || part.refusal || '')
      .join(' ')
      .trim()
    throw new Error(text ? `${label} did not generate an image: ${text.slice(0, 300)}` : `${label} returned no image`)
  }
  if (!call.result) throw new Error(`${label} image generation ended with status "${call.status ?? 'unknown'}"`)
  return Buffer.from(call.result, 'base64')
}

function chatgptGenerator(account: ModelAccount, imageModel: string): Generator {
  return {
    ok: true,
    label: 'ChatGPT',
    run: async (req) => {
      const live = await withFreshToken(account)
      return generateViaResponses(
        CHATGPT_URL,
        {
          Authorization: `Bearer ${live.accessToken}`,
          'OpenAI-Beta': 'responses=experimental',
          originator: ORIGINATOR,
          session_id: randomUUID(),
          ...(live.accountId ? { 'chatgpt-account-id': live.accountId } : {}),
        },
        'ChatGPT',
        requestBody(ROUTER_MODEL || modelFor(live), imageModel, req),
      )
    },
  }
}

function apiKeyGenerator(apiKey: string, label: string, routerModel: string, imageModel: string): Generator {
  return {
    ok: true,
    label,
    ...(label === 'server' ? { authHint: 'OPENAI_API_KEY' } : {}),
    run: (req) =>
      generateViaResponses(
        OPENAI_URL,
        { Authorization: `Bearer ${apiKey}` },
        label,
        requestBody(routerModel, imageModel, req),
      ),
  }
}

/* ---------------------------------------------------------------- */
/* OpenAI's Image API: the GPT Image models an API key can choose   */
/* ---------------------------------------------------------------- */

const OPENAI_IMAGES_URL = env.OPENAI_IMAGES_URL

interface OpenAiImageResponse {
  data?: { b64_json?: string }[]
}

/* No text model fronts this call, so the prompt reaches the image model as
   written and the size is the request's own field. */
function imageApiGenerator(apiKey: string, label: string, model: string): Generator {
  /* the server's key is billed as "server" but the error names the provider */
  const provider = 'OpenAI'
  return {
    ok: true,
    label,
    ...(label === 'server' ? { authHint: 'OPENAI_API_KEY' } : {}),
    run: async (req) => {
      const res = await fetch(OPENAI_IMAGES_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          prompt: req.prompt,
          n: 1,
          size: SIZES[req.aspect ?? 'square'],
          quality: req.quality ?? 'medium',
          output_format: 'png',
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw await responseError(res, provider)
      const body = (await res.json()) as OpenAiImageResponse
      const b64 = body.data?.[0]?.b64_json
      if (!b64) throw new Error(`${provider} returned no image`)
      return Buffer.from(b64, 'base64')
    },
  }
}

/* ---------------------------------------------------------------- */
/* Gemini (Nano Banana): generateContent with image output          */
/* ---------------------------------------------------------------- */

const GEMINI_MODELS_URL = env.GEMINI_MODELS_URL

const GEMINI_ASPECTS: Record<ImageAspect, string> = {
  square: '1:1',
  landscape: '3:2',
  portrait: '2:3',
}

interface GeminiImageResponse {
  candidates?: { content?: { parts?: { text?: string; inlineData?: { data?: string } }[] } }[]
}

function geminiGenerator(apiKey: string, label: string, model: string): Generator {
  return {
    ok: true,
    label,
    ...(label === 'server' ? { authHint: 'GEMINI_API_KEY' } : {}),
    run: async (req) => {
      const res = await fetch(`${GEMINI_MODELS_URL}/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: req.prompt }] }],
          generationConfig: {
            responseModalities: ['TEXT', 'IMAGE'],
            imageConfig: { aspectRatio: GEMINI_ASPECTS[req.aspect ?? 'square'] },
          },
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) {
        const err = await responseError(res, 'Gemini')
        /* Gemini reports a bad key as a 400, which responseError reads as
           generic — rewrite it to the auth class so the fix is "reconnect" */
        if (/api key not valid/i.test(err.message))
          throw new ModelAuthError('Gemini rejected the API key', { cause: err })
        throw err
      }
      const body = (await res.json()) as GeminiImageResponse
      const parts = body.candidates?.[0]?.content?.parts ?? []
      const inline = parts.find((part) => part.inlineData?.data)?.inlineData?.data
      if (!inline) {
        /* the model answered in prose instead of drawing — typically a policy
           refusal, and the text says why */
        const text = parts
          .map((part) => part.text || '')
          .join(' ')
          .trim()
        throw new Error(text ? `Gemini did not generate an image: ${text.slice(0, 300)}` : 'Gemini returned no image')
      }
      return Buffer.from(inline, 'base64')
    },
  }
}

/* ---------------------------------------------------------------- */
/* Seedream (BytePlus ModelArk): OpenAI-flavoured images endpoint   */
/* ---------------------------------------------------------------- */

const ARK_IMAGES_URL = env.ARK_IMAGES_URL

/* Seedream takes explicit pixel sizes; these mirror the 1:1 / 3:2 / 2:3
   aspects at a resolution comfortably inside its supported range */
const ARK_SIZES: Record<ImageAspect, string> = {
  square: '2048x2048',
  landscape: '2304x1536',
  portrait: '1536x2304',
}

interface ArkImageResponse {
  error?: { message?: string }
  data?: { b64_json?: string; url?: string }[]
}

function arkGenerator(apiKey: string, label: string, model: string): Generator {
  return {
    ok: true,
    label,
    ...(label === 'server' ? { authHint: 'ARK_API_KEY' } : {}),
    run: async (req) => {
      const res = await fetch(ARK_IMAGES_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          prompt: req.prompt,
          size: ARK_SIZES[req.aspect ?? 'square'],
          response_format: 'b64_json',
          watermark: false,
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw await responseError(res, 'Seedream')
      const body = (await res.json()) as ArkImageResponse
      const image = body.data?.[0]
      if (image?.b64_json) return Buffer.from(image.b64_json, 'base64')
      if (image?.url) {
        /* some Ark deployments only return URLs — fetch through the SSRF
           guard rather than trusting the host blindly */
        const { fetchRemote } = await import('../assets/assets.ts')
        return fetchRemote(image.url)
      }
      const detail = body.error?.message
      throw new Error(
        detail ? `Seedream did not generate an image: ${detail.slice(0, 300)}` : 'Seedream returned no image',
      )
    },
  }
}

/* ---------------------------------------------------------------- */
/* a custom provider's Images API: catalogue models via a gateway   */
/* ---------------------------------------------------------------- */

/** A switched-on custom provider serving one catalogue entry. */
interface CustomImageRoute {
  account: ModelAccount & { custom: NonNullable<ModelAccount['custom']> }
  /** the id the endpoint knows the model by */
  model: string
}

function customImageRoute(option: ImageModelOption, accounts: readonly ModelAccount[]): CustomImageRoute | undefined {
  for (const account of accounts) {
    const { custom } = account
    const entry = custom?.imageModels?.find((model) => model.catalog === option.id)
    if (custom && entry) return { account: { ...account, custom }, model: entry.id ?? option.id }
  }
  return undefined
}

interface ImagesApiResponse {
  error?: { message?: string }
  data?: { b64_json?: string; url?: string }[]
}

const DATA_URL = /^data:image\/[\w.+-]+;base64,/

/* Compatible servers differ on what they accept, so the request carries only
   what the OpenAI Images API documents for every model: no output format or
   response format (gpt-image refuses `response_format`; a gateway answers
   with whichever of b64_json and url it likes, and both are read). Quality is
   sent for the GPT Image models alone, sizes as the model's own provider
   takes them. */
function customImageGenerator(route: CustomImageRoute, option: ImageModelOption): Generator {
  const { account, model } = route
  const label = account.custom.name
  const gptImage = option.provider === 'openai' || option.provider === 'openai-api'
  const sizes = option.provider === 'ark' ? ARK_SIZES : SIZES
  return {
    ok: true,
    label,
    via: label,
    run: async (req) => {
      const res = await customProviderFetch(reachableUrl(`${account.custom.baseUrl}/images/generations`), {
        method: 'POST',
        headers: {
          ...account.headers,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(account.apiKey ? { Authorization: `Bearer ${account.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          prompt: req.prompt,
          n: 1,
          size: sizes[req.aspect ?? 'square'],
          ...(gptImage ? { quality: req.quality ?? 'medium' } : {}),
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw await responseError(res, label)
      const body = (await res.json().catch(() => null)) as ImagesApiResponse | null
      const image = body?.data?.[0]
      const inline = image?.b64_json ?? (image?.url && DATA_URL.test(image.url) ? image.url : undefined)
      if (inline) return Buffer.from(inline.replace(DATA_URL, ''), 'base64')
      if (image?.url) {
        /* a hosted result: fetched under the same rules as the endpoint itself */
        const file = await customProviderFetch(reachableUrl(image.url), {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
        if (!file.ok) throw new Error(`${label} returned an image link that answered ${file.status}`)
        return Buffer.from(await file.arrayBuffer())
      }
      const detail = body?.error?.message
      throw new Error(
        detail ? `${label} did not generate an image: ${detail.slice(0, 300)}` : `${label} returned no image`,
      )
    },
  }
}

/* ---------------------------------------------------------------- */
/* which model, on whose credentials                                */
/* ---------------------------------------------------------------- */

/* A connected account pays for its own provider's models and nothing else
   (a custom provider for the catalogue entries it lists):
   the server keys only ever cover users who connected nothing — with one
   deliberate exception, Seedream, which has no BYO path at all, so setting
   ARK_API_KEY is the operator opting into paying for it. Credentials come
   from the accounts switched on; whether the server may pay depends on every
   connected account, so switching them all off never moves the charge onto
   the server. The ChatGPT subscription is preferred over an OpenAI key when
   both are on, since it costs the person nothing extra. */
interface PayerAccounts {
  /** every account connected, on or off */
  all: readonly ModelAccount[]
  /** switched on: the credentials a run may use */
  on: readonly ModelAccount[]
  /** connected anything that runs the agent, on or off: no server key pays
   *  for them. An image-only custom provider doesn't count: it pays for the
   *  models it lists, and the server keys still cover the rest. */
  own: boolean
}
const NO_ACCOUNTS: PayerAccounts = { all: [], on: [], own: false }

/* Included in errors when no image provider is available. */
const DRAW_INSTEAD =
  'Retrying fails the same way until the person connects one; meanwhile use search_images for photography or draw the visual as inline SVG/CSS.'

/** Provider guidance for the resident agent. MCP clients get setup instructions on failure. */
export const IMAGE_PROVIDER_NOTE =
  'It needs an image provider: the person’s ChatGPT subscription, OpenAI API key, Gemini API key or a custom provider with image models, connected and switched on in Settings → Doop Agent (a Claude, OpenRouter, DeepSeek or Kimi connection cannot draw images), or the server’s own image key for someone who has connected no model account. Without one it fails at once saying what to connect: do not retry, use search_images or draw the visual as inline SVG/CSS.'

/* the accounts that can pay for some image model */
const IMAGE_ACCOUNT_KINDS: readonly string[] = ['chatgpt', 'openai-key', 'gemini-key']

function drawsImages(account: ModelAccount): boolean {
  return IMAGE_ACCOUNT_KINDS.includes(account.kind) || Boolean(account.custom?.imageModels?.length)
}

function accountName(account: ModelAccount): string {
  return account.custom?.name ?? ACCOUNT_KIND_LABELS[account.kind as AccountKindName] ?? account.kind
}

function listed(names: readonly string[]): string {
  if (names.length < 2) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** Why no image model at all can run for this payer, and what the person can do about it. */
function noImageProviderReason(accounts: PayerAccounts): string {
  const connect =
    'connect a ChatGPT subscription, an OpenAI API key, a Gemini API key or a custom provider with image models in Settings → Doop Agent'
  const switchedOff = accounts.all.filter((account) => !account.enabled && drawsImages(account))
  if (switchedOff.length > 0) {
    return `image generation is not available: the person’s ${listed(switchedOff.map(accountName))} connection is switched off. Switch it on in Settings → Doop Agent, or ${connect}. ${DRAW_INSTEAD}`
  }
  if (accounts.own) {
    const agents = accounts.all.filter((account) => !account.custom || !drawsOnly(account.custom))
    const names = listed([...new Set(agents.map(accountName))])
    return `image generation is not available: ${connect}. The person’s ${names} connection cannot draw images, and this server’s own image keys only cover people who have connected no model account. ${DRAW_INSTEAD}`
  }
  return `image generation is not available: ${connect} (this server’s operator has not set OPENAI_API_KEY, GEMINI_API_KEY or ARK_API_KEY). ${DRAW_INSTEAD}`
}

function openAiAccount(accounts: readonly ModelAccount[]): ModelAccount | undefined {
  return accounts.find((account) => account.kind === 'chatgpt') ?? openAiKeyAccount(accounts)
}

function openAiKeyAccount(accounts: readonly ModelAccount[]): ModelAccount | undefined {
  return accounts.find((account) => account.kind === 'openai-key' && Boolean(account.apiKey))
}

function geminiAccount(accounts: readonly ModelAccount[]): ModelAccount | undefined {
  return accounts.find((account) => account.kind === 'gemini-key' && Boolean(account.apiKey))
}

/** The connected account of the model's own provider that can run it. */
function nativeGenerator(option: ImageModelOption, accounts: readonly ModelAccount[]): Generator | undefined {
  switch (option.provider) {
    case 'openai': {
      const account = openAiAccount(accounts)
      if (account?.kind === 'chatgpt') return chatgptGenerator(account, option.id)
      if (account?.kind === 'openai-key' && account.apiKey) {
        return apiKeyGenerator(account.apiKey, 'OpenAI', ROUTER_MODEL || modelFor(account), option.id)
      }
      return undefined
    }
    case 'openai-api': {
      /* a ChatGPT subscription cannot run these: its backend ignores the model id */
      const account = openAiKeyAccount(accounts)
      return account?.apiKey ? imageApiGenerator(account.apiKey, 'OpenAI', option.id) : undefined
    }
    case 'gemini': {
      const account = geminiAccount(accounts)
      return account?.apiKey ? geminiGenerator(account.apiKey, 'Gemini', option.id) : undefined
    }
    case 'ark':
      return undefined
  }
}

/** The server's key for the model, if it may pay: only for someone with no
 *  account of their own, on or off (Seedream, which has no BYO account, for
 *  everyone once the operator sets its key). */
function serverGenerator(option: ImageModelOption, own: boolean): Generator | undefined {
  switch (option.provider) {
    case 'openai':
      if (own || !env.OPENAI_API_KEY) return undefined
      return apiKeyGenerator(env.OPENAI_API_KEY, 'server', ROUTER_MODEL || DEFAULT_OPENAI_MODEL, option.id)
    case 'openai-api':
      return own || !env.OPENAI_API_KEY ? undefined : imageApiGenerator(env.OPENAI_API_KEY, 'server', option.id)
    case 'gemini':
      return own || !env.GEMINI_API_KEY ? undefined : geminiGenerator(env.GEMINI_API_KEY, 'server', option.id)
    case 'ark':
      return env.ARK_API_KEY ? arkGenerator(env.ARK_API_KEY, 'server', option.id) : undefined
  }
}

const OR_GATEWAY = 'or list it among a custom provider’s image models'
const MEANWHILE = 'Meanwhile draw the visual as inline SVG/CSS or use search_images.'

/** Why the picked model cannot run, phrased as the fix. */
function unavailableReason(option: ImageModelOption): string {
  switch (option.provider) {
    case 'openai':
      return `${option.name} is not available: connect a ChatGPT subscription or OpenAI API key in Settings (${OR_GATEWAY}), or pick another image model there. ${MEANWHILE}`
    case 'openai-api':
      return `${option.name} needs an OpenAI API key (a ChatGPT subscription cannot choose its image model): connect one in Settings (${OR_GATEWAY}), or pick another image model there. ${MEANWHILE}`
    case 'gemini':
      return `${option.name} is not available: connect a Gemini API key in Settings (${OR_GATEWAY}), or pick another image model there. ${MEANWHILE}`
    case 'ark':
      return `${option.name} is not available on this server (its operator has not set ARK_API_KEY): ${OR_GATEWAY} in Settings, or pick another image model there. ${MEANWHILE}`
  }
}

/** What would draw this model for this payer: their own account of its
 *  provider, else a custom provider serving it, else a server key. */
function imageGenerator(option: ImageModelOption, accounts: PayerAccounts): Generator | undefined {
  const native = nativeGenerator(option, accounts.on)
  if (native) return native
  const route = customImageRoute(option, accounts.on)
  if (route) return customImageGenerator(route, option)
  return serverGenerator(option, accounts.own)
}

function available(option: ImageModelOption, accounts: PayerAccounts): boolean {
  return Boolean(imageGenerator(option, accounts))
}

/** The registry entries this payer could actually run, for the Settings UI. */
export async function imageModelAvailability(
  payerId?: string,
): Promise<{ id: string; available: boolean; selected: boolean; via?: string }[]> {
  const accounts = payerId ? await payerAccounts(payerId).catch(() => NO_ACCOUNTS) : NO_ACCOUNTS
  const chosen = await chosenImageModel(payerId, accounts)
  return IMAGE_MODELS.map((option) => {
    const generator = imageGenerator(option, accounts)
    return {
      id: option.id,
      available: Boolean(generator),
      selected: chosen?.id === option.id,
      /* a gateway's name, so the row says whose key it draws on */
      ...(generator?.ok && generator.via ? { via: generator.via } : {}),
    }
  })
}

let warnedDefault = false

async function payerAccounts(payerId: string): Promise<PayerAccounts> {
  const all = await getAccounts(payerId)
  const own = all.some((account) => !account.custom || !drawsOnly(account.custom))
  return { all, on: all.filter((account) => account.enabled), own }
}

/** The model a run will draw with: the user's pick, else the server default,
 *  else the first entry their credentials can run. */
async function chosenImageModel(
  payerId: string | undefined,
  accounts: PayerAccounts,
): Promise<ImageModelOption | null> {
  const pref = payerId ? await getImagePref(payerId) : undefined
  if (pref) {
    const option = IMAGE_MODELS.find((entry) => entry.id === pref)
    if (option) return option
  }
  const fallback = IMAGE_MODELS.find((entry) => entry.id === DEFAULT_IMAGE_MODEL)
  if (!fallback && !warnedDefault) {
    warnedDefault = true
    console.warn(
      `[image-gen] DOOP_IMAGE_MODEL="${DEFAULT_IMAGE_MODEL}" is not on the image-model registry — ignoring it`,
    )
  }
  if (fallback && available(fallback, accounts)) return fallback
  return IMAGE_MODELS.find((entry) => available(entry, accounts)) ?? fallback ?? null
}

/**
 * The generator for one payer: the image model they picked (else the server
 * default), on their own credentials first, else the matching server key.
 * An explicit pick that cannot run refuses with the fix — it never quietly
 * swaps in a different model or bills a key the user did not choose. When no
 * model at all can run, the refusal names what to connect instead.
 */
export async function generatorFor(payerId?: string): Promise<Generator> {
  /* a lookup failure must not read as "no account": that would quietly move
     the charge from the user's own account onto the server key */
  const accounts = payerId
    ? await payerAccounts(payerId).catch((err) => {
        console.error('[image-gen] could not read the connected model accounts', err)
        throw new Error('could not read your connected model accounts — try again in a moment')
      })
    : NO_ACCOUNTS
  /* nothing at all can draw: say what the person can connect, not why the
     default model in particular cannot run (they never picked it) */
  if (!IMAGE_MODELS.some((entry) => available(entry, accounts))) {
    return { ok: false, reason: noImageProviderReason(accounts) }
  }
  const option = await chosenImageModel(payerId, accounts)
  if (!option) return { ok: false, reason: noImageProviderReason(accounts) }
  return imageGenerator(option, accounts) ?? { ok: false, reason: unavailableReason(option) }
}

/* ---------------------------------------------------------------- */
/* the finished image                                               */
/* ---------------------------------------------------------------- */

/** Recompress the model's png (large) into what a frame should load, and
 *  cut a preview the agent can judge it by. */
async function finish(png: Buffer, billedTo: string): Promise<GeneratedImage> {
  const image = sharp(png)
  const meta = await image.metadata()
  const preview = await sharp(png)
    .resize({ width: PREVIEW_PX, height: PREVIEW_PX, fit: 'inside' })
    .jpeg({ quality: 70 })
    .toBuffer()
  return {
    buf: await image.webp({ quality: 88 }).toBuffer(),
    mime: 'image/webp',
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    preview: { data: preview.toString('base64'), mime: 'image/jpeg' },
    billedTo,
  }
}

const MAX_PROMPT_CHARS = 4000

/** Generate one image for a payer. Throws with a message the agent can act on. */
export async function generateImage(payerId: string | undefined, req: ImageRequest): Promise<GeneratedImage> {
  const prompt = req.prompt.trim()
  if (!prompt) throw new Error('prompt must be a non-empty string')
  if (prompt.length > MAX_PROMPT_CHARS) throw new Error(`prompt is too long (max ${MAX_PROMPT_CHARS} characters)`)
  const generator = await generatorFor(payerId)
  if (!generator.ok) throw new Error(generator.reason)
  try {
    const png = await generator.run({ ...req, prompt })
    return finish(png, generator.label)
  } catch (err) {
    if (err instanceof ModelAuthError && generator.authHint) {
      /* these are the SERVER's credentials — "reconnect your account" would
         send users chasing a connection they don't have */
      throw new Error(`the image provider rejected this server’s ${generator.authHint}`, { cause: err })
    }
    throw err
  }
}

/* exported for tests */
export const _internal = { requestBody, SIZES, ARK_SIZES, GEMINI_ASPECTS, chosenImageModel }
