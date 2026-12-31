import { MAX_CARD_TARGETS } from '../shared/cardScope.ts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type express from 'express'
import { addQueuedCard, finishCard, retryCard } from './support/cards.ts'
import { storeTasks } from './support/persistStandIn.ts'

const spend = vi.hoisted(() => vi.fn())
vi.mock('../server/workspaces/allowance.ts', () => ({ consumeResidentTask: spend }))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/http/middleware/canvasAccess.ts', () => ({
  requireCanvas: async (_req: unknown, _res: unknown, id: string) => ({ id }),
  userActor: () => ({ name: 'Alex', kind: 'user' }),
}))

/* The queue mirrors into Postgres and broadcasts; this test only cares about
   the text a card carries. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const { mountCardRoutes } = await import('../server/canvas/routes/cards.ts')

/**
 * A card's text IS the prompt the resident agent runs on. It used to be cut
 * to 200 characters on the way in, so any instruction past that point never
 * reached the agent. These tests pin that the whole prompt is kept.
 */

const filler = 'this opening is deliberately filler and carries no instruction at all, please ignore it. '
const longPrompt = `${filler.repeat(3)}the real task: create one 600x400 frame named BRIEF OK with a centered black circle.`

let canvasId: string

beforeEach(() => {
  spend.mockReset()
  actions.wire(
    () => {},
    () => {},
  )
  canvasId = store.createCanvas('card prompt', 'kevin').id
})

/* Exercise the mounted handler directly so the test can control when the allowance resolves. */
function sendThroughRoute() {
  type Submit = (req: object, res: object) => Promise<{ id: string }>
  const post = vi.fn<(path: string, ...handlers: Submit[]) => void>()
  mountCardRoutes({ post } as unknown as express.Express)
  const [, ...handlers] = post.mock.calls.find(([path]) => path === '/api/canvases/:id/cards')!
  const submit = handlers.at(-1)!
  return () =>
    submit(
      {
        url: `/api/canvases/${canvasId}/cards`,
        params: { id: canvasId },
        user: { id: 'one', name: 'Alex' },
        body: { title: 'Welcome', requestId: 'same' },
      },
      { locals: {}, json: (body: { id: string }) => body },
    )
}

describe('overlapping prompt requests', () => {
  it('shares an overlapping HTTP replay even if the first card completes during the allowance check', async () => {
    const send = sendThroughRoute()
    /* Hold any second spend until the first card has left the active queue.
       An ordinary active-card duplicate check can no longer protect us then. */
    let release!: () => void
    const delayed = new Promise<void>((resolve) => {
      release = resolve
    })
    spend.mockResolvedValueOnce({ ok: true }).mockImplementationOnce(async () => {
      await delayed
      return { ok: true }
    })
    const first = send()
    const replay = send()
    const { id } = await first
    await finishCard(canvasId, id)
    release()
    expect((await replay).id).toBe(id)
    expect(spend).toHaveBeenCalledTimes(1)
    expect(await persist.readTasks(canvasId)).toHaveLength(1)
  })

  it('releases the request id when the shared allowance check throws', async () => {
    const send = sendThroughRoute()
    spend.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ ok: true })
    const results = await Promise.allSettled([send(), send()])
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(spend).toHaveBeenCalledTimes(1)
    expect(await send()).toMatchObject({ submission: 'queue' })
    expect(spend).toHaveBeenCalledTimes(2)
  })
})

