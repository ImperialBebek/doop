import { afterEach, expect, it, vi } from 'vitest'

// Exercise the real CLI entry point with no local app, external services or agent processes.
const { local, exists, closeProxy, closeBrowser, launch, startProxy, mkdir, run } = vi.hoisted(() => ({
  local: vi.fn(),
  exists: vi.fn((file: string) => file.endsWith('app.json')),
  closeProxy: vi.fn(),
  closeBrowser: vi.fn(),
  launch: vi.fn(),
  startProxy: vi.fn(),
  mkdir: vi.fn(),
  run: vi.fn(),
}))
vi.mock('node:child_process', () => ({ execFileSync: local }))
vi.mock('node:util', () => ({ parseArgs: () => ({ values: { repeat: '1' } }) }))
vi.mock('node:fs', () => ({
  existsSync: exists,
  readFileSync: () => JSON.stringify({ apiPort: 1234, url: 'http://example.test' }),
  mkdirSync: mkdir,
  writeFileSync: vi.fn(),
}))
vi.mock('../scripts/agent-eval/agents.ts', () => ({ AGENTS: [{ id: 'dummy', label: 'Dummy', run }], RUNS: '/unused' }))
vi.mock('../scripts/agent-eval/canvas.ts', () => ({ seedCanvas: vi.fn(), readCanvas: vi.fn() }))
vi.mock('../scripts/agent-eval/tasks.ts', () => ({ TASKS: [{ id: 'first' }, { id: 'second' }] }))
vi.mock('../scripts/agent-eval/proxy.ts', () => ({ startProxy }))
vi.mock('../scripts/agent-eval/look.ts', () => ({ lookIn: vi.fn() }))
vi.mock('../server/render/screenshot.ts', () => ({ launchBrowser: launch }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.resetModules()
})

it.each([true, false])('cleans up a failed local up only if it wrote its record (record: %s)', async (record) => {
  exists.mockImplementation((file) => record && file.endsWith('app.json'))
  local.mockImplementationOnce(() => {
    throw new Error('local up failed')
  })
  await expect(import('../scripts/agent-eval/index.ts')).rejects.toThrow('local up failed')
  const [, up] = local.mock.calls[0]!
  expect(up[1]).toBe('up')
  expect(local).toHaveBeenCalledTimes(record ? 2 : 1)
  if (record) expect(local.mock.calls[1]![1]).toEqual([up[0], 'down', up[2], '--delete'])
})

it('leaves an existing app alone', async () => {
  exists.mockReturnValue(true)
  await expect(import('../scripts/agent-eval/index.ts')).rejects.toThrow('already exists')
  expect(local).not.toHaveBeenCalled()
})

it.each(['proxy', 'browser', 'output'])('cleans up after %s startup fails', async (step) => {
  const request = vi.fn(async () => new Response(JSON.stringify({ id: 'key-id', secret: 'test' })))
  vi.stubGlobal('fetch', request)
  startProxy.mockResolvedValue({ close: closeProxy })
  launch.mockResolvedValue({ close: closeBrowser })
  if (step === 'proxy') startProxy.mockRejectedValue(new Error('no port'))
  if (step === 'browser') launch.mockRejectedValue(new Error('no browser'))
  if (step === 'output') {
    mkdir.mockImplementation(() => {
      throw new Error('disk full')
    })
    closeBrowser.mockRejectedValue(new Error('browser failed to close'))
    closeProxy.mockRejectedValue(new Error('proxy failed to close'))
  }
  await expect(import('../scripts/agent-eval/index.ts')).rejects.toThrow()
  const [, up] = local.mock.calls[0]!
  expect(up[2]).toMatch(/^agent-eval-.+/)
  expect(up).not.toContain('--fresh')
  expect(local.mock.calls[1]![1]).toEqual([up[0], 'down', up[2], '--delete'])
  expect(closeBrowser).toHaveBeenCalledTimes(step === 'output' ? 1 : 0)
  expect(closeProxy).toHaveBeenCalledTimes(step === 'proxy' ? 0 : 1)
  expect(request).toHaveBeenCalledWith(
    'http://127.0.0.1:1234/api/agent-keys/key-id',
    expect.objectContaining({ method: 'DELETE' }),
  )
})

it.each([
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const)('drains the running agent and cleans up on %s', async (name, code) => {
  const request = vi.fn(async () => new Response(JSON.stringify({ id: 'key-id', secret: 'test' })))
  vi.stubGlobal('fetch', request)
  startProxy.mockResolvedValue({ close: closeProxy, url: () => 'http://example.test' })
  launch.mockResolvedValue({ close: closeBrowser })
  const before = process.listeners(name)
  const exitCode = process.exitCode
  const stopped = vi.fn()
  run.mockImplementation(async ({ signal }: { signal: AbortSignal }) => {
    // Invoke only the evaluation's listener, without signalling the test runner.
    const interrupt = process.listeners(name).find((listener) => !before.includes(listener))
    interrupt?.(name)
    await Promise.resolve()
    if (signal.aborted) stopped()
    return { ok: false }
  })
  try {
    await import('../scripts/agent-eval/index.ts')
    expect(run).toHaveBeenCalledOnce()
    expect(stopped).toHaveBeenCalledOnce()
    expect(launch).toHaveBeenCalledWith(undefined, undefined, { handleSignals: false })
    expect(closeBrowser).toHaveBeenCalledOnce()
    expect(closeProxy).toHaveBeenCalledOnce()
    expect(stopped).toHaveBeenCalledBefore(closeBrowser)
    expect(closeBrowser).toHaveBeenCalledBefore(closeProxy)
    expect(request).toHaveBeenCalledWith(
      'http://127.0.0.1:1234/api/agent-keys/key-id',
      expect.objectContaining({ method: 'DELETE', signal: expect.objectContaining({ aborted: false }) }),
    )
    const [, up] = local.mock.calls[0]!
    expect(local).toHaveBeenCalledTimes(2)
    expect(local.mock.calls[1]![1]).toEqual([up[0], 'down', up[2], '--delete'])
    expect(process.listeners(name)).toEqual(before)
    expect(process.exitCode).toBe(code)
  } finally {
    process.exitCode = exitCode
  }
})
