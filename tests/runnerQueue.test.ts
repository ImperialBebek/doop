import { beforeEach, describe, expect, it, vi } from 'vitest'
import { storeTasks, storedComments } from './support/persistStandIn.ts'
import { addQueuedCard, finishCard } from './support/cards.ts'

/* The queue mirrors into Postgres and broadcasts; this test only cares about
   which work a run claims. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const { roleName, DEFAULT_ROLE_ID } = await import('../shared/agents.ts')
const { canvasPages } = await import('../shared/pages.ts')

const DOOP = roleName(DEFAULT_ROLE_ID)
const plan = { provider: 'claude-local' as const, model: 'opus' }
const chatgpt = { provider: 'chatgpt' as const, model: 'gpt-5.6-sol', effort: 'high' }

let canvasId: string

beforeEach(async () => {
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('runner queue', 'alice').id
  storedComments.length = 0
})

describe('a card with a runner pick', () => {
  it('carries the pick the composer sent and drops a malformed one', async () => {
    const picked = await addQueuedCard(canvasId, 'make it red', 'alice', ['doop'], [], 'alice', undefined, chatgpt)
    expect(picked?.runner).toEqual(chatgpt)
    const junk = await addQueuedCard(canvasId, 'make it blue', 'alice', ['doop'], [], 'alice', undefined, {
      provider: 'server',
    })
    expect(junk?.runner).toBeUndefined()
  })
  it('is not the same card as the same prompt sent to another connection', async () => {
    const a = await addQueuedCard(canvasId, 'make it red', 'alice', ['doop'], [], 'alice', undefined, plan)
    const b = await addQueuedCard(canvasId, 'make it red', 'alice', ['doop'], [], 'alice', undefined, chatgpt)
    expect(b?.id).not.toBe(a?.id)
  })
})

describe('claiming work per connection', () => {
  it('works the oldest card first and claims only the cards that share its pick', async () => {
    const first = (await addQueuedCard(canvasId, 'one', 'alice', ['doop'], [], 'alice', undefined, plan))!
    const second = (await addQueuedCard(canvasId, 'two', 'alice', ['doop'], [], 'alice', undefined, chatgpt))!
    const third = (await addQueuedCard(canvasId, 'three', 'alice', ['doop'], [], 'alice', undefined, plan))!
    /* cards queued in one millisecond tie on age, and a tie goes to the
       newest scanned: a step apart each, so the oldest is unambiguous */
    storeTasks(canvasId, [
      third,
      { ...second, startedAt: third.startedAt - 1 },
      { ...first, startedAt: third.startedAt - 2 },
    ])
    const work = await actions.nextWork(canvasId, DOOP)
    expect(work).toMatchObject({ payer: 'alice', runner: plan })
    const key = actions.workKey('alice', plan)
    expect(work?.key).toBe(key)
    const taken = await actions.takeQueuedCardsFor(canvasId, DOOP, 'alice', 'claude-local|opus|')
    expect(taken.map((c) => c.id)).toEqual([third.id, first.id])
    /* the ChatGPT card waits for its own run */
    expect(await actions.nextWork(canvasId, DOOP)).toMatchObject({ payer: 'alice', runner: chatgpt })
    expect(
      (await actions.takeQueuedCardsFor(canvasId, DOOP, 'alice', 'chatgpt|gpt-5.6-sol|high')).map((c) => c.id),
    ).toEqual([second.id])
  })
  it('keeps a card without a pick on the Settings default, apart from picked ones', async () => {
    const plain = (await addQueuedCard(canvasId, 'plain', 'alice', ['doop'], [], 'alice'))!
    /* queued a beat earlier: two cards in one millisecond tie on age */
    storeTasks(canvasId, [{ ...plain, startedAt: plain.startedAt - 1 }])
    await addQueuedCard(canvasId, 'picked', 'alice', ['doop'], [], 'alice', undefined, plan)
    expect(await actions.nextWork(canvasId, DOOP)).toEqual({ payer: 'alice', key: actions.workKey('alice', undefined) })
    expect((await actions.takeQueuedCardsFor(canvasId, DOOP, 'alice', '')).map((c) => c.id)).toEqual([plain.id])
  })
  it('skips a stalled pick and goes on to the next connection', async () => {
    await addQueuedCard(canvasId, 'one', 'alice', ['doop'], [], 'alice', undefined, plan)
    await addQueuedCard(canvasId, 'two', 'alice', ['doop'], [], 'alice', undefined, chatgpt)
    const skip = new Set([actions.workKey('alice', plan)])
    expect(await actions.nextWork(canvasId, DOOP, skip)).toMatchObject({ payer: 'alice', runner: chatgpt })
  })
  it('takes every card when no connection filter is given, as callers that bill but do not run do', async () => {
    await addQueuedCard(canvasId, 'one', 'alice', ['doop'], [], 'alice', undefined, plan)
    await addQueuedCard(canvasId, 'two', 'alice', ['doop'], [], 'alice')
    expect(await actions.takeQueuedCardsFor(canvasId, DOOP, 'alice')).toHaveLength(2)
  })
})

