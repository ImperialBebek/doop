import { describe, expect, it, vi } from 'vitest'
import { LocalAgentRuns, type LocalHarnessRequest } from '../server/models/localAgentRuns.ts'

function harness(
  execute: LocalHarnessRequest['execute'] = async (block) => ({
    type: 'tool_result',
    tool_use_id: block.id,
    content: 'ok',
  }),
): LocalHarnessRequest {
  return {
    canvasId: 'canvas-a',
    prompt: 'Design a page',
    system: 'Use canvas tools',
    maxTurns: 24,
    tools: [{ name: 'create_frame', input_schema: { type: 'object' } }],
    execute,
  }
}

describe('local Claude run ownership', () => {
  it('accepts exactly one million UTF-8 bytes and refuses an oversized job before dispatch', async () => {
    const runs = new LocalAgentRuns()
    const request = { ...harness(), prompt: 'é'.repeat(499_999), system: 'ok' }
    const tooLarge = await runs.start('alice', { model: 'default' }, { ...request, system: 'abc' })
    expect(tooLarge).toMatchObject({ success: false, fromDoop: true, text: expect.stringContaining('canvas context') })
    expect(runs.poll('alice', 'desktop')).toBeNull()
    const accepted = runs.start('alice', { model: 'default' }, request)
    expect(runs.poll('alice', 'desktop')?.system).toBe('ok')
    await runs.cancel('alice')
    await accepted
  })

  it('leases each run to one device and only its requester can finish it', async () => {
    const runs = new LocalAgentRuns()
    const result = runs.start('alice', { model: 'sonnet' }, harness())
    expect(runs.poll('bob', 'bob-device')).toBeNull()
    const job = runs.poll('alice', 'first')!
    expect(job.model).toBe('sonnet')
    expect(runs.poll('alice', 'second')).toBeNull()
    expect(await runs.finish(job.id, 'bob', 'first', { success: true, text: '' })).toBe(false)
    expect(await runs.finish(job.id, 'alice', 'second', { success: true, text: '' })).toBe(false)
    expect(await runs.finish(job.id, 'alice', 'first', { success: true, text: 'Done' })).toBe(true)
    expect(await result).toEqual({ success: true, text: 'Done' })
    expect(runs.authorized(job.id, job.token)).toBeUndefined()
  })

  it('does not allow tools before claiming, with a wrong token, or after cancellation', async () => {
    const runs = new LocalAgentRuns()
    const execute = vi.fn(harness().execute)
    const result = runs.start('alice', { model: 'default' }, harness(execute))
    const job = runs.poll('alice', 'first')!
    await expect(runs.execute(job.id, 'wrong-token', 'create_frame', {})).rejects.toThrow()
    await expect(runs.execute(job.id, job.token, 'Bash', {})).rejects.toThrow()
    expect(execute).not.toHaveBeenCalled()
    await runs.cancel('alice')
    await expect(runs.execute(job.id, job.token, 'create_frame', {})).rejects.toThrow()
    expect((await result).success).toBe(false)
  })

  it('serializes tool calls and waits for an in-flight mutation before completing', async () => {
    const runs = new LocalAgentRuns()
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const order: string[] = []
    const result = runs.start(
      'alice',
      { model: 'default' },
      harness(async (block) => {
        order.push('started')
        await pending
        order.push('finished')
        return { type: 'tool_result', tool_use_id: block.id, content: 'ok' }
      }),
    )
    const job = runs.poll('alice', 'first')!
    const call = runs.execute(job.id, job.token, 'create_frame', {})
    await Promise.resolve()
    const finish = runs.finish(job.id, 'alice', 'first', { success: true, text: 'Done' }).then(() => {
      order.push('completed')
    })
    expect(order).toEqual(['started'])
    release()
    await call
    await finish
    await result
    expect(order).toEqual(['started', 'finished', 'completed'])
  })

  it('expires disconnected runs without handing them to another device', async () => {
    const runs = new LocalAgentRuns()
    const result = runs.start('alice', { model: 'default' }, harness())
    const job = runs.poll('alice', 'first')!
    expect(runs.online('alice')).toBe(true)
    const later = Date.now() + 46_000
    expect(runs.poll('alice', 'second', later)).toBeNull()
    await runs.expire(later)
    expect(await result).toEqual({ success: false, text: 'Desktop disconnected. Retry the task.', fromDoop: true })
    expect(runs.authorized(job.id, job.token)).toBeUndefined()
  })

  it('lets a reloaded page claim a run queued right after the reload', async () => {
    const runs = new LocalAgentRuns()
    const now = Date.now()
    runs.poll('alice', 'before-reload', now)
    /* the reloaded page polls under a new id while the old one still counts as online */
    expect(runs.poll('alice', 'after-reload', now + 2_000)).toBeNull()
    const result = runs.start('alice', { model: 'default' }, harness())
    await runs.expire(now + 31_000)
    const job = runs.poll('alice', 'after-reload', now + 32_000)!
    expect(job).not.toBeNull()
    expect(await runs.finish(job.id, 'alice', 'after-reload', { success: true, text: 'Done' })).toBe(true)
    expect(await result).toEqual({ success: true, text: 'Done' })
  })

  it('keeps a second device out while the first is running a job', async () => {
    const runs = new LocalAgentRuns()
    const now = Date.now()
    const first = runs.start('alice', { model: 'default' }, harness())
    const second = runs.start('alice', { model: 'default' }, harness())
    const job = runs.poll('alice', 'first', now)!
    expect(runs.poll('alice', 'second', now + 1_000)).toBeNull()
    expect(runs.poll('alice', 'first', now + 3_000)?.id).toBe(job.id)
    await runs.cancel('alice')
    await Promise.all([first, second])
  })

  it('ends a run still going after 30 minutes as one that reached its limit', async () => {
    const runs = new LocalAgentRuns()
    const result = runs.start('alice', { model: 'default' }, harness())
    const later = Date.now() + 30 * 60_000 + 1
    runs.poll('alice', 'desktop', later)
    await runs.expire(later)
    expect(await result).toEqual({
      success: false,
      text: 'The run reached its 30-minute limit.',
      fromDoop: true,
      limitReached: true,
    })
  })
})

