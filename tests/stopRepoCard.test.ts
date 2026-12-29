import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { finishCard } from './support/cards.ts'
import type { AgentModel } from '../server/models/agentModel.ts'

/* Repo cards that a person stops while an import works through them: nothing is drawn for those. */
const mocks = vi.hoisted(() => ({ pickModel: vi.fn(), fetchRepoFile: vi.fn() }))

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/models/agentModel.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/models/agentModel.ts')>()),
  pickModel: mocks.pickModel,
}))
vi.mock('../server/integrations/github.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/integrations/github.ts')>()),
  getConnection: async () => ({ id: 'conn', repo: 'acme/app', branch: 'main' }),
  fetchTreePaths: async () => ['a.html', 'b.html', 'c.html'],
  fetchRepoFile: mocks.fetchRepoFile,
  markSynced: () => {},
}))

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
/* loaded with the first card otherwise, which takes longer than a test waits */
await import('../server/agents/resident.ts')

const screen = (name: string) => ({
  title: name,
  route: `/${name}`,
  kind: 'page' as const,
  source: 'static' as const,
  sourcePath: `${name}.html`,
})

let canvasId: string
beforeEach(() => {
  mocks.fetchRepoFile.mockReset()
  mocks.pickModel.mockReset()
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('Import', 'ann').id
})
afterEach(() => vi.restoreAllMocks())

const queue = (...names: string[]) =>
  actions.addRepoCards(
    canvasId,
    { connectionId: 'conn', repo: 'acme/app', screens: names.map(screen), designSystem: false },
    'Ann',
    'ann',
  )
const drawn = () => store.getCanvas(canvasId)!.frames.map(({ name }) => name)
const cardNow = async (id: string) => (await persist.readTask(canvasId, id))!

it('draws no screen of a card stopped while it waited its turn', async () => {
  let open = () => {}
  const reading = new Promise<void>((resolve) => (open = resolve))
  mocks.fetchRepoFile.mockImplementation(async () => {
    await reading
    return '<main>Hi</main>'
  })
  mocks.pickModel.mockResolvedValue({ provider: 'anthropic', label: 'Test', userId: 'ann', run: vi.fn() })
  const cards = await queue('a', 'b', 'c')
  await vi.waitUntil(() => mocks.fetchRepoFile.mock.calls.length === 2)
  const waiting = cards.find(
    ({ status }) => !mocks.fetchRepoFile.mock.calls.some(([, path]) => path === `${status}.html`),
  )!
  await actions.stopCard(canvasId, waiting.id, 'Bob')
  open()
  const others = cards.filter(({ id }) => id !== waiting.id)
  for (const { id } of others) await vi.waitFor(async () => expect((await cardNow(id)).endedAt).toBeDefined())
  expect(mocks.fetchRepoFile).toHaveBeenCalledTimes(2)
  expect(drawn()).toHaveLength(2)
  expect(await cardNow(waiting.id)).toMatchObject({ failureReason: 'Stopped by Bob.' })
})

it('lets a desktop session go once every card is stopped or done, and keeps what ended them', async () => {
  type Harness = Parameters<NonNullable<AgentModel['runHarness']>>[0]
  let session: Harness | undefined
  let end = () => {}
  const ended = new Promise<void>((resolve) => (end = resolve))
  const runHarness = vi.fn(async (request: Harness) => {
    session = request
    await ended
    return { success: false, text: 'Task stopped.' }
  })
  mocks.pickModel.mockResolvedValue({
    provider: 'claude-local',
    label: 'Test',
    userId: 'ann',
    run: vi.fn(),
    runHarness,
  })
  const [first, second] = await queue('a', 'b')
  await vi.waitUntil(() => !!session)
  await actions.stopCard(canvasId, first!.id, 'Bob')
  expect(session!.isCanceled?.()).toBe(false)
  const read = {
    type: 'tool_use' as const,
    id: 'call',
    name: 'read_repo_files',
    input: { card_id: first!.id, paths: [] },
  }
  expect(await session!.execute(read)).toMatchObject({
    is_error: true,
    content: expect.stringContaining('No open card'),
  })
  await finishCard(canvasId, second!.id)
  expect(session!.isCanceled?.()).toBe(true)
  end()
  await vi.waitFor(async () => expect((await actions.pendingWorkAgents(canvasId)).length).toBe(0))
  expect(await cardNow(first!.id)).toMatchObject({ failureReason: 'Stopped by Bob.' })
  expect(await cardNow(second!.id)).not.toHaveProperty('failedAt')
})
