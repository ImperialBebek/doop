import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { AgentTask, TaskFeedback } from '../shared/types'
import { Client, startServer, type Server } from './harness'
import { until } from './support/until'

/*
 * A canvas's agent tasks and feedback are not read at boot: they are read when the canvas opens,
 * after boot has settled the work the last process left half done, and let go once it is idle.
 */

const OLD = 1_000_000

async function signIn(server: Server, email: string) {
  const client = new Client(server)
  expect((await client.post('/api/auth/sign-in/email', { email, password: 'password12345' })).status).toBe(200)
  return client
}

function join(server: Server, client: Client, canvasId: string) {
  return new Promise<{ ws: WebSocket; tasks: AgentTask[]; feedback: TaskFeedback[] }>((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: client.header() } })
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId, clientId: 'tasks', name: 'o', kind: 'user' })))
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type: string; tasks: AgentTask[]; feedback: TaskFeedback[] }
      if (message.type === 'init') resolve({ ws, tasks: message.tasks, feedback: message.feedback })
    })
    ws.on('error', reject)
  })
}

const tasksInMemory = async (server: Server) =>
  ((await (await fetch(`${server.base}/healthz/store`)).json()) as { tasks: number }).tasks

describe('agent tasks, read when a canvas opens', () => {
  let server: Server
  let owner: Client
  let canvasId: string

  beforeAll(async () => {
    const first = await startServer()
    owner = await new Client(first).signUp('owner@tasks.test', 'Owner')
    canvasId = ((await (await owner.post('/api/canvases', { name: 'Board' })).json()) as { id: string }).id
    /* a long history, a card an agent had claimed long ago, a status an agent left open, and
       feedback a resident run had taken: all in the table when the process stops */
    for (const statement of [
      `insert into tasks (id, canvas_id, agent_name, owner, color, status, started_at, ended_at)
        select 'done-' || g, '${canvasId}', 'Claude', 'Owner', '#000', 'Step ' || g, ${OLD} + g * 1000, ${OLD} + g * 1000 + 500
        from generate_series(1, 120) g`,
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at, queued_by, claimed_at)
        values ('old-card', '${canvasId}', 'Claude', '#000', 'Redo the hero', 1, 'Owner', 2)`,
      `insert into tasks (id, canvas_id, agent_name, color, status, started_at)
        values ('open-status', '${canvasId}', 'Claude', '#000', 'Drawing', ${OLD * 2})`,
      `insert into feedback (id, task_id, canvas_id, agent_name, from_name, text, at, delivered_at, claimed_by, claimed_by_resident)
        values ('taken', 'open-status', '${canvasId}', 'Doop', 'Owner', 'Bluer', ${OLD * 2}, ${OLD * 2}, 'Doop', true)`,
    ])
      await first.sql(statement)
    await first.stop({ keepData: true })
    server = await startServer({ CANVAS_IDLE_MS: '1000', RESIDENT_TASK_LIMIT: '100' }, first.dataDir)
    owner = await signIn(server, 'owner@tasks.test')
  }, 120_000)

  afterAll(() => server?.stop())

  it('reads none at boot, and lists a closed canvas’s agents and open tasks from the table', async () => {
    expect(await tasksInMemory(server)).toBe(0)
    await server.sql(`insert into tasks (id, canvas_id, agent_name, color, status, started_at)
      values ('live', '${canvasId}', 'Cursor', '#000', 'Sketching', ${OLD * 3})`)
    const home = (await (await owner.get('/api/canvases')).json()) as {
      id: string
      agents: { name: string }[]
      activeTasks: { id: string }[]
    }[]
    const board = home.find((canvas) => canvas.id === canvasId)!
    expect(board.agents.map((agent) => agent.name)).toEqual(['Cursor', 'Claude'])
    expect(board.activeTasks.map((task) => task.id)).toEqual(['live'])
    expect(await tasksInMemory(server)).toBe(0)
  })

  it('opens with its newest tasks, every card still on the board among them, settled at boot', async () => {
    const room = await join(server, owner, canvasId)
    room.ws.close()
    /* the newest 100, and the old card */
    expect(room.tasks).toHaveLength(101)
    expect(room.tasks[0]!.id).toBe('live')
    expect(room.tasks.find((task) => task.id === 'open-status')?.endedAt).toBeDefined()
    expect(room.tasks.at(-1)).toMatchObject({ id: 'old-card', failedAt: expect.any(Number) })
    expect(room.feedback).toEqual([
      expect.objectContaining({ id: 'taken', failureReason: expect.stringContaining('stopped before finishing') }),
    ])
    expect(await tasksInMemory(server)).toBe(1)
  })

  it('lets them go once the canvas is idle, and reads them again for a reply to a task', async () => {
    await until(async () => (await tasksInMemory(server)) === 0, { timeout: 20_000 })
    const reply = await owner.post('/api/tasks/old-card/feedback', { text: 'Try again, calmer' })
    expect(reply.status).toBe(200)
    expect(await tasksInMemory(server)).toBe(1)
    const room = await join(server, owner, canvasId)
    room.ws.close()
    expect(room.feedback.map((feedback) => feedback.text)).toEqual(['Try again, calmer', 'Bluer'])
  })
})
