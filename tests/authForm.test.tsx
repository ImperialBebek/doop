// @vitest-environment happy-dom
import { expectText } from './support/expectText.ts'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/* in place before the auth client loads: better-auth keeps the fetch it finds when the client
   is created, not per request */
const fetchMock = vi.hoisted(() => {
  const mock = vi.fn()
  globalThis.fetch = mock
  return mock
})
vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))
import { AuthPage } from '../src/pages/AuthPage'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/* What /api/oidc-config answers: no providers and the default policy, unless a test overrides
   parts of it. */
const DEFAULT_LOGIN = {
  enabled: false,
  google: false,
  microsoft: false,
  github: false,
  apple: false,
  emailPasswordSignup: true,
  ssoAutoRedirect: false,
}

let root: Root
let container: HTMLDivElement
let loginConfig: Record<string, unknown>
/* The sign-up POST answers with whatever the test set: one of better-auth's own error bodies,
   or the JSON a platform edge sends when it answers instead of the app (Railway's, whose `code`
   is a number). */
let signUpResponse: { status: number; body: unknown }
/** every SSO start the page made (the body of POST /api/auth/sign-in/social) */
let oauthStarts: { provider: string }[]
/** every unhandled rejection the page produced, the shape PostHog reports: the submit handler
 *  runs inside a promise, so a throw in it surfaces as one rather than as a render error */
let rejections: string[]
const onRejection = (reason: unknown) => rejections.push(String(reason))

beforeEach(() => {
  loginConfig = { ...DEFAULT_LOGIN }
  signUpResponse = { status: 500, body: {} }
  oauthStarts = []
  rejections = []
  process.on('unhandledRejection', onRejection)
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    /* better-auth hands fetch a URL object; the app's own calls pass strings */
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('/api/oidc-config')) return Response.json(loginConfig)
    if (url.includes('/api/auth/sign-up/email')) return Response.json(signUpResponse.body, signUpResponse)
    if (url.includes('/api/auth/sign-in/social')) {
      oauthStarts.push(JSON.parse(expectText(init?.body)) as { provider: string })
      /* the "provider" is this page's #idp */
      return Response.json({ url: `${location.pathname}${location.search}#idp`, redirect: true })
    }
    /* the session check and anything else: signed out */
    return Response.json(null)
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  process.off('unhandledRejection', onRejection)
  fetchMock.mockReset()
  vi.restoreAllMocks()
  history.replaceState(null, '', '/')
})

/** Render the form at `url` and let its policy request land. */
async function open(url = '/') {
  history.replaceState(null, '', url)
  await act(async () => root.render(<AuthPage />))
  await settle(() => !!document.querySelector('[data-slot="auth-card-text"]'))
}

/** Wait, letting React and the page's requests run, until `ready` holds. */
async function settle(ready: () => boolean) {
  for (let turn = 0; turn < 100 && !ready(); turn++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
  }
  expect(ready()).toBe(true)
}

function buttonLabels(): string[] {
  return [...document.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '')
}

async function clickButton(label: string) {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(label))
  if (!button) throw new Error(`no button "${label}" in ${JSON.stringify(buttonLabels())}`)
  await act(async () => button.click())
}

