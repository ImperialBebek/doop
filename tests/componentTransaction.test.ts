import { sql, eq } from 'drizzle-orm'
import { afterEach, expect, it, vi } from 'vitest'
import { restingHtml } from '../shared/frameRest.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { readStored } from '../shared/frameWake.ts'
import { setActorCanvas } from '../server/canvas/actor/actorCanvasRegistry.ts'
import { frameRow } from '../server/db/contentRows.ts'
import { db } from '../server/db/index.ts'
import { readCanvas, saveComponent, componentWritePending, pendingComponentWrites } from '../server/db/persist.ts'
import * as t from '../server/db/schema.ts'
import { queueComponentWrite } from '../server/db/writes/componentQueue.ts'
import { commitServerPropertyEdit, withStoredComponents } from '../server/db/writes/componentTransaction.ts'
import { stopRetryDelays } from '../server/db/writes/lifecycle.ts'

vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

const button = {
  ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
  rev: 1,
  template: '<button data-doop-part="root">Buy</button>',
}
const card = {
  ...blankComponent(() => 'ccard00001', { name: 'Card', by: 'Ada', now: 1 }),
  rev: 1,
  template: '<div data-doop-part="root"><doop-use data-doop-part="action" component="cbutton001"></doop-use></div>',
}
const source = '<doop-use component="ccard00001" id="abc123"></doop-use>'
const deps = (canvasId: string) => ({
  canvasId,
  frameId: canvasId + '-frame',
  baseVersion: 1,
  required: [button, card],
  isCurrent: () => true,
})

async function seed(canvasId: string, html = '<p>before</p>') {
  await db.insert(t.canvases).values({ id: canvasId, name: 'Page', createdAt: 1, updatedAt: 1 })
  const frame = {
    id: deps(canvasId).frameId,
    canvasId,
    name: 'Page',
    x: 0,
    y: 0,
    width: 320,
    height: 200,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
  }
  await db.insert(t.frames).values(frameRow(frame, html))
  return frame
}

afterEach(() => vi.restoreAllMocks())

it('keeps the previous frame and history after all retries fail, then saves both on recovery', async () => {
  const canvasId = 'failed'
  const frame = await seed(canvasId)
  await db.execute(
    sql`alter table components add constraint reject_button check (canvas_id <> 'failed' or id <> 'cbutton001')`,
  )
  vi.spyOn(console, 'error').mockImplementation(() => {})
  // Skip retry delays in this isolated test process, keeping all four attempts.
  stopRetryDelays()
  saveComponent(canvasId, card, true)
  saveComponent(canvasId, button, true)
  const save = () =>
    withStoredComponents(deps(canvasId), async (tx) => {
      await tx.update(t.frames).set({ html: source }).where(eq(t.frames.id, frame.id))
      await tx.insert(t.frameVersions).values({
        id: 'version',
        canvasId,
        frameId: frame.id,
        html: source,
        width: 320,
        height: 200,
        savedAt: 2,
        savedBy: 'Ada',
      })
      return frame.id
    })
  expect(await save()).toEqual({ kind: 'pending' })
  expect(componentWritePending(canvasId)).toBe(true)
  expect(await db.select().from(t.frames).where(eq(t.frames.id, frame.id))).toMatchObject([{ html: '<p>before</p>' }])
  expect(await db.select().from(t.frameVersions).where(eq(t.frameVersions.frameId, frame.id))).toEqual([])

  await db.execute(sql`alter table components drop constraint reject_button`)
  saveComponent(canvasId, button, true)
  expect(await save()).toEqual({ kind: 'committed', value: frame.id })
  expect(componentWritePending(canvasId)).toBe(false)
  const defs = (await readCanvas(canvasId))!.components!
  const [stored] = await db.select().from(t.frames).where(eq(t.frames.id, frame.id))
  const [version] = await db.select().from(t.frameVersions).where(eq(t.frameVersions.frameId, frame.id))
  for (const row of [stored, version]) {
    expect(row?.html).toBe(source)
    expect(readStored(row!.html, defs, 'cold read').html).toContain('>Buy</button>')
  }
})

