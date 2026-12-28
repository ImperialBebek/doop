import { expect, it, vi } from 'vitest'
import { recordAgentFeedback } from '../server/agents/agentFeedback.ts'

/* a report is stored before it is signalled, so this needs a database of its own */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
/* what Doop sends to Glassray, held in memory */
const sent: Record<string, unknown>[] = []
vi.mock('@glassray/signals', () => ({
  init: () => {},
  flush: async () => {},
  signal: (input: Record<string, unknown>) => {
    sent.push(input)
  },
}))

it("an agent's own category reaches Glassray as it is, with how the person would feel about it", async () => {
  const report = (kind: 'issue' | 'feedback', category: Parameters<typeof recordAgentFeedback>[0]['category']) =>
    recordAgentFeedback({
      kind,
      source: 'mcp',
      category,
      message: `a ${category} report`,
      agentName: `agent-${kind}-${category}`,
    })
  for (const category of ['idea', 'improvement', 'praise', 'other'] as const) await report('feedback', category)
  for (const category of ['bug', 'tool_error', 'confusing', 'missing_capability', 'other'] as const)
    await report('issue', category)
  expect(sent.map((s) => [s.kind, s.sentiment])).toEqual([
    ['idea', 'neutral'],
    ['improvement', 'neutral'],
    ['praise', 'positive'],
    ['other', 'neutral'],
    ['bug', 'negative'],
    ['tool_error', 'negative'],
    ['confusing', 'negative'],
    ['missing_capability', 'negative'],
    ['other', 'negative'],
  ])
})
