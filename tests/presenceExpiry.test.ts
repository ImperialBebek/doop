import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Actor } from '../shared/types.ts'

/* An agent that has not been heard from for a while leaves the room, and what it was working on ends. */
const reportError = vi.hoisted(() => vi.fn())
vi.mock('../server/ops/errorReports.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/ops/errorReports.ts')>()),
  reportError,
}))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { waitForWrites } = await import('../server/db/writes/lifecycle.ts')
const { agentTouch, expireAgentPresence } = await import('../server/realtime/presence.ts')
const { store } = await import('../server/canvas/store.ts')

const vega: Actor = { name: 'Vega', kind: 'agent', color: '#111111' }
let canvasId: string

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  reportError.mockClear()
  actions.wire(() => {}, agentTouch)
  canvasId = store.createCanvas('Shop').id
  await actions.setAgentStatus(canvasId, vega, 'Drawing the header')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const task = async () => (await persist.readTasks(canvasId))[0]!

const leave = () => expireAgentPresence(Date.now() + 5 * 60_000)

it('ends its task once Postgres takes it, after an outage of minutes', async () => {
  const change = vi.spyOn(persist, 'changeWork')
  for (let tries = 0; tries < 8; tries++) change.mockRejectedValueOnce(new Error('the database is shutting down'))
  leave()
  await vi.advanceTimersByTimeAsync(60_000)
  expect((await task()).endedAt).toBeUndefined()
  await vi.advanceTimersByTimeAsync(4 * 60_000)
  expect(await task()).toMatchObject({ endedAt: expect.any(Number) })
})

it('gives up on a task that cannot be ended within the hour, and says so', async () => {
  vi.spyOn(persist, 'changeWork').mockRejectedValue(new Error('the database is shutting down'))
  leave()
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
  await waitForWrites()
  expect(reportError).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'NotSaved' }), { where: 'presence.end' })
})
