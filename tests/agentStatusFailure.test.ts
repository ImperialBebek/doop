import { beforeEach, expect, it, vi } from 'vitest'

/* Tasks mirror into Postgres and broadcast; these tests read the log itself. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')

/* A run that stops says why in its status ("Hit a snag — waiting for a
   retry"), then clears its status when it ends. The clear closes whatever
   status row is open as done work, so the reason a run stopped used to show
   in Recent tasks with a check mark. */

let canvasId: string

beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
  canvasId = store.createCanvas('status', 'kevin').id
})

const doop = () => actions.resolveActor({ name: 'Doop', kind: 'agent' })
const rows = async (status: string) => (await actions.tasks(canvasId)).filter((t) => t.status === status)

it('keeps the reason a run stopped a failure after the run clears its status', async () => {
  await actions.setAgentStatus(canvasId, doop(), 'Picking up a card…')
  await actions.setAgentStatus(canvasId, doop(), 'Hit a snag — waiting for a retry', { failed: true })
  await actions.setAgentStatus(canvasId, doop(), '')

  const [picking] = await rows('Picking up a card…')
  expect(picking?.endedAt).toEqual(expect.any(Number))
  expect(picking?.failedAt).toBeUndefined()
  expect(await rows('Hit a snag — waiting for a retry')).toEqual([
    expect.objectContaining({ failedAt: expect.any(Number), failureReason: 'Hit a snag — waiting for a retry' }),
  ])
})

/* the agent may already have said it in its own status */
it('marks an open status a failure when the run stops with the same words', async () => {
  await actions.setAgentStatus(canvasId, doop(), 'Website blocked — needs screenshots')
  await actions.setAgentStatus(canvasId, doop(), 'Website blocked — needs screenshots', { failed: true })
  await actions.setAgentStatus(canvasId, doop(), '')

  expect(await rows('Website blocked — needs screenshots')).toEqual([
    expect.objectContaining({ failedAt: expect.any(Number), endedAt: expect.any(Number) }),
  ])
})

it('does not leave a failure open as work in progress', async () => {
  await actions.setAgentStatus(canvasId, doop(), 'Hit its limit — waiting for a retry', { failed: true })
  const working = (await actions.tasks(canvasId)).filter((t) => t.agentName && !t.endedAt && !t.failedAt)
  expect(working).toEqual([])
})
