import { expect, it } from 'vitest'
import type { HostActor } from '../server/canvas/actor/actorHost.ts'

const { noteActorCanvasOpened, pendingSeed, seedNewActorCanvas } =
  await import('../server/canvas/actor/actorCanvases.ts')
const { setHostActor } = await import('../server/canvas/actor/actorHost.ts')
const { appliedRevision, noteAppliedBaseline } = await import('../server/canvas/actor/actorWriters.ts')

/* How a new actor canvas's actor is seeded (server/canvas/actor/actorCanvases.ts): empty, and memory (empty)
   holds it as of the seed's revision; an opening waits for a seed on its way, and asks nothing
   otherwise. Against an actor played by the test. */

function played({ seeded = false, fails = false } = {}) {
  const state = { seeds: 0 }
  const actor = {
    seed: async () => {
      state.seeds++
      if (fails) throw new Error('the actor did not answer')
      return seeded ? { refused: 'not-empty', revision: 3 } : { revision: 1 }
    },
  } as unknown as HostActor
  setHostActor(() => actor)
  return state
}

it('seeds a new canvas’s actor empty, its baseline from the seed, and an opening waits for it', async () => {
  const actor = played()
  const seeding = seedNewActorCanvas('new-canvas')
  expect(pendingSeed('new-canvas')).toBe(seeding)
  await noteActorCanvasOpened('new-canvas')
  expect(actor.seeds).toBe(1)
  expect(appliedRevision('new-canvas')).toBe(1)
  expect(pendingSeed('new-canvas')).toBeUndefined()
})

it('takes the seed’s revision over an older one a re-read found while the seed was on its way', async () => {
  played()
  const seeding = seedNewActorCanvas('raced-canvas')
  /* its follower read the actor's index, still empty, before the seed was answered */
  noteAppliedBaseline('raced-canvas', 0)
  await seeding
  expect(appliedRevision('raced-canvas')).toBe(1)
})

it('opens any other canvas without asking its actor, and without a baseline', async () => {
  const actor = played()
  await noteActorCanvasOpened('known-canvas')
  expect(actor.seeds).toBe(0)
  expect(appliedRevision('known-canvas')).toBeUndefined()
})

it('takes a seed whose answer was lost before, without a baseline', async () => {
  const actor = played({ seeded: true })
  await seedNewActorCanvas('reseeded-canvas')
  expect(actor.seeds).toBe(1)
  expect(appliedRevision('reseeded-canvas')).toBeUndefined()
})

it('lets a new canvas whose seed failed be written all the same, without a baseline', async () => {
  played({ fails: true })
  await expect(seedNewActorCanvas('unseeded-canvas')).rejects.toThrow(/did not answer/)
  expect(pendingSeed('unseeded-canvas')).toBeUndefined()
  expect(appliedRevision('unseeded-canvas')).toBeUndefined()
})
