import { beforeEach, describe, expect, it, vi } from 'vitest'
import { storedComments } from './support/persistStandIn.ts'
import { canEditComment } from '../shared/comments.ts'
import type { Frame } from '../shared/types.ts'

/* Replies are persisted and broadcast like any comment; the unit tests only
   care about how a thread is shaped, so both sides are stubbed. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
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
  /* a comment stamps its element's id into the frame: apply it to the fixture */
  vi.spyOn(store, 'keepFrame').mockImplementation((frame, fields, { html = frame.html } = {}) =>
    Object.assign(frame, fields, { html }),
  )
})

async function root() {
  return (await actions.addElementComment(
    FRAME.id,
    { selector: 'h1', snippet: '<h1>Hi</h1>', text: 'Too small' },
    'alice',
  ))!
}

describe('replying to a comment', () => {
  it('protects agent replies, ambiguous older replies and active agent requests', async () => {
    const parent = await root()
    const agent = (await actions.replyToComment(parent.id, 'Done', 'Bot', 'alice', 'agent'))!
    const request = (await actions.replyToComment(parent.id, '@doop fix', 'alice', 'alice'))!
    const old = (await actions.replyToComment(parent.id, 'Legacy', 'alice', 'alice'))!
    delete old.authorKind
    for (const item of [agent, request, old]) expect(canEditComment(item, 'alice')).toBe(false)
    expect(canEditComment({ ...parent, fromUserId: 'alice' }, 'alice')).toBe(true)
  })

  it('threads the reply under the root and inherits its element', async () => {
    const parent = await root()
    const reply = (await actions.replyToComment(parent.id, 'Agreed', 'bob'))!
    expect(reply.parentId).toBe(parent.id)
    expect(reply.elementId).toBe(parent.elementId)
    expect(reply.snippet).toBe(parent.snippet)
    expect((await persist.readThread(reply)).map((c) => c.text)).toEqual(['Too small', 'Agreed'])
  })

  it('gives every message a distinct timestamp so order survives a reload', async () => {
    const parent = await root()
    const first = (await actions.replyToComment(parent.id, 'one', 'bob'))!
    const second = (await actions.replyToComment(parent.id, 'two', 'carol'))!
    expect(first.at).toBeGreaterThan(parent.at)
    expect(second.at).toBeGreaterThan(first.at)
  })

  it('re-roots a reply to a reply, keeping threads one level deep', async () => {
    const parent = await root()
    const first = (await actions.replyToComment(parent.id, 'Agreed', 'bob'))!
    const second = (await actions.replyToComment(first.id, 'Same', 'carol'))!
    expect(second.parentId).toBe(parent.id)
    expect((await persist.readThread(parent)).map((c) => c.from)).toEqual(['alice', 'bob', 'carol'])
  })

  it('routes an @mention in a reply to the agent with the thread anchor', async () => {
    const parent = await root()
    const reply = (await actions.replyToComment(parent.id, `@${DEFAULT_ROLE_ID} make it 48px`, 'alice', 'alice'))!
    expect(reply.forAgent).toBe(true)
    expect(reply.targetAgent).toBe(AGENT)
    expect((await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice')).map((c) => c.id)).toEqual([reply.id])
  })

  it('reports whether a thread can take a reply before anything is metered', async () => {
    const parent = await root()
    const reply = (await actions.replyToComment(parent.id, 'Agreed', 'bob'))!
    expect((await actions.openThread(reply.id))?.root.id).toBe(parent.id)
    await actions.resolveComment(parent.id, 'alice')
    expect(await actions.openThread(reply.id)).toBeUndefined()
    expect(await actions.openThread('missing')).toBeUndefined()
  })

  it('refuses replies on a resolved thread or with empty text', async () => {
    const parent = await root()
    expect(await actions.replyToComment(parent.id, '   ', 'bob')).toBeUndefined()
    await actions.resolveComment(parent.id, 'alice')
    expect(await actions.replyToComment(parent.id, 'Late', 'bob')).toBeUndefined()
    expect(await actions.replyToComment('missing', 'Hello', 'bob')).toBeUndefined()
  })

  it('resolving the root closes every open reply so none stays queued for an agent', async () => {
    const parent = await root()
    const reply = (await actions.replyToComment(parent.id, `@${DEFAULT_ROLE_ID} bigger`, 'alice', 'alice'))!
    await actions.resolveComment(parent.id, 'alice')
    expect((await persist.readComment(reply.id))?.resolvedAt).toBeDefined()
    expect(await actions.takeAgentCommentsFor(CANVAS, AGENT, 'alice')).toEqual([])
  })

  it('resolving a reply leaves the thread open', async () => {
    const parent = await root()
    const reply = (await actions.replyToComment(parent.id, `@${DEFAULT_ROLE_ID} bigger`, 'alice', 'alice'))!
    await actions.resolveComment(reply.id, AGENT)
    expect((await persist.readComment(parent.id))?.resolvedAt).toBeUndefined()
  })
})
