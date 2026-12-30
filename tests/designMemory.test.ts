import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as actions from '../server/canvas/actions.ts'
import { store } from '../server/canvas/store.ts'
import { db } from '../server/db/index.ts'
import * as persist from '../server/db/persist.ts'
import { transaction } from '../server/db/writes/journal.ts'
import { NotSaved } from '../server/db/writes/notSaved.ts'
import type { ServerMessage } from '../shared/types.ts'

/* Decisions against an embedded Postgres. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const claude = actions.resolveActor({ name: 'Claude', kind: 'agent' })
const room: ServerMessage[] = []
const told = () => room.map((message) => message.type).filter((type) => type.startsWith('decision'))
let canvasId: string

beforeEach(async () => {
  actions.wire(
    (id, message) => id === canvasId && room.push(message),
    () => {},
  )
  canvasId = (await transaction(async () => store.createCanvas('Memory'))).id
  room.length = 0
})
afterEach(() => vi.restoreAllMocks())

async function decide(text: string): Promise<string> {
  const decision = await transaction(() => actions.recordChatDecision(canvasId, text, claude))
  if (!decision || decision === 'disabled') throw new Error(`not recorded: ${text}`)
  return decision.id
}
const texts = async () => (await persist.readDecisions(canvasId)).map((decision) => decision.text)

it('records a decision once, and forgets it when it is deleted', async () => {
  const id = await decide('Keep corners  round')
  expect(await actions.recordChatDecision(canvasId, 'Keep corners round', claude)).toBeNull()
  expect(await persist.readDecisions(canvasId)).toMatchObject([
    { id, text: 'Keep corners round', source: 'chat', from: 'Claude', agentName: 'Claude' },
  ])
  expect(await actions.deleteDecision('another-canvas', id)).toBe(false)
  expect(await actions.deleteDecision(canvasId, id)).toBe(true)
  expect(await actions.deleteDecision(canvasId, id)).toBe(false)
  expect(await texts()).toEqual([])
  expect(told()).toEqual(['decision', 'decision:deleted'])
})

it('tells nobody of a deletion that Postgres did not take', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const id = await decide('Round')
  vi.spyOn(db, 'delete').mockImplementationOnce(() => {
    throw new Error('database unavailable')
  })
  await expect(actions.deleteDecision(canvasId, id)).rejects.toThrow(NotSaved)
  expect(await texts()).toEqual(['Round'])
  expect(told()).toEqual(['decision'])
})
