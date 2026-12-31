import { expectText } from './support/expectText.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, createCanvasBeside } from '../src/lib/api'

/* answers each POST /api/canvases in turn, keeping the workspace each asked for */
function answerCreates(...answers: { status: number; body: object }[]) {
  const asked: (string | undefined)[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      asked.push((JSON.parse(expectText(init.body)) as { workspaceId?: string }).workspaceId)
      const answer = answers[asked.length - 1]!
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }),
  )
  return asked
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('files the canvas in the open canvas’s workspace', async () => {
  const asked = answerCreates({ status: 200, body: { id: 'made', workspaceId: 'team' } })
  expect(await createCanvasBeside('team')).toMatchObject({ id: 'made', workspaceId: 'team' })
  expect(asked).toEqual(['team'])
})

it('falls back to the account’s own space when the workspace is not theirs', async () => {
  const asked = answerCreates(
    { status: 404, body: { error: 'workspace not found' } },
    { status: 200, body: { id: 'mine' } },
  )
  expect(await createCanvasBeside('someone-elses')).toMatchObject({ id: 'mine' })
  expect(asked).toEqual(['someone-elses', undefined])
})

it('asks once for a canvas that is in no workspace', async () => {
  const asked = answerCreates({ status: 200, body: { id: 'mine' } })
  await createCanvasBeside(undefined)
  expect(asked).toEqual([undefined])
})

it('leaves a workspace’s paywall and other failures to the caller', async () => {
  for (const status of [402, 500]) {
    const asked = answerCreates({ status, body: { error: 'no', workspaceId: 'team' } })
    await expect(createCanvasBeside('team')).rejects.toBeInstanceOf(ApiError)
    expect(asked).toEqual(['team'])
  }
})
