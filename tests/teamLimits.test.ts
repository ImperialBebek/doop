import type { PGlite } from '@electric-sql/pglite'
import { expect, it, vi } from 'vitest'
import { MAX_SKILLS } from '../shared/skills.ts'

/* How much a team may have, when several people add at the same moment: called directly, since requests to a test
   server arrive one after another. */
vi.mock('../server/db/index.ts', async (original) => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const client: PGlite = await migratedPglite()
  return { ...(await original<object>()), db: drizzle(client) }
})

const { createSkill, listSkills } = await import('../server/workspaces/skills.ts')

const mine = { personal: true } as const

/** This many added at once: how many were, and why the others were not. */
async function addAtOnce(count: number, add: (handle: string) => Promise<unknown>) {
  const all = await Promise.allSettled(Array.from({ length: count }, (_, i) => add(`one-${i}`)))
  const refused = all.flatMap((one) => (one.status === 'rejected' ? [String(one.reason)] : []))
  return { added: count - refused.length, refused: new Set(refused) }
}

it('never has more skills than there is room for', async () => {
  const add = (handle: string) => createSkill(mine, 'ada', { handle, description: 'One', body: 'Do one thing.' })
  const { added, refused } = await addAtOnce(MAX_SKILLS + 5, add)
  expect(added).toBe(MAX_SKILLS)
  expect([...refused]).toEqual([expect.stringMatching(/remove one first/)])
  expect(await listSkills(mine, 'ada')).toHaveLength(MAX_SKILLS)
})
