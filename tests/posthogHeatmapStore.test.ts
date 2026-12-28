import { beforeEach, expect, it, vi } from 'vitest'

/* The canvas's heatmap lens follows the PostHog connection: switching project
   or disconnecting takes down what the old connection painted, and a heatmap
   still loading when it changes is dropped instead of landing afterwards. */
const mocks = vi.hoisted(() => ({ call: vi.fn(), pushNotice: vi.fn() }))

vi.mock('../src/lib/api', () => ({
  call: mocks.call,
  errorMessage: (_err: unknown, fallback: string) => fallback,
}))
vi.mock('../src/lib/store', () => ({ useStore: { getState: () => ({ pushNotice: mocks.pushNotice }) } }))

const { hideHeatmap, setPostHogConnected, showHeatmap, useHeatmaps } =
  await import('../src/integrations/posthog/heatmaps.ts')

const data = (page: string) => ({
  page,
  width: 1280,
  days: 30,
  type: 'click',
  points: [{ x: 1, y: 1, n: 1 }],
  reach: [],
})

beforeEach(() => {
  mocks.call.mockReset()
  mocks.pushNotice.mockReset()
  useHeatmaps.setState({ frames: {}, connected: true })
})

it('clears painted heatmaps when the project changes', async () => {
  mocks.call.mockResolvedValue(data('https://old.example/'))
  await showHeatmap('c1', 'f1', 'click')
  expect(useHeatmaps.getState().frames.f1?.data?.page).toBe('https://old.example/')

  setPostHogConnected(true)
  expect(useHeatmaps.getState().frames).toEqual({})
})

it('drops a heatmap that was loading when the connection changed', async () => {
  let land!: (value: unknown) => void
  mocks.call.mockReturnValue(new Promise((resolve) => (land = resolve)))
  const loading = showHeatmap('c1', 'f1', 'click')

  setPostHogConnected(true)
  land(data('https://old.example/'))
  await loading
  expect(useHeatmaps.getState().frames).toEqual({})
  expect(mocks.pushNotice).not.toHaveBeenCalled()
})

it('drops a failure from the old connection without a notice', async () => {
  let fail!: (reason: unknown) => void
  mocks.call.mockReturnValue(new Promise((_, reject) => (fail = reject)))
  const loading = showHeatmap('c1', 'f1', 'rageclick')

  setPostHogConnected(false)
  fail(new Error('gone'))
  await loading
  expect(useHeatmaps.getState()).toMatchObject({ connected: false, frames: {} })
  expect(mocks.pushNotice).not.toHaveBeenCalled()
})

it.each(['success', 'failure'])('ignores a late %s after hiding and reopening the same heatmap', async (outcome) => {
  let resolve!: (value: unknown) => void
  let reject!: (reason: unknown) => void
  const old = new Promise((ok, fail) => {
    resolve = ok
    reject = fail
  })
  mocks.call.mockReturnValueOnce(old).mockResolvedValueOnce(data('https://new.example/'))
  const first = showHeatmap('c1', 'f1', 'click')
  hideHeatmap('f1')
  await showHeatmap('c1', 'f1', 'click')
  if (outcome === 'success') resolve(data('https://old.example/'))
  else reject(new Error('gone'))
  await first
  expect(useHeatmaps.getState().frames.f1?.data?.page).toBe('https://new.example/')
  expect(mocks.pushNotice).not.toHaveBeenCalled()
})
