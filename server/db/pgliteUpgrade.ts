import fs from 'node:fs'
import path from 'node:path'
import type { PGlite } from '@electric-sql/pglite'

export const CURRENT_PG_VERSION = '19'
const LEGACY_PG_VERSION = '18'

/** About how much of a table one COPY carries, as stored (text that compressed comes out larger). */
const PIECE_BYTES = 16 * 1024 * 1024

type Log = (line: string) => void

interface UpgradeOptions {
  /** where progress lines go; the console unless given */
  log?: Log
  /** the size of one COPY, for a test that wants many of them from a small table */
  pieceBytes?: number
}

interface TableRow {
  name: string
  columns: string | null
  pages: number
  bytes: number
}

/** What a data directory was written by: its PG_VERSION, or null where there is no database. */
function pgVersionOf(dir: string): string | null {
  try {
    return fs.readFileSync(path.join(dir, 'PG_VERSION'), 'utf8').trim()
  } catch {
    return null
  }
}

function exists(target: string): boolean {
  return fs.existsSync(target)
}

function isEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length === 0
  } catch {
    return false
  }
}

/** A name for the backup that nothing has: the plain one, else with the time. */
function backupPath(dir: string, version: string): string {
  const plain = `${dir}.pg${version}-backup`
  return exists(plain) ? `${plain}-${Date.now()}` : plain
}

/** Flush a directory's files and the directory entries themselves, so a rename that follows
 *  never names files the disk does not hold yet. Throws when a file cannot be flushed: a copy
 *  the disk did not take must never replace the database it was made from. */
function flushTree(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) flushTree(target)
    else if (entry.isFile()) flushFile(target)
  }
  flushDir(dir)
}

