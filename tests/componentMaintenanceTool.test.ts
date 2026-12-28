import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PGlite } from '@electric-sql/pglite'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { expect, it } from 'vitest'
import { actors } from '../server/canvas/actor/actorClient.ts'
import { checkAllCanvases, runMaintenance, type Operation } from '../scripts/component-maintenance.ts'
import type { Db } from '../server/db/index.ts'
import * as schema from '../server/db/schema.ts'
import { migratedPglite } from './support/pgliteSnapshot.ts'

async function fixture(owner: 'actor' | 'server') {
  const client = await migratedPglite()
  const db = drizzle(client, { schema }) as unknown as Db
  const canvasId = 'audit-' + crypto.randomUUID()
  const actor = owner === 'actor' ? actors.CanvasActor.get(canvasId) : undefined
  await db
    .insert(schema.canvases)
    .values({ id: canvasId, createdAt: 1, updatedAt: 1, name: 'Audit', frameStore: actor ? 'actor' : null })
  const dir = await mkdtemp(join(tmpdir(), 'doop-backup-'))
  const directory = join(dir, 'backup')
  const rows = ['abcdef', '123456', 'foo123'].map((id, i) => ({
    canvasId,
    id,
    name: id,
    x: 0,
    y: 0,
    width: 123,
    height: 222,
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Ada',
    html:
      i === 2
        ? '<p>Plain</p>'
        : '<p data-doop-instance="missing" data-doop-id="' + id + '">Personal content ' + id + '</p>',
  }))
  if (actor)
    await actor.seed(
      { frames: rows, components: [], tokens: [], revisions: [], settings: {} },
      { seedId: canvasId, done: true },
    )
  else await db.insert(schema.frames).values(rows)
  async function read() {
    const all = actor
      ? await actor.frames(rows.map((row) => row.id))
      : await db.select().from(schema.frames).where(eq(schema.frames.canvasId, canvasId))
    return all.map(({ id, html, updatedAt }) => ({ id, html, updatedAt })).sort((a, b) => a.id.localeCompare(b.id))
  }
  const reports: Record<string, unknown>[] = []
  const run = (operation: Operation, offset = 0, limit = 100) =>
    runMaintenance(db, { operation, canvasId, directory, offset, limit }, (line) => {
      reports.push(line)
    })
  return {
    directory,
    db,
    canvasId,
    read,
    run,
    reports,
    dump: () => client.dumpDataDir('none'),
    async close() {
      if (actor) await actor.destroy()
      await client.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
for (const owner of ['server', 'actor'] as const) {
  it.skipIf(owner === 'actor' && !process.env.DURABLE_ACTORS_CONTROL_PLANE_URL)(
    owner + ' rehearses an archive and resumes bounded conversion and rollback',
    async () => {
      const test = await fixture(owner)
      try {
        const before = await test.read()
        const check = () =>
          checkAllCanvases(test.db, (line) => {
            test.reports.push(line)
          })
        const initial = await check()
        expect(initial).toMatchObject({ canvases: 1, [owner]: 1, frames: 3, changed: 2, repairs: 0, detached: 2 })
        expect(test.reports).toContainEqual(expect.objectContaining({ kind: 'convert', canvasId: test.canvasId }))
        expect(await test.read()).toEqual(before)
        expect(await test.run('dry-run')).toMatchObject({
          frames: 3,
          changed: 2,
          unchanged: 1,
          detached: 2,
          repairs: 0,
        })
        await expect(stat(test.directory)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(await test.run('backup')).toMatchObject({ frames: 3, changed: 2, detached: 2 })
        await expect(test.run('backup')).rejects.toMatchObject({ code: 'EEXIST' })
        expect((await stat(test.directory)).mode & 0o077).toBe(0)
        expect(await test.run('verify')).toMatchObject({ completed: 2, conflicts: 0 })
        expect(await test.read()).toEqual(before)
        expect(await test.run('apply', 0, 1)).toMatchObject({ completed: 1, nextOffset: 1 })
        expect(await test.run('apply', 0, 1)).toMatchObject({ completed: 1, nextOffset: 1 })
        expect(test.reports.at(-1)?.result).toBe('already-applied')
        expect(await test.run('verify')).toMatchObject({ completed: 2, conflicts: 0 })
        expect(await test.run('apply', 1, 1)).toEqual({
          canvasId: test.canvasId,
          owner,
          completed: 1,
          conflicts: 0,
          repairs: 0,
        })
        expect(await test.run('dry-run')).toMatchObject({ changed: 0, unchanged: 3, repairs: 0 })
        const clean = await check()
        expect(clean).toMatchObject({ canvases: 1, frames: 3, unchanged: 3, changed: 0, repairs: 0 })
        expect(clean.inventory).not.toBe(initial.inventory)
        expect(await check()).toEqual(clean)
        if (owner === 'actor') {
          await test.db
            .insert(schema.canvases)
            .values({ id: 'server-empty', name: 'Other', createdAt: 1, updatedAt: 1 })
          expect(await check()).toMatchObject({ canvases: 2, actor: 1, server: 1, frames: 3, changed: 0, repairs: 0 })
        }
        expect(await test.run('restore')).toMatchObject({ completed: 2, conflicts: 0 })
        expect(await test.run('restore')).toMatchObject({ completed: 2, conflicts: 0 })
        expect((await test.read()).map((row) => row.html)).toEqual(before.map((row) => row.html))
        expect(await test.run('apply')).toMatchObject({ completed: 0, conflicts: 2 })
        expect(JSON.stringify(test.reports)).not.toContain('Personal content')
      } finally {
        await test.close()
      }
    },
  )
}
it('rejects a corrupt archive before writing and skips an intervening user change', async () => {
  const test = await fixture('server')
  try {
    const before = await test.read()
    await test.run('backup')
    const file = join(
      test.directory,
      (await readdir(test.directory)).find((name) => name !== 'manifest.json')!,
    )
    const original = await readFile(file, 'utf8')
    await writeFile(file, original.replace('Personal content', 'BAD'))
    await expect(test.run('apply')).rejects.toThrow('Invalid backup')
    expect(await test.read()).toEqual(before)
    await writeFile(file, original)
    await test.db.update(schema.frames).set({ html: 'Later', updatedAt: 2 }).where(eq(schema.frames.id, 'abcdef'))
    expect(await test.run('verify')).toMatchObject({ completed: 1, conflicts: 1 })
    expect(await test.run('apply')).toMatchObject({ completed: 1, conflicts: 1 })
    expect((await test.read()).find((row) => row.id === 'abcdef')).toMatchObject({ html: 'Later', updatedAt: 2 })
  } finally {
    await test.close()
  }
})

it('runs the Node CLI with only the documented production settings against an isolated on-disk database', async () => {
  const test = await fixture('server')
  try {
    const path = test.directory
    const pg = new PGlite(path, { loadDataDir: await test.dump() })
    await pg.waitReady
    await pg.close()
    const run = (...args: string[]) =>
      promisify(execFile)('node', ['scripts/convert-components.ts', ...args, '--pglite', path], {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          BETTER_AUTH_SECRET: crypto.randomUUID(),
          BETTER_AUTH_URL: 'https://audit.example.test',
        },
      })
    const check = await run('check-all').then(
      () => {
        throw new Error('Expected unconverted frames')
      },
      (error: { code: number; stdout: string }) => error,
    )
    expect(check.code).toBe(2)
    expect(JSON.parse(check.stdout.trim().split('\n').at(-1)!)).toMatchObject({
      operation: 'check-all',
      canvases: 1,
      frames: 3,
      changed: 2,
      repairs: 0,
    })
    expect(check.stdout).not.toContain('Personal content')
    for (const flag of [['--canvas', test.canvasId], ['--directory', path], ['--writers-stopped']])
      await expect(run('check-all', ...flag)).rejects.toThrow('Usage:')
    const { stdout } = await run('dry-run', '--canvas', test.canvasId)
    expect(JSON.parse(stdout.trim().split('\n').at(-1)!)).toMatchObject({
      operation: 'dry-run',
      canvasId: test.canvasId,
      frames: 3,
      changed: 2,
      repairs: 0,
    })
  } finally {
    await test.close()
  }
}, 30000)

it('includes dormant canvases over catalogue page boundaries and refuses an empty database', async () => {
  const test = await fixture('server')
  try {
    const rows = Array.from({ length: 101 }, (_, i) => ({
      id: 'empty-' + i,
      name: 'Dormant',
      createdAt: 1,
      updatedAt: 1,
    }))
    await test.db.insert(schema.canvases).values(rows)
    await test.db
      .update(schema.frames)
      .set({ html: '<doop-use component="missing" id="abc123"></doop-use>' })
      .where(eq(schema.frames.id, 'foo123'))
    const audit = () =>
      checkAllCanvases(test.db, (line) => {
        test.reports.push(line)
      })
    expect(await audit()).toMatchObject({ canvases: 102, server: 102, actor: 0, frames: 3, changed: 2, repairs: 1 })
    const ids = test.reports.filter((line) => line.kind === 'canvas').map((line) => line.canvasId)
    expect(ids).toHaveLength(102)
    expect(new Set(ids)).toEqual(new Set([test.canvasId, ...rows.map((row) => row.id)]))
    await test.db.delete(schema.frames)
    await test.db.delete(schema.canvases)
    await expect(audit()).rejects.toThrow('No canvases')
  } finally {
    await test.close()
  }
})

it.skipIf(!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL)(
  'refuses to certify a missing actor as an empty canvas',
  async () => {
    const test = await fixture('server')
    const id = 'unseeded-' + crypto.randomUUID()
    try {
      await test.db
        .insert(schema.canvases)
        .values({ id, createdAt: 1, updatedAt: 1, name: 'Missing', frameStore: 'actor' })
      await expect(checkAllCanvases(test.db, () => {})).rejects.toThrow('Unseeded actor')
    } finally {
      await actors.CanvasActor.get(id).destroy()
      await test.close()
    }
  },
)

it('withholds the final inventory if ownership changes after a canvas report', async () => {
  const test = await fixture('server')
  try {
    const check = checkAllCanvases(test.db, async (line) => {
      if (line.kind !== 'canvas') return
      await test.db.update(schema.canvases).set({ frameStore: 'actor' }).where(eq(schema.canvases.id, test.canvasId))
    })
    await expect(check).rejects.toThrow('Canvas catalogue changed during audit')
  } finally {
    await test.close()
  }
})

it.skipIf(!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL)(
  'withholds the final inventory if an actor advances during a dry run',
  async () => {
    const test = await fixture('actor')
    try {
      await test.run('backup')
      let changed = false
      const check = checkAllCanvases(test.db, async (line) => {
        if (line.kind !== 'convert' || changed) return
        changed = true
        // Commit a real write between the two revision reads. The audit
        // must fail even if every frame it reads next is unchanged.
        expect(await test.run('apply', 0, 1)).toMatchObject({ completed: 1, conflicts: 0 })
      })
      await expect(check).rejects.toThrow('Canvas changed during audit')
      expect(changed).toBe(true)
    } finally {
      await test.close()
    }
  },
)