it('keeps queued canvas runs alive while another canvas occupies the desktop', async () => {
  const runs = new LocalAgentRuns()
  const now = Date.now()
  const first = runs.start('alice', { model: 'default' }, harness())
  const second = runs.start('alice', { model: 'default' }, harness())
  const job = runs.poll('alice', 'desktop', now)!
  runs.poll('alice', 'desktop', now + 50_000)
  await runs.expire(now + 50_000)
  expect(await runs.finish(job.id, 'alice', 'desktop', { success: true, text: 'First' })).toBe(true)
  expect((await first).success).toBe(true)
  const next = runs.poll('alice', 'desktop', now + 50_001)!
  expect(next.id).not.toBe(job.id)
  await runs.finish(next.id, 'alice', 'desktop', { success: true, text: 'Second' })
  expect((await second).success).toBe(true)
})

it('stops a canceled canvas run without stopping another run on the same account', async () => {
  const runs = new LocalAgentRuns()
  let canceled = false
  const execute = vi.fn(harness().execute)
  const first = runs.start('alice', { model: 'default' }, { ...harness(execute), isCanceled: () => canceled })
  const second = runs.start('alice', { model: 'default' }, harness())
  const job = runs.poll('alice', 'desktop')!
  canceled = true
  await expect(runs.execute(job.id, job.token, 'create_frame', {})).rejects.toThrow()
  expect(execute).not.toHaveBeenCalled()
  await runs.expire()
  expect(await first).toEqual({ success: false, text: 'Task stopped.', fromDoop: true })
  const next = runs.poll('alice', 'desktop')!
  expect(next.id).not.toBe(job.id)
  await runs.finish(next.id, 'alice', 'desktop', { success: true, text: 'Done' })
  expect((await second).success).toBe(true)
})

