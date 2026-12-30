import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export type SignInProvider = 'chatgpt' | 'mistral-sub'

interface PendingSignIn {
  provider: SignInProvider
  userId: string
  verifier: string
  at: number
}

const pending = new Map<string, PendingSignIn>()
export const PENDING_TTL_MS = 15 * 60_000

function sweepPending() {
  const cutoff = Date.now() - PENDING_TTL_MS
  for (const [state, entry] of pending) if (entry.at < cutoff) pending.delete(state)
}

/** What the authorize URL carries. The verifier stays here until the code comes back. */
export function beginSignIn(provider: SignInProvider, userId: string): { state: string; challenge: string } {
  sweepPending()
  const verifier = randomBytes(48).toString('base64url')
  const state = randomBytes(24).toString('base64url')
  pending.set(state, { provider, userId, verifier, at: Date.now() })
  return { state, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

function equalState(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function withState(provider: SignInProvider, state: string) {
  return [...pending].find(([candidate, entry]) => entry.provider === provider && equalState(candidate, state))
}

/** A bare code has no state. Use only this user's latest pending attempt. */
function latestOf(provider: SignInProvider, userId: string) {
  return [...pending]
    .filter(([, entry]) => entry.provider === provider && entry.userId === userId)
    .sort(([, a], [, b]) => b.at - a.at)[0]
}

/** Ends the sign-in a pasted or caught redirect belongs to, and gives what its code is exchanged with. */
export function takeSignIn(
  provider: SignInProvider,
  userId: string,
  pasted: string,
): { code: string; verifier: string } {
  sweepPending()
  const { code, state } = parseAuthCode(pasted, provider === 'chatgpt' ? 'OpenAI' : 'Mistral')
  const [key, entry] = (state ? withState(provider, state) : latestOf(provider, userId)) ?? []
  if (!key || entry?.userId !== userId) throw new Error('That sign-in expired — start the connection again')
  pending.delete(key)
  return { code, verifier: entry.verifier }
}

export function userIdForState(state: string, provider: SignInProvider): string | undefined {
  return withState(provider, state)?.[1].userId
}

/** Remote users can paste the full redirect URL or just the code. */
export function parseAuthCode(input: string, provider = 'OpenAI'): { code: string; state?: string } {
  const raw = input.trim()
  if (!raw) throw new Error('Paste the URL you were redirected to (or the code from it)')
  if (raw.includes('://') || raw.startsWith('localhost')) {
    let url: URL
    try {
      url = new URL(raw.includes('://') ? raw : `http://${raw}`)
    } catch {
      throw new Error("That doesn't look like the redirect URL — copy the whole address bar")
    }
    const error = url.searchParams.get('error')
    if (error)
      throw new Error(`${provider} refused the connection: ${url.searchParams.get('error_description') || error}`)
    const code = url.searchParams.get('code')
    if (!code) throw new Error('That URL has no ?code= in it — copy the address you were redirected to')
    return { code, ...(url.searchParams.get('state') ? { state: url.searchParams.get('state')! } : {}) }
  }
  return { code: raw }
}
