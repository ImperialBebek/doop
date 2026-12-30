import { eq } from 'drizzle-orm'
import { beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { blankComponent } from '../shared/framePipeline.ts'
import type { ComponentDef } from '../shared/components.ts'
import type { Canvas } from '../shared/types.ts'

/* The rows an actor canvas's components have in Postgres (server/canvas/actor/actorComponentRows.ts): how they follow
   the actor, and a workspace's list of its libraries, which is read from them. Real rows, and actors that are
   played: each answers the components it was given. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})
const actors = vi.hoisted(() => ({ held: new Map<string, unknown[]>(), asked: [] as string[] }))
vi.mock('../server/canvas/actor/actorClient.ts', () => {
  const heldBy = (canvasId: string) => (actors.held.get(canvasId) ?? []) as ComponentDef[]
  const get = (canvasId: string) => ({
    content: async () => {
      actors.asked.push(canvasId)
      if (canvasId === 'away') throw new Error('away')
      const components = heldBy(canvasId).map(({ id, rev, updatedAt }) => ({ id, rev, updatedAt, length: 1 }))
      return { type: 'canvas-content', revision: 1, components, revisions: [], tokens: [], settings: {} }
    },
    componentsOf: async (ids: string[]) =>
      heldBy(canvasId)
        .filter((def) => ids.includes(def.id))
        .map(({ history: _history, ...def }) => ({ id: def.id, rev: def.rev, updatedAt: def.updatedAt, def })),
  })
  return { actors: { CanvasActor: { get } } }
})

const { db } = await import('../server/db/index.ts')
const t = await import('../server/db/schema.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const { fillActorComponentRows } = await import('../server/canvas/actor/actorComponentRows.ts')
const { librariesOfWorkspace } = await import('../server/canvas/components/workspaceLibraries.ts')
const { componentRow } = await import('../server/db/contentRows.ts')
const { insertCopiedComponents } = await import('../server/db/writes/componentRows.ts')

const component = (id: string, more: Partial<ComponentDef> = {}): ComponentDef => ({
  ...blankComponent(() => id, { name: id, by: 'Ada', now: 1 }),
  template: `<b data-doop-part="root">${id}</b>`,
  css: '.b { color: red }',
  rev: 1,
  ...more,
})
const link = (componentId: string, rev: number, more: Partial<ComponentDef> = {}) =>
  component(componentId, { source: { canvasId: 'kit', componentId, rev, library: true }, ...more })
const deleted = { status: 'deleted', deletedAt: 5, deletedBy: 'Ada' } as const

const canvas = (id: string, more: Partial<typeof t.canvases.$inferInsert> = {}) => ({
  id,
  name: id,
  ownerId: 'ada',
  workspaceId: 'team',
  frameStore: 'actor',
  createdAt: 1,
  updatedAt: 1,
  ...more,
})
const published = (canvasId: string, id: string, rev: number) => ({
  ...{ canvasId, id, name: id, description: '', template: '<b></b>', css: '', rawCss: '', head: [], props: [] },
  ...{ slots: [], rev, publishedAt: rev * 10, publishedBy: 'Ada' },
})
const rowsOf = (canvasId: string) =>
  db.select().from(t.components).where(eq(t.components.canvasId, canvasId)).orderBy(t.components.id)
const listed = () => librariesOfWorkspace('team', 'ada')

beforeAll(async () => {
  const workspace = (id: string) => ({ id, name: id, ownerId: 'ada', createdAt: 1, updatedAt: 1 })
  await db.insert(t.workspaces).values([workspace('team'), workspace('no-library')])
  await db
    .insert(t.workspaceMembers)
    .values({ workspaceId: 'team', userId: 'ada', role: 'admin', addedBy: 'ada', addedAt: 1 })
}, 30_000)

beforeEach(async () => {
  store.evictIdle(-1)
  await db.delete(t.canvases)
  await db.delete(t.components)
  await db.delete(t.libraryComponents)
  actors.held.clear()
  actors.asked.length = 0
})

/** A library on an actor: a Button it published at 3, and a Tag it has deleted since. */
async function kit() {
  await db.insert(t.canvases).values(canvas('kit', { name: 'Kit' }))
  await db.insert(t.libraryComponents).values([published('kit', 'button', 3), published('kit', 'tag', 2)])
  actors.held.set('kit', [component('button', { rev: 3 }), component('tag', { rev: 2, ...deleted })])
}

it('files what the actor committed unheard when the canvas is next read, a deletion too', async () => {
  await db.insert(t.canvases).values(canvas('landing'))
  const before = [component('button'), component('tag'), component('card')]
  await db.insert(t.components).values(before.map((def) => componentRow('landing', def)))
  actors.held.set('landing', [
    component('button'),
    component('tag', deleted),
    component('card', { rev: 2 }),
    link('chip', 4),
  ])

  await store.open('landing')
  await persist.pendingComponentWrites('landing')

  /* memory has them whole, from the actor */
  expect(store.getComponents('landing').every((def) => def.template && def.css)).toBe(true)
  const rows = await rowsOf('landing')
  expect(rows.map(({ id, rev, status, source }) => [id, rev, status, source?.rev])).toEqual([
    ['button', 1, 'active', undefined],
    ['card', 2, 'active', undefined],
    ['chip', 1, 'active', 4],
    ['tag', 1, 'deleted', undefined],
  ])
  for (const id of ['card', 'chip', 'tag'])
    expect(rows.find((row) => row.id === id)).toMatchObject({ template: '', css: '', rawCss: '', head: [], props: [] })
})

it('writes nothing when the rows say what the actor holds', async () => {
  await db.insert(t.canvases).values(canvas('landing'))
  actors.held.set('landing', [component('button'), component('tag', deleted)])
  await store.open('landing')
  await persist.pendingComponentWrites('landing')
  store.evictIdle(-1)
  expect(store.canvasIfLoaded('landing')).toBeUndefined()

  await store.open('landing')
  expect(persist.componentWritePending('landing')).toBe(false)
})

it('fills the canvases from before these rows, where there is a library, without loading one', async () => {
  await kit()
  await db
    .insert(t.canvases)
    .values([
      canvas('landing'),
      canvas('away'),
      canvas('empty'),
      canvas('elsewhere', { workspaceId: 'no-library' }),
      canvas('personal', { workspaceId: null }),
      canvas('plain', { frameStore: null }),
      canvas('filed'),
    ])
  await db.insert(t.components).values(componentRow('filed', component('card', { rev: 9 })))
  actors.held.set('landing', [link('button', 1)])
  const failed = vi.spyOn(console, 'error').mockImplementation(() => {})

  expect(await fillActorComponentRows()).toEqual({ filled: 2, failed: 1 })
  expect(failed).toHaveBeenCalledTimes(1)
  failed.mockRestore()

  expect(actors.asked.sort()).toEqual(['away', 'empty', 'kit', 'landing'])
  expect((await rowsOf('landing')).map(({ id, template }) => [id, template])).toEqual([['button', '']])
  expect((await rowsOf('kit')).map(({ id, status }) => [id, status])).toEqual([
    ['button', 'active'],
    ['tag', 'deleted'],
  ])
  expect((await rowsOf('filed')).map(({ rev }) => rev)).toEqual([9])
  expect(store.canvases.size).toBe(0)
})

it('counts who uses a library and who is behind, on both kinds of canvas, from rows alone', async () => {
  await kit()
  await db
    .insert(t.canvases)
    .values([
      canvas('current'),
      canvas('behind'),
      canvas('dropped'),
      canvas('plain-behind', { frameStore: null }),
      canvas('moved-out', { workspaceId: null }),
    ])
  await db.insert(t.components).values(componentRow('plain-behind', link('button', 2)))
  actors.held.set('current', [link('button', 3)])
  actors.held.set('behind', [link('button', 1), link('tag', 1)])
  /* a deleted link still uses the library, and waits for nothing */
  actors.held.set('dropped', [link('button', 1, deleted)])
  actors.held.set('moved-out', [link('button', 1)])
  await fillActorComponentRows()
  actors.asked.length = 0

  expect(await listed()).toEqual([{ id: 'kit', name: 'Kit', components: 1, publishedAt: 30, usedBy: 4, behind: 2 }])
  expect(actors.asked).toEqual([])
  expect(store.canvases.size).toBe(0)

  /* a component on its way to its row when the list is asked for */
  persist.saveComponent('plain-behind', link('button', 3), true)
  expect(await listed()).toMatchObject([{ usedBy: 4, behind: 1 }])
})

it('counts nobody outside a private folder as behind, and hides its library from them', async () => {
  await kit()
  const folder = { workspaceId: 'team', createdBy: 'ada', createdAt: 1, updatedAt: 1 }
  await db.insert(t.folders).values({ id: 'private', name: 'Private', access: 'none', ...folder })
  await db.insert(t.folders).values({ id: 'inner', name: 'Inner', access: 'edit', parentId: 'private', ...folder })
  await db.update(t.canvases).set({ folderId: 'private' }).where(eq(t.canvases.id, 'kit'))
  await db.insert(t.canvases).values([canvas('inside', { folderId: 'inner' }), canvas('outside')])
  actors.held.set('inside', [link('button', 1)])
  actors.held.set('outside', [link('button', 1)])
  await fillActorComponentRows()

  expect(await listed()).toMatchObject([{ id: 'kit', usedBy: 2, behind: 1 }])
  expect(await librariesOfWorkspace('team', 'stranger')).toEqual([])
})

it('files more components than one statement can take, since deleted ones stay and have no limit', async () => {
  await kit()
  const many = Array.from({ length: 3000 }, (_, n) => component(`c${n}`, deleted))
  await db.insert(t.canvases).values([canvas('landing'), canvas('copy', { frameStore: null })])
  actors.held.set('landing', many)
  expect(await fillActorComponentRows()).toEqual({ filled: 2, failed: 0 })
  expect(await db.$count(t.components, eq(t.components.canvasId, 'landing'))).toBe(3000)

  /* and the copy of a canvas kept in Postgres */
  await db.transaction((tx) => insertCopiedComponents(tx, { id: 'copy', components: many } as Canvas))
  expect(await db.$count(t.components, eq(t.components.canvasId, 'copy'))).toBe(3000)
})
