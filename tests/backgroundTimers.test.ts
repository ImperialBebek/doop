import { expect, it, vi } from 'vitest'

it('starts frame playback and local agent expiry only once and only when asked', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const actions = await import('../server/canvas/actions.ts')
    const { localAgentRuns, startLocalAgentExpiry } = await import('../server/models/localAgentRuns.ts')
    const settle = vi.fn()
    actions.settleIdleStreamsWith(settle)
    const expire = vi.spyOn(localAgentRuns, 'expire').mockResolvedValue(undefined)

    vi.advanceTimersByTime(5_000)
    expect(settle).not.toHaveBeenCalled()
    expect(expire).not.toHaveBeenCalled()

    for (let i = 0; i < 2; i++) {
      actions.startFramePlayback()
      startLocalAgentExpiry()
    }
    vi.advanceTimersByTime(80)
    expect(settle).toHaveBeenCalledTimes(1)
    expect(expire).not.toHaveBeenCalled()
    vi.advanceTimersByTime(5_000 - 80)
    expect(expire).toHaveBeenCalledTimes(1)
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
