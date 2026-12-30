import { recordOf } from '../../../shared/isRecord.ts'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { Express, Request, Response } from 'express'
import {
  CLI_DEVICE_CODE_PATH,
  CLI_DEVICE_TOKEN_PATH,
  CLI_EXCHANGE_PATH,
  CLI_SIGN_OUT_PATH,
  USER_CODE_ALPHABET,
  USER_CODE_LENGTH,
  cliCallbackURL,
  cliMachineName,
  formatUserCode,
  normalizeUserCode,
  type CliDeviceGrant,
  type CliDeviceTokenError,
} from '../../../shared/cliConnect.ts'
import { refuse, routesOn, signedIn, type Gate, type SessionUser } from '../../http/apiRoute.ts'
import { answerWithKey, deleteOwnKey, rememberPending, takePending } from './editorConnect.ts'
import { clientAddress } from '../auth.ts'
import { rateLimiter } from '../../http/rateLimit.ts'

/*
 * Exchange the browser code only with the initiating CLI's verifier. Device login must also issue an agent key
 * because a normal session would grant account-wide access. Pending codes do not survive restart.
 */

const CODE_TTL_MS = 2 * 60_000
const DEVICE_TTL_MS = 10 * 60_000
/** seconds between a CLI's polls; RFC 8628 §3.5 has the CLI add five on `slow_down` */
const DEVICE_POLL_INTERVAL_S = 5
/** device sign-ins waiting at once; past it a new one is refused, never a waiting one dropped */
const MAX_DEVICES = 1_000
/** device sign-ins one address may start within the window */
const MAX_STARTS = 10
/** wrong user codes one person, or one address, may try within the window: with 20^8 codes and
 *  at most MAX_DEVICES waiting, ten guesses find one with odds of about 4 in 10 million */
const MAX_MISSES = 10
const RATION_WINDOW_MS = 10 * 60_000

interface Code {
  userId: string
  expires: number
  /** the key's name: the machine it is for */
  name: string
  challenge: string
}

interface DeviceSignIn {
  /** the code the person types, as the server keeps it (no dash) */
  userCode: string
  /** the machine the CLI runs on, for the key's name */
  name: string
  expires: number
  /** when the CLI last polled, to answer `slow_down` to one that polls faster than asked */
  polledAt: number
  /** set when the person approves: the account the key is minted for */
  approvedBy?: string
  denied?: boolean
}

const codes = new Map<string, Code>()
/** device sign-ins by their device code, in the order they started (so expiry order too) */
const devices = new Map<string, DeviceSignIn>()
const starts = rateLimiter({ limit: MAX_STARTS, windowMs: RATION_WINDOW_MS })
const misses = rateLimiter({ limit: MAX_MISSES, windowMs: RATION_WINDOW_MS })

function proves(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128) return false
  const hashed = Buffer.from(createHash('sha256').update(verifier).digest('base64url'))
  const expected = Buffer.from(challenge)
  return hashed.length === expected.length && timingSafeEqual(hashed, expected)
}

function newUserCode(): string {
  const live = new Set([...devices.values()].map((device) => device.userCode))
  for (;;) {
    const code = Array.from(
      { length: USER_CODE_LENGTH },
      () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)],
    ).join('')
    if (!live.has(code)) return code
  }
}

function deviceError(res: Response, error: CliDeviceTokenError, description: string): void {
  res.status(400).json({ error, error_description: description })
}

/** The live, undecided device sign-in the person typed the code of, or null. */
function pendingDevice(userCode: string): DeviceSignIn | null {
  const now = Date.now()
  for (const device of devices.values())
    if (device.userCode === userCode && device.expires > now && !device.approvedBy && !device.denied) return device
  return null
}

/** Only pending device requests may be approved. */
const waitingDevice: Gate<unknown, { user: SessionUser; device: DeviceSignIn }> = {
  admit: (req) => {
    const user = req.user!
    const address = clientAddress(req)
    const guesser = [`user:${user.id}`, ...(address ? [`ip:${address}`] : [])]
    if (guesser.some((key) => misses.retryAfter(key) > 0))
      return refuse(429, 'too many wrong codes — wait a few minutes and try again')
    const userCode = normalizeUserCode(recordOf(req.body).user_code)
    const device = userCode ? pendingDevice(userCode) : null
    if (device) return { user, device }
    for (const key of guesser) misses.take(key)
    return refuse(404, 'no sign-in is waiting for that code')
  },
}

