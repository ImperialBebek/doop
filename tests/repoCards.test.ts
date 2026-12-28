import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoScreenRef } from '../shared/types.ts'

/* Same stubs as residentQueue.test.ts: the queue mirrors into Postgres and
   broadcasts; a unit test only cares about the cards themselves. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const AGENT = roleName(DEFAULT_ROLE_ID)

/**
 * The GitHub import queues one structured card per screen (plus the
 * design-system extraction) instead of landing outline frames. These tests
 * pin what the import route relies on: ordering, de-duplication against cards
 * already on the board, and that the cards claim like any other board card
 * while carrying what the runner needs.
 */

const button: RepoScreenRef = {
  kind: 'component',
  route: 'src/ui/Button.tsx',
  sourcePath: 'src/ui/Button.tsx',
  title: 'Button',
  source: 'placeholder',
}
const pricing: RepoScreenRef = {
  kind: 'page',
  route: '/pricing',
  sourcePath: 'app/pricing/page.tsx',
  title: 'Pricing',
  source: 'placeholder',
}

let canvasId: string

beforeEach(() => {
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map(),
    decisions: new Map(),
    proposals: new Map(),
  })
  canvasId = store.createCanvas('repo cards', 'kevin').id
})

describe('addRepoCards', () => {
  it('queues the design system first, then one sketch card per screen, all for Doop', async () => {
    const cards = await actions.addRepoCards(
      canvasId,
      { connectionId: 'conn-1', repo: 'acme/app', screens: [button, pricing], designSystem: true },
      'kevin',
      'user-1',
    )
    expect(cards.map((c) => c.kind)).toEqual(['design-system', 'sketch', 'sketch'])
    expect(cards.map((c) => c.status)).toEqual(['Design system of acme/app', 'Button', 'Pricing'])
    expect(cards.every((c) => c.queuedBy === 'kevin' && c.queuedByUserId === 'user-1' && !c.agentName)).toBe(true)
    expect(cards[1]!.payload).toEqual({
      connectionId: 'conn-1',
      repo: 'acme/app',
      importId: cards[0]!.payload!.importId,
      screen: button,
    })
    /* oldest first is how the sweep works a queue */
    expect(cards[0]!.startedAt).toBeLessThan(cards[2]!.startedAt)
    expect(await actions.pendingWorkAgents(canvasId)).toEqual([AGENT])
  })

  it('does not queue a screen that is already waiting or in flight from the same connection', async () => {
    await actions.addRepoCards(
      canvasId,
      { connectionId: 'conn-1', repo: 'acme/app', screens: [button], designSystem: true },
      'kevin',
      'user-1',
    )
    const again = await actions.addRepoCards(
      canvasId,
      { connectionId: 'conn-1', repo: 'acme/app', screens: [button, pricing], designSystem: true },
      'kevin',
      'user-1',
    )
    expect(again.map((c) => c.status)).toEqual(['Pricing'])
    /* a finished card is history — the same screen can be imported again */
    for (const c of await actions.tasks(canvasId)) await actions.completeCard(canvasId, c.id)
    const fresh = await actions.addRepoCards(
      canvasId,
      { connectionId: 'conn-1', repo: 'acme/app', screens: [button], designSystem: false },
      'kevin',
      'user-1',
    )
    expect(fresh.map((c) => c.kind)).toEqual(['sketch'])
  })

  it('claims like any board card and keeps its payload through the claim', async () => {
    await actions.addRepoCards(
      canvasId,
      { connectionId: 'conn-1', repo: 'acme/app', screens: [button], designSystem: false },
      'kevin',
      'user-1',
    )
    expect(await actions.nextWorkPayer(canvasId, AGENT)).toBe('user-1')
    const claimed = await actions.takeQueuedCardsFor(canvasId, AGENT, 'user-1')
    expect(claimed).toHaveLength(1)
    expect(claimed[0]!.agentName).toBe(AGENT)
    expect(claimed[0]!.kind).toBe('sketch')
    expect(claimed[0]!.payload?.screen?.sourcePath).toBe('src/ui/Button.tsx')
    expect(await actions.takeQueuedCardsFor(canvasId, AGENT, 'user-1')).toHaveLength(0)
  })
})

describe('trimTaskLog', () => {
  it('drops the oldest finished tasks first and never an open card', () => {
    const now = Date.now()
    const list = Array.from({ length: 130 }, (_, i) => ({
      id: `t${i}`,
      agentName: i % 3 === 0 ? '' : AGENT,
      color: '#000',
      status: `task ${i}`,
      startedAt: now - i,
      /* every third task is an open queued card; the rest are finished */
      ...(i % 3 === 0 ? { queuedBy: 'kevin', stage: 0 } : { endedAt: now }),
    }))
    const trimmed = actions.trimTaskLog(list)
    expect(trimmed).toHaveLength(100)
    expect(trimmed.filter((t) => t.queuedBy && !t.endedAt)).toHaveLength(44)
    /* newest first is preserved; the finished tasks that survive are the newest ones */
    expect(trimmed[0]!.id).toBe('t0')
    expect(trimmed.some((t) => t.id === 't128')).toBe(false)
    expect(trimmed.some((t) => t.id === 't1')).toBe(true)
  })
})