/** Opened for writing: Windows refuses to flush a file opened read-only (EPERM). */
function flushFile(target: string): void {
  const fd = fs.openSync(target, 'r+')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/** What a platform answers when a directory cannot be opened or flushed at all (Windows). */
const NO_DIRECTORY_FLUSH = new Set(['EISDIR', 'EPERM', 'EACCES', 'EINVAL', 'ENOTSUP'])

/** A directory's entries, flushed where the platform can; any other failure is the disk's and throws. */
function flushDir(dir: string): void {
  let fd: number | undefined
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (!NO_DIRECTORY_FLUSH.has(code)) throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** The ordinary tables outside the system schemas, with what a COPY needs: the columns that are
 *  stored (a generated one is computed again) and the size that picks the pieces. */
const TABLES = `
  SELECT format('%I.%I', n.nspname, c.relname) AS name,
         (SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
            FROM pg_catalog.pg_attribute a
           WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '') AS columns,
         (pg_catalog.pg_relation_size(c.oid) / pg_catalog.current_setting('block_size')::int)::int AS pages,
         pg_catalog.pg_table_size(c.oid)::float8 AS bytes
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind = 'r' AND c.relpersistence <> 't'
     AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
   ORDER BY 1`

const SEQUENCES = `
  SELECT format('%I.%I', schemaname, sequencename) AS name, last_value::text AS last
    FROM pg_catalog.pg_sequences
   WHERE last_value IS NOT NULL`

/** The ctid ranges a table is copied in: whole pages, as many as carry about `pieceBytes`. The
 *  last one has no upper end, so rows on a page past the size read are still taken. */
function pieces(table: TableRow, pieceBytes: number): string[] {
  if (table.pages <= 0) return ['']
  const perPage = Math.max(1, table.bytes / table.pages)
  const step = Math.max(1, Math.floor(pieceBytes / perPage))
  const out: string[] = []
  for (let from = 0; from < table.pages; from += step) {
    const to = from + step
    const upper = to < table.pages ? ` AND ctid < '(${to},0)'::tid` : ''
    out.push(` WHERE ctid >= '(${from},0)'::tid${upper}`)
  }
  return out
}

async function countOf(pg: PGlite, table: string): Promise<string> {
  const { rows } = await pg.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`)
  return rows[0]?.n ?? ''
}

/** Fill `target` (which must not exist) with everything in the PostgreSQL 18 directory `source`.
 *  Throws unless every table arrived with the row count it left with. */
async function copyDatabase(source: string, target: string, log: Log, pieceBytes: number): Promise<void> {
  const { PGlite: LegacyPGlite } = await import('@electric-sql/pglite-pg18')
  const { PGlite: CurrentPGlite } = await import('@electric-sql/pglite')
  const { pgDump } = await import('@electric-sql/pglite-tools/pg_dump')

  fs.mkdirSync(target, { recursive: true })
  /* the 0.5 engine has the methods used here under the same names and shapes; only its class
     identity differs from the current one's */
  const from = new LegacyPGlite(source) as unknown as PGlite
  let to: PGlite | undefined
  let closeFailure: unknown
  try {
    await from.waitReady
    to = new CurrentPGlite(target)
    await to.waitReady

    const schema = async (section: string) => (await pgDump({ pg: from, args: [`--section=${section}`] })).text()
    const before = await schema('pre-data')
    const after = await schema('post-data')
    const { rows: tables } = await from.query<TableRow>(TABLES)
    const { rows: sequences } = await from.query<{ name: string; last: string }>(SEQUENCES)

    await to.exec(before)
    let rows = 0
    for (const table of tables) {
      if (table.columns) {
        for (const where of pieces(table, pieceBytes)) {
          const out = await from.query(`COPY (SELECT ${table.columns} FROM ${table.name}${where}) TO '/dev/blob'`)
          if (!out.blob || out.blob.size === 0) continue
          await to.query(`COPY ${table.name} (${table.columns}) FROM '/dev/blob'`, [], { blob: out.blob })
        }
      }
      const [had, has] = [await countOf(from, table.name), await countOf(to, table.name)]
      if (had !== has) throw new Error(`${table.name} has ${had} rows in the old database and ${has} in the new one`)
      rows += Number(had)
      log(`[db] upgrade: ${table.name}, ${had} rows`)
    }
    for (const sequence of sequences) {
      await to.query('SELECT pg_catalog.setval($1::regclass, $2::bigint, true)', [sequence.name, sequence.last])
    }
    /* indexes, constraints and foreign keys last, built over the rows already there */
    await to.exec(after)
    log(`[db] upgrade: ${tables.length} tables, ${rows} rows copied`)
  } finally {
    await to?.close().catch((error: unknown) => {
      closeFailure = error ?? new Error('close failed')
    })
    await from.close().catch(() => undefined)
  }
  /* a new database that did not close may not be whole on disk: the copy has not succeeded, and
     the caller leaves the old directory where it is */
  if (closeFailure) throw new Error('the upgraded database did not close cleanly', { cause: closeFailure })
}

/** Returns a backup path only when this call moved the old database aside. */
export async function upgradePgliteDir(dir: string, options: UpgradeOptions = {}): Promise<string | null> {
  const { log = console.log, pieceBytes = PIECE_BYTES } = options
  const building = `${dir}.upgrade-tmp`
  const finished = `${dir}.upgraded`
  /* never complete: a boot died while filling it */
  fs.rmSync(building, { recursive: true, force: true })

  const version = pgVersionOf(dir)
  if (version === null && exists(finished)) {
    /* a boot died between moving the old directory aside and putting the new one in place */
    if (exists(dir) && !isEmptyDir(dir)) {
      throw new Error(
        `${dir} holds files but no database, and ${finished} holds an upgraded one. ` +
          `Move ${dir} away to start from the upgraded database.`,
      )
    }
    if (exists(dir)) fs.rmdirSync(dir)
    fs.renameSync(finished, dir)
    flushDir(path.dirname(dir))
    log(`[db] upgrade: put the upgraded database in place at ${dir}`)
    return null
  }
  if (version === null || version === CURRENT_PG_VERSION) return null
  if (version !== LEGACY_PG_VERSION) {
    throw new Error(
      `${dir} was written by PostgreSQL ${version}. This server opens PostgreSQL ${CURRENT_PG_VERSION} ` +
        `and upgrades from ${LEGACY_PG_VERSION}; nothing in it was changed.`,
    )
  }

  /* while the old directory is there it is the source of truth: a copy made of it earlier that
     never took its place is made again rather than believed */
  fs.rmSync(finished, { recursive: true, force: true })
  log(
    `[db] upgrade: ${dir} is PostgreSQL ${version} (PGlite 0.5); copying it into a PostgreSQL ${CURRENT_PG_VERSION} database`,
  )
  try {
    await copyDatabase(dir, building, log, pieceBytes)
    flushTree(building)
  } catch (error) {
    fs.rmSync(building, { recursive: true, force: true })
    throw new Error(`Upgrading ${dir} failed; it is unchanged and the next start tries again.`, { cause: error })
  }
  fs.renameSync(building, finished)
  const backup = backupPath(dir, version)
  fs.renameSync(dir, backup)
  fs.renameSync(finished, dir)
  flushDir(path.dirname(dir))
  log(`[db] upgrade: done. The PostgreSQL ${version} directory is kept at ${backup}; delete it once you are sure.`)
  return backup
}
