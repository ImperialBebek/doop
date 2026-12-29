import type { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { storedComments } from './support/persistStandIn.ts'
import type { AgentRole } from '../shared/agents.ts'
import type { AgentTask, ElementComment } from '../shared/types.ts'

/* the queue mirrors every write into Postgres; only what a run reads matters here */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

const database = vi.hoisted(() => ({ client: undefined as unknown as PGlite }))
vi.mock('../server/db/index.ts', async (original) => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  database.client = await migratedPglite()
  return { ...(await original<object>()), db: drizzle(database.client) }
})

const { earlierInThread, requestedSkillsPrompt } = await import('../server/agents/resident/prompts.ts')

const CANVAS = 'canvas-1'
const body = (name: string) => `Follow the ${name} rules on every heading and label.`
const ours = { workspaceId: 'ours', ownerId: 'alice' }

function comment(id: string, text: string, at: number, parentId?: string): ElementComment {
  return { id, canvasId: CANVAS, snippet: '', from: 'alice', text, at, ...(parentId ? { parentId } : {}) }
}

const card = (status: string) => ({ status }) as AgentTask
const none = { items: [], cards: [], comments: [] }

/* the skills table as three scopes have it: this workspace's, another's and a person's */
beforeAll(async () => {
  await database.client.exec(`insert into workspaces (id, name, owner_id, created_at, updated_at)
    values ('ours', 'Ours', 'alice', 1, 1), ('theirs', 'Theirs', 'bo', 1, 1)`)
  const skills = [
    ['ws:ours', 'brand-check'],
    ['ws:theirs', 'legal'],
    ['user:alice', 'tone'],
  ] as const
  for (const [scope, handle] of skills)
    await database.client.exec(`insert into skills
      (id, scope, handle, description, body, created_by, created_at, updated_at)
      values ('${handle}', '${scope}', '${handle}', '${handle} rules', '${body(handle)}', 'alice', 1, 1)`)
})

describe('the skills a run is given', () => {
  it('gives the skill a card names', async () => {
    expect(await requestedSkillsPrompt(ours, { ...none, cards: [card('/brand-check tighten the hero')] })).toContain(
      body('brand-check'),
    )
  })

  it('gives nothing for a handle the canvas has no skill for', async () => {
    expect(await requestedSkillsPrompt(ours, { ...none, cards: [card('try /nope on /c/abc')] })).toBeUndefined()
  })

  it('never gives another workspace’s skill, nor the owner’s on a workspace canvas', async () => {
    expect(await requestedSkillsPrompt(ours, { ...none, cards: [card('/legal and /tone please')] })).toBeUndefined()
    expect(await requestedSkillsPrompt({ ownerId: 'alice' }, { ...none, cards: [card('/tone please')] })).toContain(
      body('tone'),
    )
  })

  it('keeps the skill a follow-up’s task named', async () => {
    const items = [{ from: 'alice', text: 'make it bigger', about: '/brand-check tighten the hero' }]
    expect(await requestedSkillsPrompt(ours, { ...none, items })).toContain(body('brand-check'))
  })

  it('keeps the skill named earlier in a reply’s thread, but not later in it', async () => {
    const root = comment('c1', '@doop /brand-check the hero', 1)
    const reply = comment('c2', '@doop make it bigger', 2, 'c1')
    const later = comment('c3', 'done, applied /tone too', 3, 'c1')
    storedComments.push(root, reply, later)
    const comments = [reply, ...(await earlierInThread(reply))]
    expect(await requestedSkillsPrompt(ours, { ...none, comments })).toContain(body('brand-check'))
    /* alice has /tone, but only the agent's later message names it */
    expect(await requestedSkillsPrompt({ ownerId: 'alice' }, { ...none, comments })).toBeUndefined()
  })

  it('gives the skill a team named in the running agent’s instructions', async () => {
    const reviewer = { id: 'reviewer', brief: 'Always apply /brand-check.' } as AgentRole
    const work = { ...none, cards: [card('tighten the hero')] }
    expect(await requestedSkillsPrompt(ours, work, { ...reviewer, custom: true })).toContain(body('brand-check'))
    expect(await requestedSkillsPrompt(ours, work, { ...reviewer, briefByTeam: true })).toContain(body('brand-check'))
    /* a shipped brief is never read for handles */
    expect(await requestedSkillsPrompt(ours, work, reviewer)).toBeUndefined()
  })
})
