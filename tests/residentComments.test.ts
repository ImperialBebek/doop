import { beforeEach, describe, expect, it, vi } from 'vitest'
import { storedComments } from './support/persistStandIn.ts'
import type { Frame } from '../shared/types.ts'

/* Replies are persisted and broadcast like any comment; these tests only
   care about what lands in the thread, so both sides are stubbed. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const { replyInThread, settleComments } = await import('../server/agents/resident.ts')
const { DEFAULT_ROLE_ID, roleName } = await import('../shared/agents.ts')

const AGENT = roleName(DEFAULT_ROLE_ID)
const CANVAS = 'canvas-1'
const FRAME: Frame = {
  id: 'f1',
  canvasId: CANVAS,
  name: 'Hero',
  html: '<h1>Hi</h1><p/>',
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  createdAt: 0,
  updatedAt: 0,
  updatedBy: 'alice',
}

beforeEach(async () => {
  actions.wire(
    () => {},
    () => {},
  )
  actions.hydrateLogs({
    tasks: new Map(),
    feedback: new Map(),
  })
  storedComments.length = 0
  /* the canvas in memory, as the entry point that reached it opened it */
  store.init([{ id: CANVAS, name: 'Canvas', createdAt: 0, updatedAt: 0, frames: [] }])
  vi.spyOn(store, 'getFrame').mockImplementation((id) => (id === FRAME.id ? FRAME : undefined))
  vi.spyOn(store, 'keepFrame').mockImplementation((frame, fields, { html = frame.html } = {}) =>
    Object.assign(frame, fields, { html }),
  )
})

const actor = () => actions.resolveActor({ name: AGENT, kind: 'agent' })
const run = () => ({ repliedThreads: new Set<string>(), awaitingThreads: new Set<string>() })

