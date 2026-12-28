import { expect, it, vi } from 'vitest'
import { auth, initAuth } from '../server/accounts/auth.ts'

const { slow, broken, last } = vi.hoisted(() => ({ slow: vi.fn(), broken: vi.fn(), last: vi.fn() }))
vi.mock('../server/extensions.ts', () => ({
  extensions: [
    { id: 'slow', onAccountCreated: slow },
    { id: 'broken', onAccountCreated: broken },
    { id: 'last', onAccountCreated: last },
  ],
}))
// Capture the real signup hook without starting a server, sending mail or touching an account.
vi.mock('better-auth', () => ({ betterAuth: (options: unknown) => ({ options }) }))
vi.mock('../server/canvas/store.ts', () => ({ store: { createStoredCanvas: async () => undefined } }))
vi.mock('../server/ops/mailer.ts', () => ({ mailerConfigured: true }))
vi.mock('../server/accounts/featureFlags.ts', () => ({
  CANVAS_ACTORS: 'canvas-actors',
  featureFlags: { enableWhileUnder: async () => false },
}))

it.each(['throws', 'rejects'])(
  'finishes signup and notifies other integrations when one is pending and another %s',
  async (failureMode) => {
    vi.clearAllMocks()
    initAuth()
    const user = { id: 'account', email: 'account@example.test', name: 'Test' }
    let finish!: () => void
    let started!: () => void
    const invoked = new Promise<void>((resolve) => (started = resolve))
    slow.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
          started()
        }),
    )
    const failure = new Error('unavailable')
    if (failureMode === 'throws')
      broken.mockImplementation(() => {
        throw failure
      })
    else broken.mockRejectedValue(failure)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let completed = false
      const signup = auth.options.databaseHooks.user.create
        .after({ ...user, emailVerified: false, createdAt: new Date(), updatedAt: new Date() })
        .then(() => {
          completed = true
        })
      await invoked
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(completed).toBe(true)
      expect(last).toHaveBeenCalledExactlyOnceWith(user, false)
      expect(log).toHaveBeenCalledWith('[auth] broken account notification failed', failure)
      await signup
    } finally {
      finish()
      log.mockRestore()
    }
  },
)
