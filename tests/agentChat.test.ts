import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentTask } from '../shared/types'
import { chatTurns } from '../src/lib/agentChat'
import { addQueuedCard } from './support/cards.ts'

/* Tasks mirror into Postgres and broadcast; these tests read what is written. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))

const actions = await import('../server/canvas/actions.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')

/**
 * The Agents tab shows a chat: each prompt from the composer and the agent's
 * answer under it. The answer is the run's closing words, kept on the card so it
 * survives a reload.
 */

let canvasId: string
let sent: unknown[]

beforeEach(() => {
  sent = []
  actions.wire(
    (_canvasId: string, msg: unknown) => sent.push(msg),
    () => {},
  )
  canvasId = store.createCanvas('chat', 'kevin').id
})

describe('recordWorkReply', () => {
  it('keeps the closing words and the model on the card, saves and broadcasts it', async () => {
    const card = (await addQueuedCard(canvasId, 'Make the hero bolder', 'Kevin', ['doop'], [], 'u1'))!
    await actions.recordWorkReply(
      canvasId,
      [card.id],
      '  Bolder headline, tighter hero.  ',
      'ChatGPT (gpt-6.2, medium effort)',
    )
    expect(await persist.readTask(canvasId, card.id)).toMatchObject({
      reply: 'Bolder headline, tighter hero.',
      ranOn: 'ChatGPT (gpt-6.2, medium effort)',
    })
    expect(sent).toContainEqual({
      type: 'task',
      task: expect.objectContaining({ id: card.id, reply: expect.any(String) }),
    })
  })

  it('ignores empty words and bounds a runaway answer', async () => {
    const card = (await addQueuedCard(canvasId, 'Hero', 'Kevin', ['doop'], [], 'u1'))!
    await actions.recordWorkReply(canvasId, [card.id], '   ', 'Doop')
    expect((await persist.readTasks(canvasId))[0]?.reply).toBeUndefined()
    await actions.recordWorkReply(canvasId, [card.id], 'x'.repeat(5000), 'Doop')
    expect((await persist.readTasks(canvasId))[0]?.reply).toHaveLength(4000)
  })
})

describe('chatTurns', () => {
  const card = (over: Partial<AgentTask>): AgentTask => ({
    id: 'c',
    agentName: '',
    color: '#000',
    status: 'prompt',
    startedAt: 1,
    queuedBy: 'Kevin',
    queuedByUserId: 'u1',
    ...over,
  })

  it('lists composer cards oldest first, with who asked', () => {
    const tasks = [
      card({ id: 'b', status: 'Second', startedAt: 20, agentName: 'Doop' }),
      card({ id: 'a', status: 'First', startedAt: 10, agentName: 'Doop', endedAt: 15, reply: 'Done it.' }),
      card({ id: 'ana', status: 'Hers', startedAt: 30, queuedBy: 'Ana', queuedByUserId: 'u2' }),
    ]
    const turns = chatTurns(tasks, 'u1')
    expect(turns.map((t) => [t.text, t.state, t.mine])).toEqual([
      ['First', 'done', true],
      ['Second', 'working', true],
      ['Hers', 'queued', false],
    ])
    expect(turns[0]?.reply).toBe('Done it.')
  })

  it('leaves out status tasks and structured cards', () => {
    const tasks = [
      card({ id: 'status', queuedBy: undefined, status: 'Working on the hero' }),
      card({ id: 'repo', kind: 'sketch' }),
    ]
    expect(chatTurns(tasks, 'u1')).toEqual([])
  })

  it('a failed card carries its reason', () => {
    const [turn] = chatTurns([card({ agentName: 'Doop', failedAt: 5, failureReason: 'Ran out of turns' })], 'u1')
    expect(turn).toMatchObject({ state: 'failed', failureReason: 'Ran out of turns' })
  })
})

describe('clampRecentHeight', () => {
  it('keeps Recent tasks above its floor and the chat above its own', async () => {
    const { clampRecentHeight, MIN_CHAT_PX, MIN_RECENT_PX } = await import('../src/lib/agentsSplit')
    expect(clampRecentHeight(10, 600)).toBe(MIN_RECENT_PX)
    expect(clampRecentHeight(250.4, 600)).toBe(250)
    expect(clampRecentHeight(900, 600)).toBe(600 - MIN_CHAT_PX)
    /* a column too short for both still leaves Recent tasks its floor */
    expect(clampRecentHeight(300, 100)).toBe(MIN_RECENT_PX)
  })
})
