import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, startServer, type Server } from './harness'
import type { AgentTask } from '../shared/types'

describe('resending a prompt', () => {
  let server: Server
  let client: Client
  let path: string

  beforeAll(async () => {
    server = await startServer({ RESIDENT_TASK_LIMIT: '5' })
    client = await new Client(server).signUp('resend@cards.test', 'Sender')
    const canvas = await (await client.post('/api/canvases', { name: 'Board' })).json()
    path = `/api/canvases/${canvas.id}/cards`
  }, 60_000)
  afterAll(() => server?.stop())

  async function send(requestId: string, url = path) {
    const res = await client.post(url, { title: 'Welcome', requestId })
    expect(res.status).toBe(200)
    return (await res.json()) as AgentTask & { submission: string }
  }
  async function used() {
    return (await (await client.get('/api/agent-allowance')).json()).used as number
  }

  it('charges only for starts, even across concurrent sends, retries and late HTTP replays', async () => {
    const first = await send('first')
    expect(first.submission).toBe('queue')
    const card = `${path}/${first.id}`
    expect((await send('active')).submission).toBe('existing')
    expect(await used()).toBe(1)
    await client.post(`${card}/stop`)
    for (const id of ['first', 'active']) {
      expect(await send(id)).toMatchObject({ id: first.id, failedAt: expect.any(Number), submission: 'existing' })
    }
    const results = await Promise.all([send('again'), send('parallel'), send('button', `${card}/retry`)])
    expect(results.map((r) => r.submission).sort()).toEqual(['existing', 'existing', 'retry'])
    for (const result of results) {
      expect(result.id).toBe(first.id)
      expect(result.failedAt).toBeUndefined()
    }
    expect(await used()).toBe(2)
    await client.post(`${card}/stop`)
    expect((await send('button', `${card}/retry`)).submission).toBe('existing')
    expect(await send('intentional')).toMatchObject({ id: first.id, submission: 'retry' })
    expect(await used()).toBe(3)
    /* its agent is done */
    await server.sql(`update tasks set ended_at = ${Date.now()} where id = '${first.id}'`)
    expect((await send('intentional')).id).toBe(first.id)
    expect((await send('done', `${card}/retry`)).submission).toBe('existing')
    expect((await client.post(`${path}/missing/retry`)).status).toBe(404)
    expect(await used()).toBe(3)
    const fresh = await send('fresh')
    expect(fresh.id).not.toBe(first.id)
    expect(await used()).toBe(4)
    await client.post(`${path}/${fresh.id}/stop`)
    const last = await Promise.all([send('last'), send('last-parallel')])
    expect(last.map((r) => r.submission).sort()).toEqual(['existing', 'retry'])
    expect((await send('still-active')).submission).toBe('existing')
    await client.post(`${path}/${fresh.id}/stop`)
    expect((await client.post(path, { title: 'Welcome' })).status).toBe(403)
    expect(await used()).toBe(5)
  })
})
