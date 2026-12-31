import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CLI_DEVICE_CODE_PATH,
  CLI_DEVICE_PATH,
  CLI_DEVICE_TOKEN_PATH,
  CLI_EXCHANGE_PATH,
  CLI_SIGN_OUT_PATH,
  cliConnectURL,
  cliMachineName,
  type CliConnectRequest,
  type CliDeviceGrant,
  type CliDeviceTokenError,
} from '../../shared/cliConnect.ts'
import { CliError, EXIT } from './errors.ts'

// Keep approval prompts on stderr so scripts can read the command result from stdout.

const APPROVAL_TIMEOUT_MS = 5 * 60_000

export interface SignedIn {
  key: string
  user: { name: string; email: string }
}

function page(title: string, body: string): string {
  return `<!doctype html><meta charset="utf-8"><title>doop</title>
<body style="font: 16px system-ui, sans-serif; margin: 20vh auto; max-width: 28em; text-align: center">
<h1 style="font-weight: 600; font-size: 24px">${title}</h1>
<p>${body}</p>`
}

function say(line: string): void {
  process.stderr.write(`${line}\n`)
}

/** Opens `url` in the person's browser, if this machine has one to open. `BROWSER=none`
 *  says not to, as it does for other tools. No shell is involved on any platform: the
 *  link's `&` separators would be read by one as the end of the command. */
function openBrowser(url: string, env: NodeJS.ProcessEnv): void {
  if (env.BROWSER === 'none') return
  const [command, ...args] =
    process.platform === 'darwin'
      ? ['open', url]
      : process.platform === 'win32'
        ? ['rundll32', 'url.dll,FileProtocolHandler', url]
        : ['xdg-open', url]
  try {
    const child = spawn(command ?? 'open', args, { stdio: 'ignore', detached: true })
    /* no browser to open is not a failure: the link was printed */
    child.on('error', () => {})
    child.unref()
  } catch {
    /* the same */
  }
}

/** Waits for the browser to come back to the loopback address with the code of this attempt,
 *  trades it, and only then tells the tab how it went: the page must not say "signed in" for
 *  a code the server then refuses. */
function waitForKey(listener: Server, state: string, trade: (code: string) => Promise<SignedIn>): Promise<SignedIn> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new CliError(
            'nobody approved the sign-in within five minutes',
            EXIT.timeout,
            'run `doop login` again, or `doop login --no-browser` to paste a code instead',
          ),
        ),
      APPROVAL_TIMEOUT_MS,
    )
    let traded = false
    listener.on('request', (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const code = url.searchParams.get('code')
      /* anything else that finds the port is not this sign-in, and the code is traded once */
      if (traded || url.pathname !== '/callback' || !code || url.searchParams.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('This is not the sign-in the doop CLI is waiting for.')
        return
      }
      traded = true
      clearTimeout(timer)
      trade(code).then(
        (signedIn) => {
          res
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(
              page(
                'Signed in.',
                'The doop CLI has what it needs. You can close this tab and go back to your terminal.',
              ),
            )
          resolve(signedIn)
        },
        (error: unknown) => {
          res
            .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
            .end(page('That did not work.', 'The doop CLI could not finish signing in. Your terminal says why.'))
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  })
}

async function pasteCode(): Promise<string> {
  if (!process.stdin.isTTY)
    throw new CliError(
      'there is no terminal to paste the code into',
      EXIT.auth,
      'run `doop login` where a browser can open, or sign in with a key: `doop login --key <key>`',
    )
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return (await prompt.question('Code: ')).trim()
  } finally {
    prompt.close()
  }
}

type Answer = Partial<SignedIn> & Partial<CliDeviceGrant> & { error?: string }

/** POSTs `body` as JSON to `path` on `server`: whether it went through, and whatever JSON came
 *  back (none from a server from before the route, which answers with its app's page). With
 *  `timeoutMs`, a request and its answer that take longer are given up as unreachable. */