/** Keeps a new device sign-in under a fresh device code, or null when as many are waiting as
 *  the server keeps: a flood of starts is refused rather than pushing out people's sign-ins. */
function storeDevice(device: DeviceSignIn): string | null {
  const now = Date.now()
  for (const [code, entry] of devices) {
    if (entry.expires > now) break
    devices.delete(code)
  }
  if (devices.size >= MAX_DEVICES) return null
  const code = randomBytes(32).toString('base64url')
  devices.set(code, device)
  return code
}

/** Routes the session gate must not cover: mounted before it. */
export function mountCliPublicRoutes(app: Express): void {
  app.post(CLI_EXCHANGE_PATH, async (req: Request, res: Response) => {
    /* taken before it is checked: a wrong verifier uses the code up */
    const body = recordOf(req.body)
    const entry = takePending(codes, body.code)
    if (!entry || !proves(body.verifier, entry.challenge))
      return res.status(400).json({ error: 'this sign-in expired — run `doop login` again' })
    await answerWithKey(res, entry.userId, entry.name)
  })

  app.post(CLI_SIGN_OUT_PATH, deleteOwnKey)

  app.post(CLI_DEVICE_CODE_PATH, (req: Request, res: Response) => {
    /* Starting device login needs no account. Rate-limit it before allocating pending state. */
    const address = clientAddress(req)
    if (address && !starts.take(address))
      return res.status(429).json({ error: 'too many sign-ins started from here — try again in a few minutes' })
    const { name } = recordOf(req.body)
    const device: DeviceSignIn = {
      userCode: newUserCode(),
      name: cliMachineName(typeof name === 'string' ? name : ''),
      expires: Date.now() + DEVICE_TTL_MS,
      polledAt: 0,
    }
    const deviceCode = storeDevice(device)
    if (!deviceCode)
      return res.status(503).json({ error: 'too many sign-ins are waiting — try again in a few minutes' })
    const grant: CliDeviceGrant = {
      device_code: deviceCode,
      user_code: formatUserCode(device.userCode),
      expires_in: DEVICE_TTL_MS / 1000,
      interval: DEVICE_POLL_INTERVAL_S,
    }
    res.set('Cache-Control', 'no-store').json(grant)
  })

  app.post(CLI_DEVICE_TOKEN_PATH, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store')
    const deviceCode: unknown = recordOf(req.body).device_code
    const device = typeof deviceCode === 'string' ? devices.get(deviceCode) : undefined
    const now = Date.now()
    if (!device || device.expires <= now) {
      if (typeof deviceCode === 'string') devices.delete(deviceCode)
      return deviceError(res, 'expired_token', 'this sign-in expired — run `doop login --device` again')
    }
    if (device.denied) {
      devices.delete(deviceCode as string)
      return deviceError(res, 'access_denied', 'the sign-in was cancelled in the browser')
    }
    if (device.approvedBy) {
      /* handed out once: the entry goes before the key is minted */
      devices.delete(deviceCode as string)
      return answerWithKey(res, device.approvedBy, `doop CLI on ${device.name}`)
    }
    /* a little slack, since a poll's own round trip moves it */
    const tooSoon = now - device.polledAt < DEVICE_POLL_INTERVAL_S * 1000 - 1000
    device.polledAt = now
    if (tooSoon) return deviceError(res, 'slow_down', 'poll less often')
    deviceError(res, 'authorization_pending', 'waiting for the approval in the browser')
  })
}

/** Behind the session gate: the signed-in browser approves the CLI. */
export function mountCliSessionRoutes(app: Express): void {
  const on = routesOn(app)

  on('POST /api/cli/connect', signedIn, ({ user, body: request }) => {
    const code = rememberPending(codes, {
      userId: user.id,
      name: `doop CLI on ${request.name}`,
      challenge: request.challenge,
      expires: Date.now() + CODE_TTL_MS,
    })
    const url = cliCallbackURL(request, code)
    return url ? { url } : { code }
  })

  on('POST /api/cli/device/check', waitingDevice, ({ device }) => ({ name: device.name }))

  on('POST /api/cli/device/approve', waitingDevice, ({ device, user }) => {
    device.approvedBy = user.id
    return undefined
  })

  on('POST /api/cli/device/deny', waitingDevice, ({ device }) => {
    device.denied = true
    return undefined
  })
}