describe('feedback and comments', () => {
  it('runs feedback on what the task it answers ran on', async () => {
    const card = (await addQueuedCard(canvasId, 'one', 'alice', ['doop'], [], 'alice', undefined, chatgpt))!
    await actions.takeQueuedCardsFor(canvasId, DOOP, 'alice')
    const fb = (await actions.addTaskFeedback(canvasId, card.id, 'alice', 'more blue', 'alice'))!
    expect(await actions.nextWork(canvasId, DOOP)).toMatchObject({ payer: 'alice', runner: chatgpt })
    expect((await actions.takeResidentFeedbackFor(canvasId, DOOP, 'alice', '')).map((f) => f.id)).toEqual([])
    expect(
      (await actions.takeResidentFeedbackFor(canvasId, DOOP, 'alice', 'chatgpt|gpt-5.6-sol|high')).map((f) => f.id),
    ).toEqual([fb.id])
  })
  it('keeps feedback on its connection after the task leaves the history', async () => {
    const card = (await addQueuedCard(canvasId, 'one', 'alice', ['doop'], [], 'alice', undefined, chatgpt))!
    await actions.takeQueuedCardsFor(canvasId, DOOP, 'alice')
    const fb = (await actions.addTaskFeedback(canvasId, card.id, 'alice', 'more blue', 'alice'))!
    expect(fb.runner).toEqual(chatgpt)
    /* newer tasks push the answered one, once it is done, out of the history */
    await finishCard(canvasId, card.id)
    const claude = actions.resolveActor({ name: 'Claude', kind: 'agent' })
    for (let step = 1; step <= 100; step++) await actions.setAgentStatus(canvasId, claude, `Step ${step}`)
    expect((await persist.readTasks(canvasId)).map((task) => task.id)).not.toContain(card.id)
    expect(await actions.nextWork(canvasId, DOOP)).toMatchObject({ payer: 'alice', runner: chatgpt })
  })
  it('never hands an agent comment to a run on a picked connection', async () => {
    const pageId = canvasPages(store.getCanvas(canvasId)!)[0]!.id
    await actions.addCanvasComment(canvasId, { pageId, x: 10, y: 10, text: `@${DOOP} fix it` }, 'alice', 'alice')
    expect(await actions.nextWork(canvasId, DOOP)).toMatchObject({
      payer: 'alice',
      key: actions.workKey('alice', undefined),
    })
    expect(await actions.takeAgentCommentsFor(canvasId, DOOP, 'alice', 'claude-local|opus|')).toEqual([])
    expect(await actions.takeAgentCommentsFor(canvasId, DOOP, 'alice', '')).toHaveLength(1)
  })
})
