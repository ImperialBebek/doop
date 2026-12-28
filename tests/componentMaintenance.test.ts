import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { expect, it } from 'vitest'
import { actors } from '../server/canvas/actor/actorClient.ts'
import { componentRow } from '../server/db/contentRows.ts'
import type { Db } from '../server/db/index.ts'
import * as schema from '../server/db/schema.ts'
import { maintainServerFrame, maintenanceDefinitions } from '../server/db/writes/componentMaintenance.ts'
import { auditFrame, checkConversion, validBackup } from '../shared/componentMaintenance.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import { migratedPglite } from './support/pgliteSnapshot.ts'

const def = {
  ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
  rev: 1,
  template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
  props: [{ name: 'label', type: 'text' as const }],
}
const source = '<!--🦀--><doop-use component="cbutton001" id="abc123"></doop-use>'
const original = wakingHtml(source, [def], 'frame')
const frame = {
  id: 'frame',
  canvasId: 'canvas',
  name: 'Page',
  x: 0,
  y: 0,
  width: 100,
  height: 120,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
  html: original,
}
function backupFor(owner: 'actor' | 'server', canvasId = frame.canvasId) {
  const result = auditFrame(owner, { ...frame, canvasId }, [def], 3)
  if (result.kind !== 'convert') throw new Error(JSON.stringify(result))
  return JSON.parse(JSON.stringify(result.backup)) as typeof result.backup
}

it('ties the backup to the exact original, frame, revision and owning writer', () => {
  const backup = backupFor('server')
  expect(validBackup(backup)).toBe(true)
  for (const field of [
    { owner: 'actor' as const },
    { frameId: 'f' },
    { canvasId: 'x' },
    { original: original + '!' },
    { version: 2 },
    { convertedVersion: 5 },
    { format: 2 as const },
  ]) {
    expect(validBackup({ ...backup, ...field } as typeof backup)).toBe(false)
  }
  expect(checkConversion('actor', frame, [def], backup, 'apply')).toBe('invalid')
  expect(checkConversion('server', { ...frame, html: original + '!' }, [def], backup, 'apply')).toBe('conflict')
  expect(checkConversion('server', frame, [{ ...def, rev: 2 }], backup, 'apply')).toBe('conflict')
  expect(checkConversion('server', { ...frame, updatedAt: 2 }, [def], backup, 'apply')).toBe('conflict')
  expect(checkConversion('server', { ...frame, html: source, updatedAt: 4 }, [def], backup, 'restore')).toBe('conflict')
  expect(checkConversion('server', { ...frame, html: source + '!', updatedAt: 3 }, [def], backup, 'restore')).toBe(
    'conflict',
  )
})

it('conditionally converts a server row, resumes after restart and restores the exact backup with a fresh version', async () => {
  let client = await migratedPglite()
  const database = () => drizzle(client, { schema }) as unknown as Db
  try {
    const db = database()
    await db.insert(schema.canvases).values({ id: frame.canvasId, name: 'Page', createdAt: 1, updatedAt: 1 })
    await db.insert(schema.frames).values(frame)
    await db.insert(schema.components).values(componentRow(frame.canvasId, def))
    const backup = backupFor('server')
    expect(await maintainServerFrame(db, backup, 'apply')).toBe('applied')
    const snapshot = await client.dumpDataDir('none')
    await client.close()
    client = new PGlite({ loadDataDir: snapshot })
    await client.waitReady
    const reopened = database()
    expect(await maintainServerFrame(reopened, backup, 'apply')).toBe('already-applied')
    const [live] = await reopened.select().from(schema.frames)
    expect(live).toMatchObject({ ...frame, html: source, updatedAt: 3, outlineAt: 3, htmlLength: source.length })
    /* what the frame uses is filed with the conversion */
    const refs = () => reopened.select().from(schema.componentRefs)
    expect(await refs()).toEqual([{ frameId: frame.id, componentId: def.id, placed: 1 }])
    expect(auditFrame('server', live!, await maintenanceDefinitions(reopened, frame.canvasId))).toEqual({
      kind: 'unchanged',
    })
    expect(await maintainServerFrame(reopened, backup, 'restore')).toBe('restored')
    expect(await maintainServerFrame(reopened, backup, 'restore')).toBe('already-restored')
    expect(await maintainServerFrame(reopened, backup, 'apply')).toBe('conflict')
    expect((await reopened.select().from(schema.frames))[0]).toMatchObject({ ...frame, updatedAt: 4, outlineAt: 4 })
    expect(await refs()).toEqual([{ frameId: frame.id, componentId: def.id, placed: 1 }])
    await reopened.update(schema.canvases).set({ frameStore: 'actor' })
    const fresh = auditFrame('server', { ...frame, updatedAt: 4 }, [def], 5)
    if (fresh.kind !== 'convert') throw new Error(fresh.kind)
    expect(await maintainServerFrame(reopened, fresh.backup, 'apply')).toBe('conflict')
  } finally {
    await client.close()
  }
})

it.skipIf(!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL)(
  'uses the actor’s stored definition, refuses open streams, and restores authored bytes',
  async () => {
    const canvasId = 'conversion-' + crypto.randomUUID()
    const actor = actors.CanvasActor.get(canvasId)
    const backup = backupFor('actor', canvasId)
    const { history: _history, ...definition } = def
    const row = { ...frame, canvasId }
    try {
      await actor.seed(
        {
          frames: [row],
          components: [{ id: def.id, rev: def.rev, updatedAt: def.updatedAt, def: definition }],
          tokens: [],
          revisions: [],
          settings: {},
        },
        { seedId: canvasId, done: true },
      )
      expect(await actor.maintainComponentFrame(backup, 'apply')).toBe('applied')
      expect(await actor.maintainComponentFrame(backup, 'apply')).toBe('already-applied')
      expect(await actor.frame(frame.id)).toMatchObject({ ...row, html: source, updatedAt: 3 })
      expect((await actor.renderedFrames([frame.id])).frames[0]?.html).toBe(original)
      expect(await actor.maintainComponentFrame(backup, 'restore')).toBe('restored')
      expect(await actor.maintainComponentFrame(backup, 'restore')).toBe('already-restored')
      expect(await actor.frame(frame.id)).toMatchObject({ ...row, updatedAt: 4 })
      await actor.run(
        { type: 'append-frame-html', frameId: row.id, actor: { name: 'Ada' }, start: true, chunk: '<main>' },
        { leanFrames: true, compactFrames: true, fonts: [], pages: ['first'] },
        { requestId: 'begin' },
      )
      expect(await actor.maintainComponentFrame(backup, 'apply')).toBe('busy')
    } finally {
      await actor.destroy()
    }
  },
)
