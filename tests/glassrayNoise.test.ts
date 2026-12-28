import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/* What Doop sends to Glassray, held in memory: nothing leaves the machine. */
const sent: Record<string, unknown>[] = []
vi.mock('@glassray/signals', () => ({
  init: () => {},
  flush: async () => {},
  signal: (input: Record<string, unknown>) => {
    sent.push(input)
  },
}))

const glassray = await import('../server/agents/glassray.ts')

beforeEach(() => {
  sent.length = 0
  vi.useFakeTimers()
})
afterEach(() => {
  glassray.flushDeletedAgentWork()
  vi.useRealTimers()
})

const frame = (n: number) => ({ id: `f${n}`, name: `Draft ${n}` })

it('a multi-select delete is one signal, with how many frames it covered', () => {
  for (let n = 1; n <= 44; n++) glassray.deletedAgentWork({ canvasId: 'c1', userId: 'u1', frame: frame(n) })
  expect(sent).toHaveLength(0)
  vi.advanceTimersByTime(glassray.DELETE_SWEEP_MS)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ source: 'user', kind: 'deleted_agent_work', value: 44, work_item: { id: 'c1' } })
  expect((sent[0]!.context as { frames: unknown[] }).frames).toHaveLength(20)
})

it('one delete reads as it did before, and other people and canvases are their own', () => {
  glassray.deletedAgentWork({ canvasId: 'c1', userId: 'u1', frame: frame(1) })
  glassray.deletedAgentWork({ canvasId: 'c2', userId: 'u1', frame: frame(2) })
  glassray.deletedAgentWork({ canvasId: 'c1', userId: 'u2', frame: frame(3) })
  vi.advanceTimersByTime(glassray.DELETE_SWEEP_MS)
  expect(sent).toHaveLength(3)
  expect(sent[0]).toMatchObject({ context: { frame: 'f1', name: 'Draft 1' } })
  expect(sent[0]).not.toHaveProperty('value')
})

it('a delete after the sweep has gone out starts a new one', () => {
  glassray.deletedAgentWork({ canvasId: 'c1', userId: 'u1', frame: frame(1) })
  vi.advanceTimersByTime(glassray.DELETE_SWEEP_MS)
  glassray.deletedAgentWork({ canvasId: 'c1', userId: 'u1', frame: frame(2) })
  vi.advanceTimersByTime(glassray.DELETE_SWEEP_MS)
  expect(sent).toHaveLength(2)
})

it('a sweep still gathering when the server stops is sent, not lost', async () => {
  glassray.deletedAgentWork({ canvasId: 'c1', userId: 'u1', frame: frame(1) })
  glassray.deletedAgentWork({ canvasId: 'c1', userId: 'u1', frame: frame(2) })
  await glassray.flushSignals()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ kind: 'deleted_agent_work', value: 2 })
  /* and its timer does not send it a second time */
  vi.advanceTimersByTime(glassray.DELETE_SWEEP_MS)
  expect(sent).toHaveLength(1)
})

it('a tool that fails in a retry loop is one signal for the run', () => {
  const failures = new glassray.ToolFailures()
  for (const id of ['a1', 'b2', 'c3'])
    failures.add('append_frame_html', `no frame with id ${id} accessible to this account`)
  for (let n = 0; n < 4; n++) failures.add('edit_frame_html', 'old_str not found in the frame HTML.')
  failures.add('edit_frame_html', 'old_str occurs 2 times - include more surrounding context')
  expect(sent).toHaveLength(0)
  failures.send({ canvasId: 'c1', userId: 'u1' })
  expect(sent.map((s) => [s.tool, s.value])).toEqual([
    ['append_frame_html', 3],
    ['edit_frame_html', 4],
    ['edit_frame_html', undefined],
  ])
  expect(sent[0]).toMatchObject({
    source: 'agent',
    kind: 'tool_failure',
    work_item: { id: 'c1' },
    refs: { user: 'u1' },
  })
  /* sent once: a second send has nothing left */
  failures.send({ canvasId: 'c1' })
  expect(sent).toHaveLength(3)
})

it('a reply sent twice carries the same id, so it is stored once', () => {
  for (let n = 0; n < 2; n++)
    glassray.userReaction('correction', {
      id: 'doop-reply-r1',
      canvasId: 'c1',
      userId: 'u1',
      message: 'no, rounder corners',
    })
  expect(sent.map((s) => [s.id, s.kind])).toEqual([
    ['doop-reply-r1', 'correction'],
    ['doop-reply-r1', 'correction'],
  ])
})
