import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Multiple workers can build the same snapshot. Only publish a complete dump by renaming it into place.

const MIGRATIONS = fileURLToPath(new URL('../../server/db/migrations', import.meta.url))
const PREFIX = 'doop-pglite-unit-'
const SWEEP_AFTER_MS = 24 * 60 * 60 * 1000

export async function migratedPglite(): Promise<PGlite> {
  const file = path.join(tmpdir(), `${PREFIX}${snapshotKey()}.tar`)
  const dump = readSnapshot(file) ?? (await buildSnapshot(file))
  const client = new PGlite({ loadDataDir: new Blob([dump]) })
  await client.waitReady
  return client
}

function readSnapshot(file: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return readFileSync(file)
  } catch {
    /* not built yet, or swept by another run's miss */
    return undefined
  }
}

async function buildSnapshot(file: string): Promise<Uint8Array<ArrayBuffer>> {
  sweepOldSnapshots()
  const client = new PGlite()
  try {
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS })
    const dump = new Uint8Array(await (await client.dumpDataDir('none')).arrayBuffer())
    const temp = `${file}.${randomUUID()}.tmp`
    writeFileSync(temp, dump)
    try {
      renameSync(temp, file)
    } catch (error) {
      /* Windows refuses to replace a file another worker has open: theirs is the same dump */
      rmSync(temp, { force: true })
      if (!existsSync(file)) throw error
    }
    return dump
  } finally {
    await client.close()
  }
}

function snapshotKey(): string {
  const hash = createHash('sha256')
  for (const name of filesUnder(MIGRATIONS)) {
    hash.update(`${name}\0`)
    hash.update(readFileSync(path.join(MIGRATIONS, name)))
    hash.update('\0')
  }
  hash.update(`pglite ${packageVersion('@electric-sql/pglite')}\0drizzle-orm ${packageVersion('drizzle-orm')}\0`)
  hash.update(readFileSync(fileURLToPath(import.meta.url)))
  return hash.digest('hex').slice(0, 16)
}

/** Every file below `dir`, as sorted paths relative to it with forward slashes. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort()
}

/** A package's version, from the package.json above its entry point (neither package exports that file). */
function packageVersion(name: string): string {
  let dir = path.dirname(fileURLToPath(import.meta.resolve(name)))
  for (;;) {
    const manifest = path.join(dir, 'package.json')
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string; version?: string }
      if (pkg.name === name && pkg.version) return pkg.version
    }
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error(`no package.json found for ${name}`)
    dir = parent
  }
}

function sweepOldSnapshots(): void {
  const dir = tmpdir()
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(PREFIX)) continue
    const entry = path.join(dir, name)
    try {
      if (Date.now() - statSync(entry).mtimeMs > SWEEP_AFTER_MS) rmSync(entry, { force: true })
    } catch {
      /* gone already, or open in another run: it is swept next time */
    }
  }
}