it('requires the exact definition on this canvas even with the same revision', async () => {
  const canvasId = 'wrong'
  await seed(canvasId)
  saveComponent(canvasId, { ...button, template: '<b>Older</b>' }, true)
  saveComponent(canvasId, card, true)
  saveComponent('another', button, true)
  await pendingComponentWrites()
  const write = vi.fn(async () => {})
  expect(await withStoredComponents(deps(canvasId), write)).toEqual({ kind: 'pending' })
  expect(write).not.toHaveBeenCalled()
})

it('rechecks generation after the queue drains and refuses actor-owned writes', async () => {
  let current = true
  const canvasId = 'changed'
  await seed(canvasId)
  saveComponent(canvasId, button, true)
  saveComponent(canvasId, card, true)
  await pendingComponentWrites(canvasId)
  const write = vi.fn(async () => {})
  queueComponentWrite(canvasId, button.id, async () => {
    await Promise.resolve()
    current = false
  })
  expect(await withStoredComponents({ ...deps(canvasId), isCurrent: () => current }, write)).toEqual({
    kind: 'conflict',
  })
  setActorCanvas(canvasId, true)
  try {
    expect(await withStoredComponents(deps(canvasId), write)).toEqual({ kind: 'conflict' })
  } finally {
    setActorCanvas(canvasId, false)
  }
  expect(write).not.toHaveBeenCalled()
})

it('rolls back partial writes after a conflict or an error and propagates database errors', async () => {
  const canvasId = 'rollback'
  const frame = await seed(canvasId)
  saveComponent(canvasId, button, true)
  saveComponent(canvasId, card, true)
  let current = true
  const run = (fail: boolean) =>
    withStoredComponents({ ...deps(canvasId), isCurrent: () => current }, async (tx) => {
      await tx.insert(t.frameVersions).values({
        id: 'rolled-back',
        canvasId,
        frameId: frame.id,
        html: source,
        width: 320,
        height: 200,
        savedAt: 2,
        savedBy: 'Ada',
      })
      if (fail) throw new Error('failed writing the frame')
      current = false
    })
  await expect(run(true)).rejects.toThrow('failed writing the frame')
  expect(await run(false)).toEqual({ kind: 'conflict' })
  expect(await db.select().from(t.frameVersions).where(eq(t.frameVersions.id, 'rolled-back'))).toEqual([])
})

it('checks the locked database owner and version even with a stale memory snapshot', async () => {
  const canvasId = 'stale'
  await seed(canvasId)
  saveComponent(canvasId, button, true)
  saveComponent(canvasId, card, true)
  const write = vi.fn(async () => {})
  expect(await withStoredComponents({ ...deps(canvasId), baseVersion: 0 }, write)).toEqual({ kind: 'conflict' })
  await db.update(t.canvases).set({ frameStore: 'actor' }).where(eq(t.canvases.id, canvasId))
  expect(await withStoredComponents(deps(canvasId), write)).toEqual({ kind: 'conflict' })
  expect(write).not.toHaveBeenCalled()
})

it('does not wait for unrelated definitions or allow missing dependency manifests', async () => {
  const canvasId = 'unrelated'
  await seed(canvasId)
  saveComponent(canvasId, button, true)
  saveComponent(canvasId, card, true)
  let resume!: () => void
  const pending = new Promise<void>((resolve) => {
    resume = resolve
  })
  queueComponentWrite(canvasId, 'unrelated', () => pending)
  const write = vi.fn(async () => 'ok')
  try {
    for (const required of [
      [],
      [button, button],
      [{ ...button, template: '' }],
      [{ ...button, status: 'deleted' as const }],
    ]) {
      expect(await withStoredComponents({ ...deps(canvasId), required }, write)).toEqual({ kind: 'conflict' })
    }
    expect(write).not.toHaveBeenCalled()
    expect(await withStoredComponents(deps(canvasId), write)).toEqual({ kind: 'committed', value: 'ok' })
  } finally {
    resume()
    await pendingComponentWrites(canvasId)
  }
})