async function type(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector)
  if (!input) throw new Error(`no field ${selector}`)
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('sign-up form error handling', () => {
  /** Load the form, choose what the sign-up POST answers, and submit it. */
  async function signUp(status: number, body: unknown) {
    signUpResponse = { status, body }
    await open()
    await clickButton('No account yet? Sign up')
    await type('input[autocomplete="name"]', 'New Person')
    await type('input[autocomplete="email"]', 'newcomer@example.test')
    await type('input[autocomplete="new-password"]', 'password12345')
    await clickButton('Sign up')
    /* settled: the form has something to say, or submitting threw */
    await settle(() => !!document.querySelector('[data-slot="callout"]') || rejections.length > 0)
  }

  /** The text of the error the form shows. */
  function errorText(): string {
    return document.querySelector('[data-slot="callout"]')?.textContent ?? ''
  }

  /** Nothing in the submit threw: no unhandled rejection. */
  function noCrash() {
    expect(rejections).toEqual([])
  }

  it('says the app could not be reached when the platform answers instead of it', async () => {
    /* Railway's edge, verbatim: it answers in its own shape whenever it cannot
       reach the container (every deploy restart), and its `code` is a NUMBER.
       Matching that with String.prototype.startsWith threw inside the submit
       handler, which left the form with no message at all. */
    await signUp(502, {
      status: 'error',
      code: 502,
      message: 'Application failed to respond',
      request_id: 'Ks3Nn1gLSsmRxT8ZTqA3dQ',
    })
    noCrash()
    expect(errorText()).toContain('doop could not be reached')
    /* the form is usable again, not stuck mid-submit */
    expect(document.querySelector('button[type="submit"]')?.textContent).toBe('Sign up')
  })

  it('offers sign-in when the account already exists', async () => {
    await signUp(422, {
      code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL',
      message: 'User already exists. Use another email.',
    })
    noCrash()
    expect(errorText()).toContain('An account with this email already exists.')
    expect(errorText()).toContain('Sign in instead')
  })

  it('shows what the API said for every other failure', async () => {
    await signUp(400, { code: 'PASSWORD_TOO_SHORT', message: 'Password too short' })
    noCrash()
    expect(errorText()).toContain('Password too short')
  })
})

/* The instance's sign-in policy (Admin → Sign-in) on the real form. */
describe('sign-in policy', () => {
  const SSO = { enabled: true, displayName: 'Zitadel' }
  let assigned: string[]

  beforeEach(() => {
    /* a full navigation, which happy-dom cannot make: recorded, and a test that follows one
       renders the form again at the address it went to */
    assigned = []
    vi.spyOn(location, 'assign').mockImplementation((to) => void assigned.push(String(to)))
  })

  /** Open the form under a policy, with any extra query the page should see. */
  async function openUnder(login: Record<string, unknown>, extra = '') {
    Object.assign(loginConfig, login)
    await open(`/${extra ? `?${extra}` : ''}`)
  }

  it('offers sign-up by default', async () => {
    await openUnder({})
    expect(buttonLabels()).toContain('No account yet? Sign up')
  })

  it('hides sign-up when email/password sign-up is off', async () => {
    await openUnder({ emailPasswordSignup: false })
    const labels = buttonLabels()
    expect(labels).toContain('Sign in')
    expect(labels).not.toContain('No account yet? Sign up')
  })

  it('goes straight to the provider when the policy says so', async () => {
    await openUnder({ ...SSO, ssoAutoRedirect: true })
    await settle(() => location.hash === '#idp')
    expect(oauthStarts.map((s) => s.provider)).toEqual(['oidc'])
    /* what the visitor saw meanwhile: the redirect card, with the way out */
    expect(buttonLabels()).toContain('Sign in another way')
  })

  it('keeps the rest of the query when the visitor asks for the card', async () => {
    await openUnder({ ...SSO, ssoAutoRedirect: true }, 'redirect_to=%2Fc%2Fabc')
    await settle(() => location.hash === '#idp')
    await clickButton('Sign in another way')
    expect(assigned).toHaveLength(1)
    /* the full navigation: the card the new page draws */
    act(() => root.unmount())
    root = createRoot(container)
    await open(assigned[0])
    await settle(() => buttonLabels().some((label) => label.includes('Sign in with Zitadel')))
    expect(new URLSearchParams(location.search).get('manual')).toBe('1')
    expect(new URLSearchParams(location.search).get('redirect_to')).toBe('/c/abc')
  })

  it('shows the card instead when asked for it, or after the provider failed', async () => {
    await openUnder({ ...SSO, ssoAutoRedirect: true }, 'manual=1')
    await settle(() => buttonLabels().includes('Sign in with Zitadel'))
    expect(oauthStarts).toHaveLength(0)

    act(() => root.unmount())
    root = createRoot(container)
    await openUnder({ ...SSO, ssoAutoRedirect: true }, 'error=account_not_linked')
    await settle(() => !!document.querySelector('[data-slot="callout"]'))
    expect(buttonLabels()).toContain('Sign in with Zitadel')
    expect(oauthStarts).toHaveLength(0)
  })
})
