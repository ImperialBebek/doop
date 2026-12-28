import { beforeEach, expect, it, vi } from 'vitest'
import { CANVAS_ACTORS, featureFlags } from '../server/accounts/featureFlags.ts'

const { read } = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('../server/db/index.ts', () => ({
  db: {
    select: () => ({ from: read }),
    // Simulate a successful signup. The cache update happens after the transaction commits.
    transaction: async () => true,
  },
}))

const row = { flag: CANVAS_ACTORS, userId: 'owner' } as const
const enabled = () => featureFlags.has(row.userId, row.flag)

beforeEach(async () => {
  read.mockReset().mockResolvedValue([])
  await featureFlags.refresh()
})

function startSlowRefresh() {
  let finish!: (rows: (typeof row)[]) => void
  read.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
  const done = featureFlags.refresh()
  return async (rows: (typeof row)[]) => {
    finish(rows)
    await done
  }
}

it('does not undo a revocation when an older refresh finishes last', async () => {
  read.mockResolvedValueOnce([row])
  await featureFlags.refresh()
  expect(enabled()).toBe(true)
  const finish = startSlowRefresh()
  await featureFlags.refresh()
  expect(enabled()).toBe(false)
  await finish([row])
  expect(enabled()).toBe(false)
})

it('keeps new signups through older reads, then accepts a later revocation', async () => {
  const oldest = startSlowRefresh()
  const older = startSlowRefresh()
  await featureFlags.enableWhileUnder(row.flag, row.userId, 1)
  await older([])
  expect(enabled()).toBe(true)
  read.mockResolvedValueOnce([row])
  // A slow read can outlive any timer-based grace period.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000)
  try {
    await featureFlags.refresh()
  } finally {
    clock.mockRestore()
  }
  await oldest([])
  expect(enabled()).toBe(true)
  await featureFlags.refresh()
  expect(enabled()).toBe(false)
})

it('still applies a pending refresh when the newer one fails', async () => {
  const finish = startSlowRefresh()
  read.mockRejectedValueOnce(new Error('offline'))
  await expect(featureFlags.refresh()).rejects.toThrow('offline')
  await finish([row])
  expect(enabled()).toBe(true)
})
