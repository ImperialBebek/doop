import { z } from 'zod'
import type { RunnerProvider } from '../agentRunner.ts'
import type { CustomProviderConfig, CustomProviderKind } from '../customProvider.ts'
import type { AccountKindName, ModelOption } from '../modelMenu.ts'
import { anyText, orIgnored, readByWrite } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* A person's own model accounts: what keeps the Doop Agent running once the free tasks are gone.
   Keys and tokens stay on the server: no answer carries one. */

/** A built-in provider, or a custom one a person added (`custom:<id>`). */
export type ModelAccountKind = AccountKindName | CustomProviderKind

/** The kinds connected by pasting a key; the others sign in. */
export type ModelKeyKind = Exclude<AccountKindName, 'chatgpt' | 'mistral-sub'>

/** One connected model account, as Settings shows it. */
export interface ModelAccountStatus {
  kind: ModelAccountKind
  /** off keeps the credential but takes the account out of use */
  enabled: boolean
  email?: string
  plan?: string
  /** the model tier this account runs on right now */
  model?: string
  /** the reasoning effort in effect; the kinds that take one have one */
  effort?: string
  connectedAt: number
  /** The subscription sign-in was refused; it runs nothing until reconnected. */
  signedOut?: true
  /** a custom provider's description: never its key or header values */
  custom?: CustomProviderConfig & { headerNames: string[]; hasKey: boolean }
}

/** The Settings pane's view: every connected account, on or off, and which connection runs work
 *  nobody picked one for. Every change answers with it, so the pane re-renders from the answer. */
export interface ModelAccounts {
  accounts: ModelAccountStatus[]
  default?: RunnerProvider
  /** false when the server has switched the ChatGPT flow off */
  chatgptEnabled: boolean
  /** false when the server has no MISTRAL_OAUTH_CLIENT_ID configured */
  mistralSubEnabled: boolean
  /** the menu each provider's picker offers: curated for the built-in
   *  kinds, as listed for each connected custom provider */
  menus: Partial<Record<ModelAccountKind, ModelOption[]>>
  /** false when the server has switched custom providers off */
  customProviders?: boolean
}

/** The connected provider's live model list, or the curated menu when the
 *  provider could not be asked (`live: false`, with the reason in `error`). */
export interface ModelCatalog {
  models: ModelOption[]
  live: boolean
  error?: string
}

/** An in-flight device sign-in: the user types `userCode` at `verificationUrl`
 *  and the server polls OpenAI until they approve. */
export interface DeviceFlow {
  userCode: string
  verificationUrl: string
  status: 'pending' | 'connected' | 'error'
  error?: string
}

/** What the custom provider form sends. A key or headers left out keep the
 *  stored ones on an edit; an empty key clears it. */
export interface CustomProviderInput extends CustomProviderConfig {
  apiKey?: string
  headers?: Record<string, string>
}
/** `kind` when it is one being edited: what is left out is then what is stored for it */
type EditedProvider = { kind?: CustomProviderKind }

/** Where to approve the sign-in. `catching`: the server picks the redirect up itself, so there is
 *  nothing to paste. */
type SignIn = { url: string; state: string; catching: boolean }
/** the address the sign-in ended on, pasted back */
const redirect = z.object({ redirect: anyText })
const accounts = json<ModelAccounts>()
const withKey = { body: z.object({ apiKey: anyText }), answer: accounts }

export const modelAccountRoutes = {
  'GET /api/model-account': { answer: accounts, failure: 'account status unavailable' },
  'GET /api/model-account/models': {
    query: z.object({ kind: z.string('unknown account kind') }),
    answer: json<ModelCatalog>(),
    failure: 'models unavailable',
  },
  /* one of the three at a time; an empty model is the server's default */
  'PATCH /api/model-account/:kind': {
    body: z.object({ enabled: orIgnored(z.boolean()), effort: anyText.optional(), model: anyText.optional() }),
    answer: accounts,
  },
  'DELETE /api/model-account/:kind': { answer: accounts },

  'POST /api/model-account/chatgpt/authorize': { answer: json<SignIn>() },
  'POST /api/model-account/chatgpt': { body: redirect, answer: accounts },
  'POST /api/model-account/chatgpt/device': { answer: json<DeviceFlow>() },
  'GET /api/model-account/chatgpt/device': { answer: json<DeviceFlow | { status: 'none' }>() },
  'DELETE /api/model-account/chatgpt/device': { answer: json<{ ok: true }>() },
  'POST /api/model-account/mistral-sub/authorize': { answer: json<SignIn>() },
  'POST /api/model-account/mistral-sub': { body: redirect, answer: accounts },

  'POST /api/model-account/openai-key': withKey,
  'POST /api/model-account/anthropic-key': withKey,
  'POST /api/model-account/openrouter-key': withKey,
  'POST /api/model-account/gemini-key': withKey,
  'POST /api/model-account/deepseek-key': withKey,
  'POST /api/model-account/kimi-key': withKey,
  'POST /api/model-account/kimi-code': withKey,
  'POST /api/model-account/mistral-key': withKey,

  /* any OpenAI- or Anthropic-compatible endpoint, by its base URL (shared/customProvider.ts, which
     checks what the form sends). It becomes an account of kind `custom:<id>` */
  'POST /api/custom-providers': { body: readByWrite<CustomProviderInput>(), answer: accounts },
  'PUT /api/custom-providers/:kind': { body: readByWrite<CustomProviderInput>(), answer: accounts },
  /** the endpoint's own model ids */
  'POST /api/custom-providers/models': {
    body: readByWrite<Pick<CustomProviderInput, 'apiType' | 'baseUrl' | 'apiKey' | 'headers'> & EditedProvider>(),
    answer: json<{ models: string[] }>(),
  },
  /** one turn on `model` that has to call a tool: the agent cannot work without it */
  'POST /api/custom-providers/test': {
    body: readByWrite<CustomProviderInput & EditedProvider & { model: string }>(),
    answer: json<{ ok: true; model: string }>(),
  },
} satisfies RouteTable