describe('planRepoCards', () => {
  it('reports nothing to queue when every screen is already on the board, without touching it', async () => {
    const input = { connectionId: 'conn-1', repo: 'acme/app', screens: [button], designSystem: true }
    await actions.addRepoCards(canvasId, input, 'kevin', 'user-1')
    const before = (await actions.tasks(canvasId)).length
    expect(await actions.planRepoCards(canvasId, input)).toEqual([])
    expect(await actions.tasks(canvasId)).toHaveLength(before)
    expect(
      (await actions.planRepoCards(canvasId, { ...input, screens: [button, pricing] })).map((w) => w.title),
    ).toEqual(['Pricing'])
  })
})

describe('cards for the requester’s own MCP agent', () => {
  const claude = { name: 'Claude', kind: 'agent' as const, color: '#000', agentKey: 'key-claude' }
  const codex = { name: 'Codex', kind: 'agent' as const, color: '#000', agentKey: 'key-codex' }
  const queueOutside = async () =>
    await actions.addRepoCards(
      canvasId,
      { connectionId: 'conn-1', repo: 'acme/app', screens: [button, pricing], designSystem: true, outside: true },
      'kevin',
      'user-1',
    )

  it('are never the Doop Agent’s work', async () => {
    const cards = await queueOutside()
    expect(cards.every((c) => c.payload?.outside === true)).toBe(true)
    expect(await actions.pendingWorkAgents(canvasId)).toEqual([])
    expect(await actions.nextWorkPayer(canvasId, AGENT)).toBeUndefined()
    expect(await actions.takeQueuedCardsFor(canvasId, AGENT, 'user-1')).toEqual([])
    expect(await actions.waitingOutsideCards(canvasId, 'user-1')).toHaveLength(3)
  })

  it('are taken design system first, up to the limit, and held by the agent that took them', async () => {
    await queueOutside()
    const first = await actions.takeOutsideRepoCards(canvasId, claude, 'user-1', 2)
    expect(first.map((c) => c.kind)).toEqual(['design-system', 'sketch'])
    expect(first.every((c) => c.agentName === 'Claude' && c.agentKey === 'key-claude')).toBe(true)
    /* asking again returns what it holds, plus the rest up to the limit */
    expect((await actions.takeOutsideRepoCards(canvasId, claude, 'user-1', 3)).map((c) => c.status)).toEqual([
      'Design system of acme/app',
      'Button',
      'Pricing',
    ])
    expect((await actions.outsideCardOf(canvasId, first[0]!.id, claude, 'user-1'))?.id).toBe(first[0]!.id)
    /* another agent of the same person neither holds nor takes them */
    expect(await actions.outsideCardOf(canvasId, first[0]!.id, codex, 'user-1')).toBeUndefined()
    expect(await actions.takeOutsideRepoCards(canvasId, codex, 'user-1', 4)).toEqual([])
  })

  it('go to the Doop Agent once a plan is connected, except the ones an agent holds', async () => {
    await queueOutside()
    const [held] = await actions.takeOutsideRepoCards(canvasId, claude, 'user-1', 1)
    expect(await actions.handRepoCardsToDoop(canvasId, 'conn-1', 'user-1')).toBe(2)
    expect(await actions.waitingOutsideCards(canvasId, 'user-1')).toEqual([])
    expect(await actions.pendingWorkAgents(canvasId)).toEqual([AGENT])
    expect((await actions.takeQueuedCardsFor(canvasId, AGENT, 'user-1')).map((c) => c.status).sort()).toEqual([
      'Button',
      'Pricing',
    ])
    expect((await actions.outsideCardOf(canvasId, held!.id, claude, 'user-1'))?.id).toBe(held!.id)
  })

  it('belong to the person who queued them: another person’s agent or import never takes them', async () => {
    const [card] = await queueOutside()
    expect(await actions.waitingOutsideCards(canvasId, 'user-2')).toEqual([])
    expect(await actions.takeOutsideRepoCards(canvasId, claude, 'user-2', 4)).toEqual([])
    expect(await actions.handRepoCardsToDoop(canvasId, 'conn-1', 'user-2')).toBe(0)
    expect(await actions.waitingOutsideCards(canvasId, 'user-1')).toHaveLength(3)
    /* held by user-1's agent, still not user-2's to read or deliver */
    await actions.takeOutsideRepoCards(canvasId, claude, 'user-1', 4)
    expect(await actions.outsideCardOf(canvasId, card!.id, claude, 'user-2')).toBeUndefined()
  })

  it('count as on the board, so importing the same screens again queues nothing', async () => {
    await queueOutside()
    expect(
      await actions.planRepoCards(canvasId, {
        connectionId: 'conn-1',
        repo: 'acme/app',
        screens: [button, pricing],
        designSystem: true,
      }),
    ).toEqual([])
  })
})
