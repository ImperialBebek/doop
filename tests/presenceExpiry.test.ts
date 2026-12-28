import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Actor } from '../shared/types.ts'

/* An agent that has not been heard from for a while leaves the room, and what it was working on ends. */
const reportError = vi.hoisted(() => vi.fn())
vi.mock('../server/ops/errorReports.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/ops/errorReports.ts')>()),
  reportError,
}))
vi.mock('../server/db/persist.ts', async () => {
  const t = await import('../server/db/schema.ts')
  return (await import('./support/persistStandIn.ts')).persistStandIn({
    saveTask: (rows, canvasId, { id, agentName, color, status, startedAt }) =>
      rows.put(t.tasks, { id, canvasId, agentName, color, status, startedAt }),
  })
})

const actions = await import('../server/canvas/actions.ts')
const { tasksNow } = await import('../server/canvas/actions/taskLog.ts')
const { waitForWrites } = await import('../server/db/writes/lifecycle.ts')
const { RowBatch } = await import('../server/db/writes/rowBatch.ts')
const { agentTouch, expireAgentPresence } = await import('../server/realtime/presence.ts')
const { store } = await import('../server/canvas/store.ts')

const vega: Actor = { name: 'Vega', kind: 'agent', color: '#111111' }
let canvasId: string
let storeRows: ReturnType<typeof vi.fn>

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  storeRows = vi.spyOn(RowBatch.prototype, 'store').mockResolvedValue()
  reportError.mockClear()
  actions.wire(() => {}, agentTouch)
  canvasId = store.createCanvas('Shop').id
  await actions.setAgentStatus(canvasId, vega, 'Drawing the header')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const leave = () => expireAgentPresence(Date.now() + 5 * 60_000)

it('ends its task once Postgres takes it, after an outage of minutes', async () => {
  for (let tries = 0; tries < 8; tries++) storeRows.mockRejectedValueOnce(new Error('the database is shutting down'))
  leave()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(tasksNow(canvasId)[0]!.endedAt).toBeUndefined()
  await vi.advanceTimersByTimeAsync(4 * 60_000)
  expect(tasksNow(canvasId)[0]).toMatchObject({ endedAt: expect.any(Number) })
})

it('reports a task that cannot be ended, and goes on', async () => {
  const refused = Object.assign(new Error('out of range'), { code: '22003' })
  storeRows.mockRejectedValueOnce(refused)
  leave()
  await waitForWrites()
  expect(reportError).toHaveBeenCalledWith(expect.objectContaining({ name: 'WriteRefusedError' }), {
    where: 'presence.end',
  })
})