/** A human asks the resident agent for a change, and the run claims it. */
async function ask(text = `@${DEFAULT_ROLE_ID} make it bigger`) {
  const root = (await actions.addElementComment(FRAME.id, { selector: 'h1', snippet: '<h1>Hi</h1>', text }, 'alice'))!
  return (await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice'))[0] ?? root
}

const texts = async (id: string) =>
  (await persist.readThread((await persist.readComment(id))!)).map((c) => `${c.from}: ${c.text}`)

describe('the resident agent replying in a thread', () => {
  it('posts the reply under the root as the agent and remembers the thread', async () => {
    const c = await ask()
    const state = run()
    const posted = await replyInThread(CANVAS, c.id, 'Which size did you have in mind?', actor(), state)
    expect(posted.ok).toBe(true)
    expect(await texts(c.id)).toEqual([
      `alice: @${DEFAULT_ROLE_ID} make it bigger`,
      `${AGENT}: Which size did you have in mind?`,
    ])
    expect(state.repliedThreads.has(c.id)).toBe(true)
    expect((await persist.readComment(c.id))?.resolvedAt).toBeUndefined()
  })

  it('never queues work from its own words: a quoted @mention becomes a plain name', async () => {
    const c = await ask()
    const posted = await replyInThread(
      CANVAS,
      c.id,
      `You asked "@${DEFAULT_ROLE_ID} make it bigger" — done.`,
      actor(),
      run(),
    )
    expect(posted.ok).toBe(true)
    expect((await texts(c.id))[1]).toBe(`${AGENT}: You asked "${DEFAULT_ROLE_ID} make it bigger" — done.`)
    expect(await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice')).toEqual([])
  })

  it('strips a stacked @@mention too, so a quote cannot slip through as a request', async () => {
    const c = await ask()
    const posted = await replyInThread(CANVAS, c.id, `Seen "@@${DEFAULT_ROLE_ID} now" — on it.`, actor(), run())
    expect(posted.ok).toBe(true)
    expect((await texts(c.id))[1]).toBe(`${AGENT}: Seen "${DEFAULT_ROLE_ID} now" — on it.`)
    expect(await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice')).toEqual([])
  })

  it("keeps a person's mention whose name starts like an agent's, and queues no agent work", async () => {
    const c = await ask()
    const fan = { id: 'u-fan', name: `${DEFAULT_ROLE_ID} Fan` }
    const posted = await replyInThread(CANVAS, c.id, `Done. @${fan.name}, take a look`, actor(), run(), false, [fan])
    expect(posted.ok).toBe(true)
    expect((await texts(c.id))[1]).toBe(`${AGENT}: Done. @${fan.name}, take a look`)
    expect(posted.ok && posted.reply.forAgent).toBeFalsy()
    expect(await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice')).toEqual([])
  })

  it('stays on its own canvas', async () => {
    const c = await ask()
    store.init([{ id: 'canvas-2', name: 'Other', createdAt: 0, updatedAt: 0, frames: [] }])
    const posted = await replyInThread('canvas-2', c.id, 'Done', actor(), run())
    expect(posted.ok).toBe(false)
    expect(await texts(c.id)).toHaveLength(1)
  })

  it('refuses an empty reply or a closed thread', async () => {
    const c = await ask()
    expect((await replyInThread(CANVAS, c.id, '  ', actor(), run())).ok).toBe(false)
    await actions.resolveComment(c.id, 'alice')
    expect((await replyInThread(CANVAS, c.id, 'Done', actor(), run())).ok).toBe(false)
    expect((await replyInThread(CANVAS, 'missing', 'Done', actor(), run())).ok).toBe(false)
  })
})

describe('settling the comments a run was about', () => {
  it('leaves the summary in the thread and resolves it when the run finished', async () => {
    const c = await ask()
    await settleComments(CANVAS, [c], actor(), { ok: true, summary: 'Raised the heading to 48px.' }, run())
    expect(await texts(c.id)).toEqual([
      `alice: @${DEFAULT_ROLE_ID} make it bigger`,
      `${AGENT}: Raised the heading to 48px.`,
    ])
    const root = (await persist.readComment(c.id))!
    expect(root.resolvedBy).toBe(AGENT)
    const reply = (await persist.readThread(root))[1]!
    expect(reply.resolvedAt).toBeDefined()
  })

  it('leaves the reason in the thread and marks the comment failed when the run did not', async () => {
    const c = await ask()
    await settleComments(CANVAS, [c], actor(), { ok: false, reason: `${AGENT} hit a snag before finishing.` }, run())
    expect((await texts(c.id))[1]).toBe(`${AGENT}: ${AGENT} hit a snag before finishing.`)
    const root = (await persist.readComment(c.id))!
    expect(root.resolvedAt).toBeUndefined()
    expect(root.failedAt).toBeDefined()
    expect(root.failureReason).toContain('hit a snag')
    /* the thread stays open, so a retry can answer in it again */
    expect((await actions.openThread(c.id))?.root.id).toBe(c.id)
  })

  it('does not post the summary over a reply the agent already wrote', async () => {
    const c = await ask()
    const state = run()
    await replyInThread(CANVAS, c.id, 'Set it to 48px; shout if you wanted larger.', actor(), state)
    await settleComments(CANVAS, [c], actor(), { ok: true, summary: 'Raised the heading to 48px.' }, state)
    expect(await texts(c.id)).toHaveLength(2)
    expect((await persist.readComment(c.id))?.resolvedAt).toBeDefined()
  })

  it('resolves without a reply when there is nothing to say', async () => {
    const c = await ask()
    await settleComments(CANVAS, [c], actor(), { ok: true, summary: '   ' }, run())
    expect(await texts(c.id)).toHaveLength(1)
    expect((await persist.readComment(c.id))?.resolvedAt).toBeDefined()
  })

  it('posts the closing words even when they quote the @mention', async () => {
    const c = await ask()
    await settleComments(
      CANVAS,
      [c],
      actor(),
      { ok: true, summary: `Did what "@${DEFAULT_ROLE_ID} make it bigger" asked.` },
      run(),
    )
    expect((await texts(c.id))[1]).toBe(`${AGENT}: Did what "${DEFAULT_ROLE_ID} make it bigger" asked.`)
    expect((await persist.readComment(c.id))?.resolvedAt).toBeDefined()
  })

  it('tells a thread once when several of its comments were claimed together', async () => {
    const c = await ask()
    await actions.replyToComment(c.id, `@${DEFAULT_ROLE_ID} and bolder`, 'alice', 'alice')
    const claimed = [c, ...(await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice'))]
    expect(claimed).toHaveLength(2)
    await settleComments(CANVAS, claimed, actor(), { ok: false, reason: 'hit a snag' }, run())
    expect((await texts(c.id)).filter((line) => line.endsWith('hit a snag'))).toHaveLength(1)
    for (const item of claimed) expect((await persist.readComment(item.id))?.failedAt).toBeDefined()
  })

  it('hands a thread back to the person when the agent asked and stopped', async () => {
    const c = await ask()
    const state = run()
    await replyInThread(CANVAS, c.id, 'Bigger how — the heading, or the whole hero?', actor(), state, true)
    await settleComments(CANVAS, [c], actor(), { ok: true, summary: 'Asked which part to enlarge.' }, state)
    const root = (await persist.readComment(c.id))!
    expect(await texts(c.id)).toHaveLength(2)
    expect(root.resolvedAt).toBeUndefined()
    expect(root.claimedBy).toBeUndefined()
    expect(root.forAgent).toBeUndefined()
    /* the thread takes their answer, and an @mention in it is new work with the whole conversation */
    const answer = (await actions.replyToComment(c.id, `@${DEFAULT_ROLE_ID} the heading`, 'alice', 'alice'))!
    expect((await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice')).map((x) => x.id)).toEqual([answer.id])
    expect(await persist.readThread(answer)).toHaveLength(3)
  })

  it('still resolves a thread the agent closed itself during the run', async () => {
    const c = await ask()
    await actions.resolveComment(c.id, AGENT)
    await settleComments(CANVAS, [c], actor(), { ok: true, summary: 'Answered above.' }, run())
    expect(await texts(c.id)).toHaveLength(1)
    expect((await persist.readComment(c.id))?.resolvedBy).toBe(AGENT)
  })
})
