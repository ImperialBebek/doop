import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import * as actions from '../server/canvas/actions.ts'
import { store } from '../server/canvas/store.ts'
import * as persist from '../server/db/persist.ts'
import { transaction } from '../server/db/writes/journal.ts'
import { startAccessChecks } from '../server/realtime/access.ts'
import { broadcast } from '../server/realtime/broadcast.ts'
import { joinRoom } from '../server/realtime/join.ts'
import { connectionFor, leaveConnection } from '../server/realtime/rooms.ts'
import type { ServerMessage } from '../shared/types.ts'

vi.mock('../server/workspaces/access.ts', () => ({
  canvasRole: async () => 'view',
  canvasAccessFor: async () => ({ role: 'view', approver: false }),
  connectionsAccess: async (people: unknown[]) => people.map(() => ({ role: 'view', approver: false })),
}))
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

afterEach(() => vi.restoreAllMocks())

function visitor() {
  const { id: canvasId } = store.createCanvas('Joining')
  const messages: ServerMessage[] = []
  const socket = {
    readyState: Number(WebSocket.OPEN),
    send: (data: string) => messages.push(JSON.parse(data) as ServerMessage),
    closed: undefined as number | undefined,
    close: (code?: number) => {
      socket.closed = code
      socket.readyState = WebSocket.CLOSED
      leaveConnection(ws)
    },
  }
  const ws = socket as unknown as WebSocket
  const session = Promise.resolve({ user: { id: 'ada', name: 'Ada' }, session: {} }) as Parameters<typeof joinRoom>[2]
  const join = () =>
    joinRoom(ws, { type: 'join', canvasId, clientId: 'a', name: 'Ada', kind: 'user', composesFrames: true }, session)
  return { canvasId, ws, join, messages, closed: () => socket.closed }
}

it('sends init before any room updates when a broadcast lands during the feedback read', async () => {
  const { canvasId, ws, join, messages } = visitor()
  const cursor = { type: 'cursor', clientId: 'b', x: 1, y: 2 } as const
  vi.spyOn(persist, 'readFeedback').mockImplementationOnce(async () => {
    await Promise.resolve()
    broadcast(canvasId, cursor)
    return []
  })
  await join()
  broadcast(canvasId, cursor)
  expect(messages.map((message) => message.type)).toEqual(['init', 'cursor'])
  ws.close()
})

it('sends what the room hears of tasks, comments, feedback and decisions while they are read right after init', async () => {
  const { canvasId, ws, join, messages } = visitor()
  const pin = { id: 'c1', canvasId, pageId: 'p1', x: 1, y: 2, snippet: '', from: 'Ada', text: 'Bigger', at: 1 }
  const asked = { id: 'f1', taskId: 't1', canvasId, agentName: 'Doop', from: 'Ada', text: 'Darker', at: 1 }
  const task = { id: 't1', agentName: 'Doop', color: '#000', status: 'Redo the hero', startedAt: 1 }
  const told = [
    { type: 'task', task },
    { type: 'comment', comment: pin },
    { type: 'feedback', feedback: asked },
    { type: 'decision', decision: { id: 'd1', text: 'Round corners', source: 'chat', from: 'Ada', at: 1 } },
    { type: 'decision:deleted', id: 'd0' },
  ] as const satisfies ServerMessage[]
  vi.spyOn(persist, 'readDecisions').mockImplementationOnce(async () => {
    await Promise.resolve()
    broadcast('another-canvas', told[0])
    for (const message of told) broadcast(canvasId, message)
    return []
  })
  await join()
  expect(messages.map((message) => message.type)).toEqual(['init', ...told.map(({ type }) => type)])
  expect(messages.slice(1)).toEqual(told)
  broadcast(canvasId, told[0])
  expect(messages).toHaveLength(7)
  ws.close()
})

it('never registers a socket that closes while its tasks are loading', async () => {
  const { ws, join, messages } = visitor()
  let registered = false
  vi.spyOn(persist, 'readTasks').mockImplementationOnce(async () => {
    registered = !!connectionFor(ws)
    ws.close()
    return []
  })
  await join()
  expect(registered).toBe(false)
  expect(connectionFor(ws)).toBeUndefined()
  expect(messages).toEqual([])
})

it('closes a join whose canvas cannot be read, so the browser retries instead of showing it empty', async () => {
  const { join, messages, closed } = visitor()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(store, 'load').mockRejectedValueOnce(new Error('the canvas actor cannot be reached'))
  await join()
  expect(closed()).toBe(1011)
  expect(messages).toEqual([])
})

it('tells a room its new team although the operation that stored the change fails later', async () => {
  const { canvasId, ws, join, messages } = visitor()
  const types = () => messages.map((message) => message.type)
  actions.wire(broadcast, () => {})
  startAccessChecks()
  await join()
  const operation = transaction(async () => {
    store.detachWorkspace([canvasId])
    /* the room is decided again, and then hears its team, while the operation is still at work */
    await vi.waitFor(() => expect(types()).toContain('role'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    throw new Error('failed later')
  })
  await expect(operation).rejects.toThrow('failed later')
  await vi.waitFor(() => expect(types()).toContain('team'))
  ws.close()
})
