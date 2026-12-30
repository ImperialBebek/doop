import { beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { db } from '../server/db/index.ts'
import * as t from '../server/db/schema.ts'
import {
  resumeActorRevocations,
  revokeActorAccess,
  revokeAllActorAccess,
  setActorCanvas,
} from '../server/canvas/actor/actorFrames.ts'
import { setLinkAccess } from '../server/canvas/canvasSharing.ts'
import { store } from '../server/canvas/store.ts'
import { recordActorVisitor, revokeActorVisits } from '../server/workspaces/accessReads.ts'
import { confirmActorRevocation } from '../server/db/writes/canvasRow.ts'
import { user } from '../server/db/authSchema.ts'
import { addMember, removeMember } from '../server/workspaces/workspaceMembers.ts'

/**
 * A revocation reaches an actor canvas the server holds nothing of in memory: whether a canvas is
 * on an actor is read from its row, so an access change on a canvas out of memory still closes the
 * sockets on its actor.
 */

vi.mock('../server/env.ts', () => ({ env: { DURABLE_ACTORS_CONTROL_PLANE_URL: 'http://localhost' } }))
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

/* the actors asked to revoke, by canvas id */
const revoked = vi.hoisted(() => [] as string[])
vi.mock('../server/canvas/actor/actorClient.ts', () => ({
  actors: {
    CanvasActor: {
      get: (canvasId: string) => ({ revokeAccess: async () => void revoked.push(canvasId) }),
    },
  },
}))

beforeAll(async () => {
  await db.insert(t.canvases).values([
    { id: 'on-actor', name: 'On an actor', frameStore: 'actor', linkAccess: 'edit', createdAt: 1, updatedAt: 1 },
    { id: 'in-postgres', name: 'In Postgres', createdAt: 1, updatedAt: 1 },
  ])
}, 30_000)

describe('revoking actor access by canvas id', () => {
  it('retains one grant through account deletion and queues its revocation before clearing it', async () => {
    const visitor = { id: 'visitor', name: 'Visitor', email: 'visitor@example.com' }
    const record = () => recordActorVisitor(visitor.id, 'on-actor')
    await db.insert(user).values(visitor)
    expect(await record()).toBe(true)
    expect(await record()).toBe(true)
    await db.update(user).set({ banned: true }).where(eq(user.id, visitor.id))
    expect(await record()).toBe(false)
    await db.delete(user).where(eq(user.id, visitor.id))
    expect(await record()).toBe(false)
    expect(await db.select().from(t.actorTicketHolders)).toEqual([{ userId: visitor.id, canvasId: 'on-actor' }])
    const grants = await revokeActorVisits(visitor.id)
    expect(grants).toEqual([{ id: 'on-actor', token: expect.any(String) }])
    expect(await db.select().from(t.actorTicketHolders)).toEqual([])
    const [canvas] = await db.select().from(t.canvases).where(eq(t.canvases.id, 'on-actor'))
    expect(canvas?.pendingActorRevoke).toBe(grants[0]!.token)
    await confirmActorRevocation('on-actor', grants[0]!.token!)
  })

  it('starts on known actors immediately, before the lookup for the rest finishes', async () => {
    revoked.length = 0
    setActorCanvas('known', true)
    try {
      revokeActorAccess('known', 'on-actor')
      expect(revoked).toEqual(['known'])
      await vi.waitFor(() => expect(revoked).toEqual(['known', 'on-actor']))
    } finally {
      setActorCanvas('known', false)
    }
  })

  it('revokes a committed access change even if the canvas leaves memory during the write', async () => {
    revoked.length = 0
    const id = 'on-actor'
    store.init([
      { id, name: 'On an actor', frameStore: 'actor', linkAccess: 'edit', frames: [], createdAt: 1, updatedAt: 1 },
    ])
    const write = setLinkAccess(id, 'none')
    store.canvases.delete(id)
    expect(await write).toBeUndefined()
    await vi.waitFor(async () => {
      expect(revoked).toEqual([id])
      const [row] = await db.select().from(t.canvases).where(eq(t.canvases.id, id))
      expect(row).toMatchObject({ linkAccess: null, pendingActorRevoke: null })
    })
  })

  it('reaches an actor canvas that is not in memory, and no other canvas', async () => {
    revoked.length = 0
    revokeActorAccess('on-actor', 'in-postgres')
    await vi.waitFor(() => expect(revoked).toEqual(['on-actor']))
  })

  it('lists every actor canvas from the rows when it revokes them all', async () => {
    revoked.length = 0
    revokeAllActorAccess()
    await vi.waitFor(() => expect(revoked).toEqual(['on-actor']))
  })

  it('resumes a removal after a restart and ignores confirmation of an older removal', async () => {
    const pending = async () => {
      const [row] = await db.select().from(t.canvases).where(eq(t.canvases.id, 'on-actor'))
      return row!.pendingActorRevoke
    }
    await db.insert(t.workspaces).values({ id: 'team', name: 'Team', ownerId: 'ada', createdAt: 1, updatedAt: 1 })
    for (const person of ['one', 'two']) await addMember('team', person, 'member', 'ada')
    await db.update(t.canvases).set({ workspaceId: 'team' })
    await db
      .insert(t.canvases)
      .values({ id: 'personal', name: 'Personal', frameStore: 'actor', createdAt: 1, updatedAt: 1 })
    await removeMember('team', 'one')
    const first = await pending()
    expect(first).toBeTruthy()
    await removeMember('team', 'two')
    const second = await pending()
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
    await confirmActorRevocation('on-actor', first!)
    expect(await pending()).toBe(second)

    revoked.length = 0
    resumeActorRevocations()
    await vi.waitFor(async () => expect(await pending()).toBeNull())
    expect(revoked).toEqual(['on-actor'])
  })
})