async function postJson(
  server: string,
  path: string,
  body: unknown,
  timeoutMs?: number,
): Promise<{ ok: boolean; status: number; body: Answer }> {
  try {
    const response = await fetch(`${server}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }),
    })
    const text = await response.text()
    let parsed: Answer = {}
    try {
      parsed = JSON.parse(text) as Answer
    } catch {
      /* not JSON: an older server's app page */
    }
    return { ok: response.ok, status: response.status, body: parsed }
  } catch (error) {
    throw new CliError(`could not reach ${server}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function exchange(server: string, code: string, verifier: string): Promise<SignedIn> {
  const { ok, body } = await postJson(server, CLI_EXCHANGE_PATH, { code, verifier })
  if (ok && body.key && body.user) return { key: body.key, user: body.user }
  /* a server from before this sign-in answers the path with its app's page */
  if (!body.error)
    throw new CliError(
      `${server} has no browser sign-in for the CLI`,
      EXIT.auth,
      'make a key in Settings → Agent keys and run `doop login --key <key>`',
    )
  throw new CliError(body.error, EXIT.auth)
}

/** Deletes a key this CLI was handed, on the server. False when the server could not be
 *  reached: the key is forgotten here either way, and can be removed in Settings. */
export async function revokeKey(server: string, key: string): Promise<boolean> {
  try {
    const response = await fetch(`${server}${CLI_SIGN_OUT_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    })
    return response.status === 204
  } catch {
    return false
  }
}

/** A loopback port to hear the browser on, or null where this machine will not give one
 *  (a sandbox, a container without a loopback interface). */
function listen(): Promise<Server | null> {
  const listener = createServer()
  return new Promise((resolve) => {
    listener.once('error', () => resolve(null))
    listener.listen(0, '127.0.0.1', () => resolve(listener))
  })
}

/** Nobody is there to approve in a pipeline, and waiting minutes for them stalls it. */
function refuseInCi(env: NodeJS.ProcessEnv): void {
  if (env.CI)
    throw new CliError(
      'there is nobody to approve a browser sign-in in CI',
      EXIT.auth,
      'make an agent key in Settings → Agent keys and set DOOP_API_KEY, or run `doop login --key <key>`',
    )
}

export async function browserLogin(server: string, env: NodeJS.ProcessEnv, noBrowser: boolean): Promise<SignedIn> {
  refuseInCi(env)
  const verifier = randomBytes(32).toString('base64url')
  const request: CliConnectRequest = {
    state: randomBytes(16).toString('hex'),
    challenge: createHash('sha256').update(verifier).digest('base64url'),
    name: cliMachineName(hostname().replace(/\.local$/, '')),
  }
  const listener = noBrowser ? null : await listen()
  if (!listener) {
    if (!noBrowser)
      say(
        'This machine gave the CLI no port to hear the browser on: paste the code instead ' +
          '(or run `doop login --device` to approve from any device with nothing to paste).',
      )
    say(`Open this link on any device, sign in and approve:\n\n  ${cliConnectURL(server, request)}\n`)
    say('Then paste the code it shows here.')
    return exchange(server, await pasteCode(), verifier)
  }
  try {
    const url = cliConnectURL(server, { ...request, port: (listener.address() as AddressInfo).port })
    say(`Approve the doop CLI in your browser to finish signing in:\n\n  ${url}\n`)
    say('Waiting for the approval… (no browser on this machine? run `doop login --device`)')
    openBrowser(url, env)
    return await waitForKey(listener, request.state, (code) => exchange(server, code, verifier))
  } finally {
    listener.close()
    listener.closeAllConnections()
  }
}

/** the longest one poll for the key may take, its answer read included */
const POLL_TIMEOUT_MS = 20_000

/** Polls for the key until the person approves on the page, as RFC 8628 §3.4 has a device do:
 *  every `interval` seconds, five more after each `slow_down`, until the grant expires. */
async function pollForKey(server: string, grant: CliDeviceGrant): Promise<SignedIn> {
  const deadline = Date.now() + grant.expires_in * 1000
  let interval = grant.interval
  while (Date.now() < deadline) {
    await sleep(interval * 1000)
    const left = deadline - Date.now()
    if (left <= 0) break
    /* a dropped connection, a stalled one or a server mid-deploy is not the end of a ten-minute
       wait: the next poll may well get through, and the person may be approving right now. A
       poll never runs past the grant's lifetime, nor long enough to hold up the polls after it */
    const answer = await postJson(
      server,
      CLI_DEVICE_TOKEN_PATH,
      { device_code: grant.device_code },
      Math.min(left, POLL_TIMEOUT_MS),
    ).catch(() => null)
    if (!answer || answer.status >= 500) continue
    const { ok, body } = answer
    if (ok && body.key && body.user) return { key: body.key, user: body.user }
    const error = body.error as CliDeviceTokenError | undefined
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') {
      interval += 5
      continue
    }
    if (error === 'access_denied')
      throw new CliError(
        'the sign-in was cancelled in the browser',
        EXIT.auth,
        'run `doop login --device` to start again',
      )
    /* before its time is up the server has forgotten the sign-in: it restarted, most likely */
    if (error === 'expired_token' && Date.now() < deadline - interval * 1000)
      throw new CliError(
        `${server} no longer knows this sign-in (it may have restarted)`,
        EXIT.auth,
        'run `doop login --device` for a new code',
      )
    if (error === 'expired_token') break
    throw new CliError(body.error ?? `${server} could not finish the sign-in`, EXIT.auth)
  }
  throw new CliError('nobody approved the sign-in in time', EXIT.timeout, 'run `doop login --device` for a new code')
}

/** `doop login --device`: the person approves on any device by typing the code printed here,
 *  and nothing has to come back to this terminal by hand (shared/cliConnect.ts). */
export async function deviceLogin(server: string, env: NodeJS.ProcessEnv): Promise<SignedIn> {
  refuseInCi(env)
  const { ok, body } = await postJson(server, CLI_DEVICE_CODE_PATH, {
    name: cliMachineName(hostname().replace(/\.local$/, '')),
  })
  const { device_code, user_code, expires_in, interval } = body
  if (!ok || !device_code || !user_code || !expires_in || !interval)
    throw new CliError(
      body.error ?? `${server} has no device sign-in for the CLI`,
      EXIT.auth,
      'run `doop login --no-browser` to paste a code instead',
    )
  say(`Open this page on any device, sign in and enter the code:\n\n  ${new URL(CLI_DEVICE_PATH, server).href}\n`)
  say(`  ${user_code}\n`)
  say(`Waiting for the approval… (the code works for ${Math.round(expires_in / 60)} minutes)`)
  return pollForKey(server, { device_code, user_code, expires_in, interval })
}