it('commits a prepared edit once and reopens the changed frame and its previous version', async () => {
  const canvasId = 'prepared'
  const editable = {
    ...button,
    template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
    props: [{ name: 'label', type: 'text' as const }],
  }
  // The card contains another button. Only its sibling is being edited.
  const components = [editable, card]
  const before = restingHtml(source + '<doop-use component="cbutton001" id="def456"></doop-use>', components)
  const frame = await seed(canvasId, before)
  const target = { canvasId, frameId: frame.id }
  const host = {
    ...target,
    version: frame.updatedAt,
    source: before,
    components,
    principal: 'ada',
    isCurrent: () => true,
  }
  const input = {
    ...target,
    type: 'set-component-property',
    requestId: 'server:' + Date.now() + ':request-1',
    baseVersion: frame.updatedAt,
    componentId: editable.id,
    revision: editable.rev,
    instanceId: 'def456',
    property: 'label',
    expected: { kind: 'inherit' },
    expectedValue: 'Buy',
    next: { kind: 'literal', value: 'Subscribe' },
  }
  const save = (request = input, snapshot = host) =>
    commitServerPropertyEdit(snapshot, request, async (tx, patch) => {
      await tx.update(t.frames).set({ html: patch.source, updatedAt: 2 }).where(eq(t.frames.id, frame.id))
      await tx.insert(t.frameVersions).values({
        ...target,
        id: 'before',
        html: before,
        width: frame.width,
        height: frame.height,
        savedAt: 2,
        savedBy: 'Ada',
      })
      return 2
    })
  expect(await save()).toEqual({ kind: 'pending' })
  saveComponent(canvasId, editable, true)
  expect(await save(input, { ...host, source: restingHtml('<h1>different</h1>' + before, components) })).toMatchObject({
    kind: 'conflict',
  })
  const replies = await Promise.all([save(), save()])
  expect(replies).toContainEqual({ kind: 'committed', version: 2, changed: true })
  expect(replies).toContainEqual({ kind: 'repeated', version: 2, changed: true })
  // The unchanged card can finish persisting separately. Both the current
  // frame and its historical version must still resolve it after reopening.
  saveComponent(canvasId, card, true)
  expect(await save({ ...input, baseVersion: 2 })).toMatchObject({ kind: 'conflict' })
  expect(await save(input, { ...host, principal: 'eve' })).toMatchObject({ kind: 'conflict' })
  const defs = (await readCanvas(canvasId))!.components!
  const [stored] = await db.select().from(t.frames).where(eq(t.frames.id, frame.id))
  const versions = await db.select().from(t.frameVersions).where(eq(t.frameVersions.frameId, frame.id))
  expect(versions).toHaveLength(1)
  expect(readStored(versions[0]!.html, defs, 'history').html.match(/>Buy</g)).toHaveLength(2)
  const current = { ...host, version: 2, source: restingHtml(stored!.html, defs) }
  expect(await save(input, current)).toEqual({ kind: 'repeated', version: 2, changed: true })
  const noop = { ...input, requestId: input.requestId + '-noop', expected: input.next, expectedValue: 'Subscribe' }
  expect(await save(noop, current)).toEqual({ kind: 'committed', version: 2, changed: false })
  expect(await save(noop, current)).toEqual({ kind: 'repeated', version: 2, changed: false })
  const rendered = readStored(stored!.html, defs, 'current').html
  expect(rendered).toContain('>Subscribe<')
  expect(rendered.match(/>Buy</g)).toHaveLength(1)
})