describe('addQueuedCard', () => {
  it('keeps a prompt longer than 200 characters intact', async () => {
    expect(longPrompt.length).toBeGreaterThan(200)
    const card = await addQueuedCard(canvasId, longPrompt, 'kevin')
    expect(card?.status).toBe(longPrompt)
    expect((await persist.readTasks(canvasId))[0]?.status).toBe(longPrompt)
  })

  it('caps a pasted document at MAX_CARD_CHARS', async () => {
    const card = await addQueuedCard(canvasId, 'x'.repeat(actions.MAX_CARD_CHARS + 1), 'kevin')
    expect(card?.status.length).toBe(actions.MAX_CARD_CHARS)
  })

  it('treats the same long prompt queued twice as one card', async () => {
    const first = await addQueuedCard(canvasId, longPrompt, 'kevin')
    const again = await addQueuedCard(canvasId, ` ${longPrompt} `, 'kevin')
    expect(again?.id).toBe(first?.id)
    expect(await persist.readTasks(canvasId)).toHaveLength(1)
  })

  it('lets the same sender restart a failed prompt once, then start fresh after completion', async () => {
    const send = () => addQueuedCard(canvasId, 'Welcome', 'Kevin', ['doop'], [], 'owner')
    const card = (await send())!
    const claim = () => actions.takeQueuedCardsFor(canvasId, 'Doop', 'owner')
    expect(await claim()).toMatchObject([{ id: card.id }])
    await actions.failCard(canvasId, card.id, 'No changes')
    expect(await claim()).toEqual([])
    const resent = await send()
    expect(resent?.id).toBe(card.id)
    expect(resent?.failedAt).toBeUndefined()
    expect(resent?.failureReason).toBeUndefined()
    expect(resent?.claimedAt).toBeUndefined()
    expect(await claim()).toMatchObject([{ id: card.id }])
    await send()
    expect(await claim()).toEqual([])
    await finishCard(canvasId, card.id)
    expect((await send())?.id).not.toBe(card.id)
  })

  it('never retries another account’s failed prompt under the same display name', async () => {
    const send = (user: string) => addQueuedCard(canvasId, 'Welcome', 'Alex', [], [], user)
    const first = (await send('one'))!
    await actions.failCard(canvasId, first.id, 'No changes')
    expect((await send('two'))?.id).not.toBe(first.id)
    expect((await persist.readTask(canvasId, first.id))?.failureReason).toBe('No changes')
  })

  it('does not retry a subsequent failure on a delayed approval', async () => {
    const input = { title: 'Welcome', userId: 'owner' }
    const card = (await addQueuedCard(canvasId, input.title, 'Alex', [], [], input.userId))!
    await actions.failCard(canvasId, card.id, 'First failure')
    const plan = await actions.planSubmission(canvasId, 'Alex', input)
    if (plan?.action !== 'retry') throw new Error('expected a retry')
    await retryCard(canvasId, card.id, 'Alex')
    await actions.failCard(canvasId, card.id, 'Second failure')
    // Both attempts can finish in one tick in the test. Give the second failure its own timestamp.
    const failedAgain = (await persist.readTask(canvasId, card.id))!
    storeTasks(canvasId, [{ ...failedAgain, failedAt: plan.card.failedAt! + 1 }])
    expect(await actions.startSubmission(canvasId, 'Alex', plan)).toMatchObject({
      action: 'existing',
      card: { failureReason: 'Second failure' },
    })
  })

  it('does not merge two prompts that only share their first 200 characters', async () => {
    const a = await addQueuedCard(canvasId, `${filler.repeat(3)}make it red`, 'kevin')
    const b = await addQueuedCard(canvasId, `${filler.repeat(3)}make it blue`, 'kevin')
    expect(b?.id).not.toBe(a?.id)
    expect(await persist.readTasks(canvasId)).toHaveLength(2)
  })

  it('keeps a section scoped to its page and refuses to queue an unscoped edit if it disappeared', async () => {
    const page = store.getCanvas(canvasId)!.pages![0]!
    const scope = { pageId: page.id, sectionId: 'flow' }
    const queue = () => addQueuedCard(canvasId, 'Wrap this', 'kevin', undefined, undefined, undefined, scope)
    page.sections = [{ id: 'flow', name: 'Checkout', x: 0, y: 0, width: 600, height: 900 }]
    expect((await queue())?.scope).toEqual(scope)
    page.sections = []
    expect(await queue()).toBeUndefined()
    expect(await persist.readTasks(canvasId)).toHaveLength(1)
  })

  it('carries the selected frame and element as the card scope', async () => {
    const frame = store.createFrame(canvasId, { name: 'Home' }, 'kevin')!
    const card = await addQueuedCard(canvasId, 'make it bolder', 'kevin', undefined, undefined, undefined, {
      frameId: frame.id,
      selector: 'aside:nth-of-type(1)',
    })
    expect(card?.scope).toEqual({ frameId: frame.id, selector: 'aside:nth-of-type(1)' })
    const whole = await addQueuedCard(canvasId, 'make it bolder', 'kevin', undefined, undefined, undefined, {
      frameId: frame.id,
      selector: '   ',
    })
    expect(whole?.scope).toEqual({ frameId: frame.id })
    expect(whole?.id).not.toBe(card?.id)
  })

  it('accepts the full target limit and rejects a larger selection without queuing a partial card', async () => {
    const { id: frameId } = store.createFrame(canvasId, { name: 'Layers' }, 'kevin')!
    const others = Array.from({ length: MAX_CARD_TARGETS - 1 }, (_, i) => ({ frameId, selector: `#layer-${i}` }))
    const queue = async (additionalTargets: typeof others) =>
      await addQueuedCard(canvasId, 'Align the layers', 'kevin', undefined, undefined, undefined, {
        frameId,
        selector: '#last',
        additionalTargets,
      })
    expect((await queue(others))?.scope).toMatchObject({ additionalTargets: others })
    expect(await queue([...others, { frameId, selector: '#extra' }])).toBeUndefined()
    expect(await persist.readTasks(canvasId)).toHaveLength(1)
  })

  it('drops a scope whose frame is not on this canvas', async () => {
    const other = store.createCanvas('elsewhere', 'kevin').id
    const foreign = store.createFrame(other, { name: 'Away' }, 'kevin')!
    const card = await addQueuedCard(canvasId, 'tidy up', 'kevin', undefined, undefined, undefined, {
      frameId: foreign.id,
      selector: 'div',
    })
    expect(card?.scope).toBeUndefined()
    const junk = await addQueuedCard(canvasId, 'tidy up again', 'kevin', undefined, undefined, undefined, 'nope')
    expect(junk?.scope).toBeUndefined()
  })
})