describe('local Claude job shape', () => {
  it("carries the effort only when one is set, and reads an old shell's refusal for the person", async () => {
    const runs = new LocalAgentRuns()
    void runs.start('alice', { model: 'claude-opus-5-20260901', effort: 'high' }, harness())
    const job = runs.poll('alice', 'd1')!
    expect(job).toMatchObject({ model: 'claude-opus-5-20260901', effort: 'high' })
    await runs.finish(job.id, 'alice', 'd1', { success: true, text: '' })

    const plain = runs.start('alice', { model: 'fable' }, harness())
    const next = runs.poll('alice', 'd1')!
    expect(next.model).toBe('fable')
    expect(next).not.toHaveProperty('effort')
    /* a shell shipped before the aliases says only "Invalid model" */
    await runs.finish(next.id, 'alice', 'd1', { success: false, text: 'Invalid model' })
    expect((await plain).text).toMatch(/desktop app .* too old/)
  })
})

describe('CLI agents on the desktop', () => {
  it('hands a run to a desktop that can run its agent, and names the agent on the job', async () => {
    const runs = new LocalAgentRuns()
    const result = runs.start('alice', { agent: 'opencode', model: 'anthropic/claude-sonnet-5' }, harness())
    /* a page from before CLI agents names none: it runs Claude Code only */
    expect(runs.poll('alice', 'desktop')).toBeNull()
    expect(runs.online('alice')).toBe(true)
    expect(runs.online('alice', 'opencode')).toBe(false)
    const job = runs.poll('alice', 'desktop', Date.now(), ['claude', 'opencode'])!
    expect(job).toMatchObject({ agent: 'opencode', model: 'anthropic/claude-sonnet-5' })
    expect(runs.online('alice', 'opencode')).toBe(true)
    await runs.finish(job.id, 'alice', 'desktop', { success: true, text: 'Done' })
    expect(await result).toEqual({ success: true, text: 'Done' })
  })

  it('leaves a Claude Code job without an agent, as older desktop apps read it', async () => {
    const runs = new LocalAgentRuns()
    const result = runs.start('alice', { model: 'default' }, harness())
    const job = runs.poll('alice', 'desktop', Date.now(), ['opencode', 'claude'])!
    expect(job.agent).toBeUndefined()
    await runs.finish(job.id, 'alice', 'desktop', { success: true, text: '' })
    await result
  })

  it('skips a run the desktop cannot carry out and takes the next one it can', async () => {
    const runs = new LocalAgentRuns()
    const onOpenCode = runs.start('alice', { agent: 'opencode', model: 'default' }, harness())
    const onClaude = runs.start('alice', { model: 'default' }, harness())
    const job = runs.poll('alice', 'desktop', Date.now(), ['claude'])!
    expect(job.agent).toBeUndefined()
    await runs.finish(job.id, 'alice', 'desktop', { success: true, text: 'claude' })
    expect(await onClaude).toEqual({ success: true, text: 'claude' })
    await runs.cancel('alice', 'opencode')
    expect(await onOpenCode).toMatchObject({ success: false, text: 'Local OpenCode run stopped.' })
  })

  it("stops one agent's runs and leaves the desktop and its other work alone", async () => {
    const runs = new LocalAgentRuns()
    const onClaude = runs.start('alice', { model: 'default' }, harness())
    const job = runs.poll('alice', 'desktop', Date.now(), ['claude', 'opencode'])!
    await runs.cancel('alice', 'opencode')
    expect(runs.online('alice', 'opencode')).toBe(false)
    expect(runs.online('alice', 'claude')).toBe(true)
    await runs.finish(job.id, 'alice', 'desktop', { success: true, text: 'kept' })
    expect(await onClaude).toEqual({ success: true, text: 'kept' })
  })

  it("stops Claude Code's runs and leaves another agent's run going", async () => {
    const runs = new LocalAgentRuns()
    const onClaude = runs.start('alice', { model: 'default' }, harness())
    const onOpenCode = runs.start('alice', { agent: 'opencode', model: 'default' }, harness())
    await runs.cancel('alice', 'claude')
    expect(await onClaude).toMatchObject({ success: false, text: 'Local Claude run stopped.' })
    const job = runs.poll('alice', 'desktop', Date.now(), ['opencode'])!
    await runs.finish(job.id, 'alice', 'desktop', { success: true, text: 'kept' })
    expect(await onOpenCode).toEqual({ success: true, text: 'kept' })
  })
})
