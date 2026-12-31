/* The browser can hand back a code by loopback or manual entry. The verifier stays with the CLI. */

export const CLI_CONNECT_PATH = '/cli/connect'
export const CLI_EXCHANGE_PATH = '/cli/exchange'
/** `doop logout`: deletes the key a browser sign-in minted, so signing in again does not pile keys up */
export const CLI_SIGN_OUT_PATH = '/cli/sign-out'
/** the page a device sign-in is approved on */
export const CLI_DEVICE_PATH = '/cli/device'
/** the CLI starts a device sign-in here, with no credential */
export const CLI_DEVICE_CODE_PATH = '/cli/device/code'
/** the CLI polls here with its device code until the sign-in is approved, denied or expired */
export const CLI_DEVICE_TOKEN_PATH = '/cli/device/token'

const STATE_PATTERN = /^[0-9a-f]{32}$/
/** a SHA-256 in base64url: what the CLI's verifier hashes to */
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/
const MAX_NAME = 40
/** ports a program may listen on without privileges */
const MIN_PORT = 1024
const MAX_PORT = 65535

export interface CliConnectRequest {
  /** the CLI's random per-attempt value, handed back unchanged */
  state: string
  /** the hash of the secret the CLI will prove it holds when it trades the code */
  challenge: string
  /** the machine the CLI runs on, for the key's name */
  name: string
  /** where the CLI listens on this machine; absent when the person pastes the code instead */
  port?: number
}

/** The machine's name as a key is named after it: printable, single-line, short. */
export function cliMachineName(raw: string): string {
  const printable = [...raw].map((char) => (char < ' ' || char === '\u007f' ? ' ' : char)).join('')
  /* cut by character, not by UTF-16 unit: half an emoji is not a name */
  return [...printable.replace(/\s+/g, ' ').trim()].slice(0, MAX_NAME).join('').trim() || 'this computer'
}

/** A request as the page or the server was handed it, or null when it is incomplete or
 *  malformed: every field is checked on both sides. */
export function parseCliConnect(input: {
  state?: unknown
  challenge?: unknown
  name?: unknown
  port?: unknown
}): CliConnectRequest | null {
  const state = typeof input.state === 'string' ? input.state : ''
  const challenge = typeof input.challenge === 'string' ? input.challenge : ''
  if (!STATE_PATTERN.test(state) || !CHALLENGE_PATTERN.test(challenge)) return null
  const name = cliMachineName(typeof input.name === 'string' ? input.name : '')
  if (input.port === undefined || input.port === null || input.port === '') return { state, challenge, name }
  if (typeof input.port !== 'number' && (typeof input.port !== 'string' || !/^\d{1,5}$/.test(input.port))) return null
  const port = Number(input.port)
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) return null
  return { state, challenge, name, port }
}

export function parseCliConnectQuery(search: string): CliConnectRequest | null {
  const query = new URLSearchParams(search)
  return parseCliConnect({
    state: query.get('state') ?? undefined,
    challenge: query.get('challenge') ?? undefined,
    name: query.get('name') ?? undefined,
    port: query.get('port') ?? undefined,
  })
}

/** The page the CLI opens on `server`. */
export function cliConnectURL(server: string, request: CliConnectRequest): string {
  const url = new URL(CLI_CONNECT_PATH, server)
  url.searchParams.set('state', request.state)
  url.searchParams.set('challenge', request.challenge)
  url.searchParams.set('name', request.name)
  if (request.port !== undefined) url.searchParams.set('port', String(request.port))
  return url.href
}

/** Fix the host to loopback so a supplied URL cannot redirect a code to another machine. Null means manual entry. */
export function cliCallbackURL(request: CliConnectRequest, code: string): string | null {
  if (request.port === undefined) return null
  const url = new URL(`http://127.0.0.1:${request.port}/callback`)
  url.searchParams.set('code', code)
  url.searchParams.set('state', request.state)
  return url.href
}

/** The user code's alphabet, as RFC 8628 §6.1 suggests: consonants only, so a code spells no
 *  word, and none that is easily read as another. 20^8 codes, against a few that are live. */
export const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'
export const USER_CODE_LENGTH = 8

/** What the CLI is handed when it starts a device sign-in (RFC 8628 §3.2, less the
 *  verification URI: the page is CLI_DEVICE_PATH on the server the CLI asked). */
export interface CliDeviceGrant {
  /** the secret the CLI polls with; never shown */
  device_code: string
  /** what the person types on the page, as `ABCD-EFGH` */
  user_code: string
  /** seconds the sign-in stays open */
  expires_in: number
  /** seconds to wait between polls */
  interval: number
}

/** A poll's answer while there is no key (RFC 8628 §3.5). */
export type CliDeviceTokenError = 'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied'

/** A user code as the person reads it: two halves of four. */
export function formatUserCode(code: string): string {
  return `${code.slice(0, USER_CODE_LENGTH / 2)}-${code.slice(USER_CODE_LENGTH / 2)}`
}

/** A user code as it was typed (any case, with or without the dash and spaces) in the form the
 *  server keeps it, or null when it cannot be one. */
export function normalizeUserCode(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const code = input.toUpperCase().replace(/[\s-]/g, '')
  if (code.length !== USER_CODE_LENGTH) return null
  return [...code].every((char) => USER_CODE_ALPHABET.includes(char)) ? code : null
}
