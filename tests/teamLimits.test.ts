import type { PGlite } from '@electric-sql/pglite'
import { expect, it, vi } from 'vitest'
import { MAX_CUSTOM_AGENTS } from '../shared/customAgents.ts'
import { MAX_SKILLS } from '../shared/skills.ts'

/* How much a team may have, when several people add at the same moment: called directly, since requests to a test
   server arrive one after another. */
vi.mock('../server/db/index.ts', async (original) => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const client: PGlite = await migratedPglite()
  return { ...(await original<object>()), db: drizzle(client) }
})

const { createCustomAgent, listCustomAgents } = await import('../server/workspaces/customAgents.ts')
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

const agent = { color: '#112233', blurb: 'One', brief: 'Do one thing.', reviewer: false }

it('never has more custom agents than there is room for', async () => {
  const add = (handle: string) => createCustomAgent(mine, 'ada', { ...agent, handle, name: handle })
  const { added, refused } = await addAtOnce(MAX_CUSTOM_AGENTS + 5, add)
  expect(added).toBe(MAX_CUSTOM_AGENTS)
  expect([...refused]).toEqual([expect.stringMatching(/remove one first/)])
  expect(await listCustomAgents(mine, 'ada')).toHaveLength(MAX_CUSTOM_AGENTS)
})

it('never has two custom agents of one name, whatever its case', async () => {
  const names = ['Legal', 'legal', 'LEGAL']
  const add = (handle: string) =>
    createCustomAgent(mine, 'bo', { ...agent, handle, name: names[Number(handle.slice(4))]! })
  const { added, refused } = await addAtOnce(names.length, add)
  expect(added).toBe(1)
  expect([...refused]).toEqual([
    expect.stringMatching(/already on the team/),
    expect.stringMatching(/already on the team/),
  ])
})
