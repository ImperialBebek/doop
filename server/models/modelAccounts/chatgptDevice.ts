import { isRecord } from '../../../shared/isRecord.ts'
import type { DeviceFlow } from '../../../shared/api/modelAccounts.ts'
import { env } from '../../env.ts'
import { AUTH_USER_AGENT, CLIENT_ID, ISSUER, exchangeAndSave } from './chatgptSignIn.ts'
import { describe } from './tokenAnswer.ts'

const DEVICE_VERIFICATION_URL = env.CHATGPT_DEVICE_URL ?? `${ISSUER}/codex/device`

/* Device codes are issued for a different redirect URI than the browser flow. */
const DEVICE_API = '/api/accounts'
const DEVICE_REDIRECT_URI = `${ISSUER}/deviceauth/callback`
const DEVICE_TTL_MS = 15 * 60_000

interface DeviceState extends DeviceFlow {
  at: number
  cancelled?: boolean
}

const deviceFlows = new Map<string, DeviceState>()

function sweepDeviceFlows() {
  const cutoff = Date.now() - DEVICE_TTL_MS
  for (const [userId, flow] of deviceFlows) if (flow.at < cutoff) deviceFlows.delete(userId)
}

async function deviceRequest(path: string, body: Record<string, string>): Promise<Response> {
  return fetch(new URL(`${DEVICE_API}${path}`, ISSUER), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': AUTH_USER_AGENT },
    body: JSON.stringify(body),
  })
}

export async function beginDeviceAuth(userId: string): Promise<DeviceFlow> {
  sweepDeviceFlows()
  cancelDeviceAuth(userId)
  const res = await deviceRequest('/deviceauth/usercode', { client_id: CLIENT_ID })
  const text = await res.text()
  if (!res.ok) {
    /* A blocked request can look like a disabled device flow. Report it separately. */
    if (text.includes('Just a moment') || text.includes('challenges.cloudflare.com')) {
      throw new Error('OpenAI blocked this server from starting a device sign-in. Use the browser sign-in instead.')
    }
    throw new Error(
      res.status === 403 || res.status === 401
        ? 'OpenAI refused to issue a device code. Turn on "device code authorization" in ChatGPT → Settings → Security (workspace members need an admin to allow it), then try again.'
        : `OpenAI could not start a device sign-in (${res.status}). ${describe(text) || ''}`.trim(),
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('OpenAI returned an unreadable device-code response')
  }
  if (!isRecord(parsed)) throw new Error('OpenAI returned an unreadable device-code response')
  const deviceAuthId = parsed.device_auth_id
  const userCode = parsed.user_code || parsed.usercode
  if (typeof deviceAuthId !== 'string' || !deviceAuthId || typeof userCode !== 'string' || !userCode)
    throw new Error('OpenAI did not return a device code')

  const flow: DeviceState = {
    userCode,
    verificationUrl: DEVICE_VERIFICATION_URL,
    status: 'pending',
    at: Date.now(),
  }
  deviceFlows.set(userId, flow)
  void pollDeviceAuth(userId, flow, deviceAuthId, userCode, Math.max(1, Number(parsed.interval) || 5) * 1000)
  return { userCode: flow.userCode, verificationUrl: flow.verificationUrl, status: 'pending' }
}

async function pollDeviceAuth(
  userId: string,
  own: DeviceState,
  deviceAuthId: string,
  userCode: string,
  intervalMs: number,
) {
  const deadline = Date.now() + DEVICE_TTL_MS
  /* A restarted sign-in replaces the flow. Ignore results from the earlier poller. */
  const live = () => (!own.cancelled && deviceFlows.get(userId) === own ? own : null)
  const fail = (message: string) => {
    const flow = live()
    if (flow) Object.assign(flow, { status: 'error', error: message })
  }
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
    if (!live()) return
    let res: Response
    try {
      res = await deviceRequest('/deviceauth/token', { device_auth_id: deviceAuthId, user_code: userCode })
    } catch {
      continue // transient network trouble: keep waiting rather than giving up
    }
    /* Both statuses can mean approval is still pending. */
    if (res.status === 403 || res.status === 404) continue
    if (!res.ok) {
      fail(`OpenAI rejected the device sign-in (${res.status})`)
      return
    }
    let granted: { authorization_code?: string; code_verifier?: string }
    try {
      granted = (await res.json()) as typeof granted
    } catch {
      fail('OpenAI returned an unreadable approval')
      return
    }
    if (!granted.authorization_code || !granted.code_verifier) {
      fail('OpenAI approved the sign-in but returned no authorization code')
      return
    }
    try {
      await exchangeAndSave(userId, granted.authorization_code, granted.code_verifier, DEVICE_REDIRECT_URI)
      const done = live()
      if (done) done.status = 'connected'
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Could not finish connecting that account')
    }
    return
  }
  fail('That code expired before it was approved — start again.')
}

export function deviceAuthStatus(userId: string): DeviceFlow | null {
  sweepDeviceFlows()
  const flow = deviceFlows.get(userId)
  if (!flow) return null
  return {
    userCode: flow.userCode,
    verificationUrl: flow.verificationUrl,
    status: flow.status,
    ...(flow.error ? { error: flow.error } : {}),
  }
}

export function cancelDeviceAuth(userId: string) {
  const flow = deviceFlows.get(userId)
  if (flow) flow.cancelled = true
  deviceFlows.delete(userId)
}

/**
 * Le Chat uses the ID token as the inference bearer and requires the organization and workspace in the request
 * headers.
 */
