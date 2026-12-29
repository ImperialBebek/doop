import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { db } from '../server/db/index.ts'
import { modelAccounts } from '../server/db/schema.ts'
import { addPeople } from './support/people.ts'

/* the real schema on an in-memory database: a refresh reads the stored row
   and writes the new pair, or drops a refused one, back onto it */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const { withFreshToken, getAccount, statusOf } = await import('../server/models/modelAccounts.ts')
const { ModelAuthError, ModelConfigurationError } = await import('../server/models/openaiAgent.ts')
type ModelAccount = import('../server/models/modelAccounts.ts').ModelAccount

/* Alice's ChatGPT connection, its access token long expired */
beforeEach(async () => {
  await addPeople('alice')
  await db.insert(modelAccounts).values({
    userId: 'alice',
    kind: 'chatgpt',
    accessToken: 'old',
    refreshToken: 'refresh-1',
    expiresAt: 1,
    connectedAt: 1,
    updatedAt: 1,
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await db.delete(modelAccounts)
})

const stored = async () => (await getAccount('alice', 'chatgpt'))!

const expired = (model: string, effort: ModelAccount['effort']): ModelAccount => ({
  userId: 'alice',
  kind: 'chatgpt',
  accessToken: 'old',
  refreshToken: 'refresh-1',
  expiresAt: 1,
  model,
  effort,
  enabled: true,
  connectedAt: 1,
})

const tokenResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const granted = (refreshToken: string) =>
  tokenResponse({ access_token: `access-for-${refreshToken}`, refresh_token: refreshToken, expires_in: 864_000 })
const refused = (code = 'refresh_token_invalidated') =>
  tokenResponse(
    { error: { message: 'Could not validate your refresh token. Please try signing in again.', code } },
    401,
  )

/* Two tasks on different canvases, each with its own pick, both finding the
   token expired: one refresh is spent, and each keeps the model and effort it
   was sent with rather than the first caller's. */
it('shares one refresh between racing tasks without swapping their picks', async () => {
  let release: (res: Response) => void = () => {}
  const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((resolve) => (release = resolve)))
  const first = withFreshToken(expired('gpt-5.6-terra', 'high'))
  const second = withFreshToken(expired('gpt-5.6-luna', 'low'))
  /* the refresh reads the row before it asks OpenAI */
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
  release(granted('refresh-2'))
  const [a, b] = await Promise.all([first, second])
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(a).toMatchObject({ refreshToken: 'refresh-2', model: 'gpt-5.6-terra', effort: 'high' })
  expect(b).toMatchObject({ refreshToken: 'refresh-2', model: 'gpt-5.6-luna', effort: 'low' })
  expect(await stored()).toMatchObject({ accessToken: 'access-for-refresh-2', refreshToken: 'refresh-2' })
})

/* A run reads the account once and refreshes before every turn. After its
   first refresh the snapshot still holds the spent refresh token, which
   OpenAI refuses once its short grace period is over. */
it('takes the stored pair, not the run’s stale snapshot, on the turns after a refresh', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(granted('refresh-2'))
  const snapshot = expired('gpt-5.6-terra', 'high')
  await withFreshToken(snapshot)
  const secondTurn = await withFreshToken(snapshot)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(secondTurn).toMatchObject({ refreshToken: 'refresh-2', model: 'gpt-5.6-terra' })
})

it('signs the connection out when OpenAI refuses the sign-in, and never sends it again', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(refused())
  const refresh = withFreshToken(expired('gpt-5.6-terra', 'high'))
  await expect(refresh).rejects.toBeInstanceOf(ModelConfigurationError)
  await expect(refresh).rejects.toThrow('Reconnect ChatGPT in Settings → Doop Agent')
  /* Settings and the composer's connection list say so, to offer the reconnect */
  expect(statusOf(await stored())).toMatchObject({ signedOut: true })
  await expect(withFreshToken(expired('gpt-5.6-terra', 'high'))).rejects.toBeInstanceOf(ModelConfigurationError)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('keeps a reconnect that lands while the refused refresh was out', async () => {
  let release: (res: Response) => void = () => {}
  const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((resolve) => (release = resolve)))
  const refresh = withFreshToken(expired('gpt-5.6-terra', 'high'))
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
  await db
    .update(modelAccounts)
    .set({ accessToken: 'reconnected', refreshToken: 'refresh-new', expiresAt: Date.now() + 864_000_000 })
  release(refused())
  await expect(refresh).rejects.toBeInstanceOf(ModelConfigurationError)
  expect(await stored()).toMatchObject({ refreshToken: 'refresh-new' })
  expect(statusOf(await stored()).signedOut).toBeUndefined()
})

/* about our client, not the sign-in: fixing the config must bring everyone back */
it('leaves the sign-in alone when OpenAI refuses our client', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(refused('invalid_client'))
  await expect(withFreshToken(expired('gpt-5.6-terra', 'high'))).rejects.not.toBeInstanceOf(ModelAuthError)
  expect(await stored()).toMatchObject({ refreshToken: 'refresh-1' })
})

it('leaves trouble at OpenAI’s end as a plain failure a retry can clear', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(tokenResponse({ error: 'server_error' }, 503))
  const refresh = withFreshToken(expired('gpt-5.6-terra', 'high'))
  await expect(refresh).rejects.toThrow('server_error')
  await expect(refresh).rejects.not.toBeInstanceOf(ModelAuthError)
  expect(await stored()).toMatchObject({ refreshToken: 'refresh-1' })
})
