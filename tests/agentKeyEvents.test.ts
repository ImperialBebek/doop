import { expect, it, vi } from 'vitest'
import { createAgentKey } from '../server/accounts/agentKeys.ts'
import { extensions } from '../server/extensions.ts'
import { capture } from '../server/ops/analytics.ts'
import { addPeople } from './support/people.ts'

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
vi.mock('../server/ops/analytics.ts', () => ({ capture: vi.fn() }))

it('only reports an issued key when configured, without any key material', async () => {
  await addPeople('u1')
  const before = extensions.splice(0)
  try {
    expect(await createAgentKey('u1', 'first')).not.toBeNull()
    expect(capture).not.toHaveBeenCalled()

    extensions.push({ id: 'events', agentConnectionEvent: 'agent_connected' })
    expect(await createAgentKey('u1', 'second')).not.toBeNull()
    expect(vi.mocked(capture).mock.calls).toEqual([['u1', 'agent_connected', { kind: 'key' }]])

    for (let n = 2; n < 25; n++) await createAgentKey('u1', 'another')
    vi.mocked(capture).mockClear()
    expect(await createAgentKey('u1', 'over limit')).toBeNull()
    expect(capture).not.toHaveBeenCalled()
  } finally {
    extensions.splice(0, extensions.length, ...before)
  }
})
