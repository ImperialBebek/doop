import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGlite as LegacyPGlite } from '@electric-sql/pglite-pg18'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { CURRENT_PG_VERSION, upgradePgliteDir } from '../server/db/pgliteUpgrade.ts'
import { Client, startServer } from './harness.ts'

/* The data directory PGlite 0.5 wrote (PostgreSQL 18) and what a boot on PGlite 0.6 makes of it.
   Every old directory here is made by the real 0.5 engine, installed beside the current one for
   the upgrade itself. */

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** A temp directory holding `data/`, as the server's working directory does; `pg` inside it is
 *  the database. */
function workspace(): { root: string; data: string; pg: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'doop-pglite-upgrade-'))
  made.push(root)
  const data = path.join(root, 'data')
  mkdirSync(data)
  return { root, data, pg: path.join(data, 'pg') }
}

/** The 0.5 engine on `dir`, typed as the current one: the methods used here are the same. */
function legacy(dir: string): PGlite {
  mkdirSync(dir, { recursive: true })
  return new LegacyPGlite(dir) as unknown as PGlite
}

const versionOf = (dir: string) => readFileSync(path.join(dir, 'PG_VERSION'), 'utf8').trim()
/** No progress lines, and COPYs of one page each (a page is 8 KB, and a table's bytes per page are
 *  never fewer), so the seeded table goes over in as many pieces as it has pages. */
const quiet = { log: () => undefined, pieceBytes: 8 * 1024 }

/** Text COPY has to carry these through: its own escapes, a lone end-of-data marker, non-Latin-1. */
const AWKWARD = "tab\there, back\\slash, \\N, quote's, 日本語 ✓\n\\.\nlast line\r\n"

/** Small rows in the seeded table: some 30 pages of them */
const SMALL_ROWS = 2000
/** Rows of 64,000 characters of hex, which does not compress: TOAST stores them aside as they are */
const BIG_ROWS = 2

/** A small PostgreSQL 18 database that still has what an upgrade can get wrong: a sequence, a
 *  jsonb column, a generated column, an index, a foreign key, an empty table, and a table
 *  copied in several pieces. */
async function buildSmall(dir: string): Promise<void> {
  const old = legacy(dir)
  await old.exec(`
    CREATE TABLE authors (id serial PRIMARY KEY, name text NOT NULL UNIQUE, meta jsonb);
    CREATE TABLE notes (
      id text PRIMARY KEY,
      author_id integer NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
      body text NOT NULL,
      size integer GENERATED ALWAYS AS (length(body)) STORED,
      at timestamptz
    );
    CREATE INDEX notes_author ON notes (author_id);
    CREATE TABLE nothing_yet (id text PRIMARY KEY);
    INSERT INTO authors (name, meta) VALUES ('Ana', '{"tags": ["a", "b"], "n": 1.5}'), ('Zoë', NULL);
    DELETE FROM authors WHERE name = 'Ana';
    INSERT INTO authors (name) VALUES ('Ana');
  `)
  await old.query(`INSERT INTO notes (id, author_id, body, at) VALUES ('awkward', 2, $1, '2026-01-02T03:04:05.678Z')`, [
    AWKWARD,
  ])
  /* many pages of small rows, and a few rows too large for their page (stored aside, some of it
     text that does not compress) */
  await old.exec(`
    INSERT INTO notes (id, author_id, body)
    SELECT 'n' || g, 3, 'note ' || g || repeat(' é', g % 40) FROM generate_series(1, ${SMALL_ROWS}) g;
    INSERT INTO notes (id, author_id, body)
    SELECT 'big' || g, 2, (SELECT string_agg(md5(g::text || ':' || i::text), '') FROM generate_series(1, 2000) i)
      FROM generate_series(1, ${BIG_ROWS}) g;
  `)
  /* the shape the copy has to get through, checked rather than assumed: a table that takes many
     COPYs (one per page, at quiet's piece size), and its large rows stored aside uncompressed */
  const shape = (
    await old.query<{ pages: number; toast: number; aside: number }>(`
      SELECT pg_relation_size(c.oid)::int / current_setting('block_size')::int AS pages,
             pg_relation_size(c.reltoastrelid)::int AS toast,
             (SELECT count(*)::int FROM notes
               WHERE id LIKE 'big%' AND pg_column_compression(body) IS NULL AND pg_column_size(body) = length(body)) AS aside
        FROM pg_class c WHERE c.relname = 'notes'`)
  ).rows[0]
  expect(shape?.pages).toBeGreaterThanOrEqual(20)
  expect(shape?.toast).toBeGreaterThan(2 * 64_000)
  expect(shape?.aside).toBe(BIG_ROWS)
  await old.close()
}

/* built once by the old engine, copied for each test */
let small = ''
beforeAll(async () => {
  small = mkdtempSync(path.join(tmpdir(), 'doop-pglite-upgrade-seed-'))
  await buildSmall(path.join(small, 'pg'))
}, 60_000)
afterAll(() => rmSync(small, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

function seedSmall(dir: string): void {
  cpSync(path.join(small, 'pg'), dir, { recursive: true })
}

interface Summary {
  authors: unknown[]
  notes: number
  hash: string
  awkward: unknown
  lastAuthor: string
  indexes: string[]
  constraints: string[]
}

async function summary(pg: PGlite): Promise<Summary> {
  const authors = (await pg.query('SELECT id, name, meta FROM authors ORDER BY id')).rows
  const notes = (
    await pg.query<{ n: number; hash: string }>(
      `SELECT count(*)::int AS n, md5(string_agg(md5(id || body || size::text), '' ORDER BY id)) AS hash FROM notes`,
    )
  ).rows[0]
  const awkward = (await pg.query(`SELECT body, size, at FROM notes WHERE id = 'awkward'`)).rows[0]
  const indexes = (
    await pg.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`)
  ).rows.map((row) => row.indexdef)
  const constraints = (
    await pg.query<{ def: string }>(
      `SELECT conrelid::regclass || ' ' || pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE connamespace = 'public'::regnamespace AND contype <> 'n' ORDER BY 1`,
    )
  ).rows.map((row) => row.def)
  const last = (
    await pg.query<{ last: string }>(
      `SELECT last_value::text AS last FROM pg_sequences WHERE sequencename = 'authors_id_seq'`,
    )
  ).rows[0]
  return {
    authors,
    notes: notes?.n ?? -1,
    hash: notes?.hash ?? '',
    awkward,
    lastAuthor: last?.last ?? '',
    indexes,
    constraints,
  }
}

async function summaryOfLegacy(dir: string): Promise<Summary> {
  const old = legacy(dir)
  try {
    return await summary(old)
  } finally {
    await old.close()
  }
}

async function summaryOfCurrent(dir: string): Promise<Summary> {
  const pg = new PGlite(dir)
  try {
    return await summary(pg)
  } finally {
    await pg.close()
  }
}

/* every case starts several engines, each a second or more on a busy machine */
describe('a PGlite 0.5 data directory', { timeout: 90_000 }, () => {
  it('names the format the installed PGlite writes', async () => {
    const { pg: dir } = workspace()
    mkdirSync(dir)
    const pg = new PGlite(dir)
    await pg.close()
    expect(versionOf(dir)).toBe(CURRENT_PG_VERSION)
  })

  it('leaves alone a directory that is not there, is empty or is current', async () => {
    const { data, pg: dir } = workspace()
    expect(await upgradePgliteDir(dir, quiet)).toBeNull()
    expect(readdirSync(data)).toEqual([])
    mkdirSync(dir)
    expect(await upgradePgliteDir(dir, quiet)).toBeNull()
    expect(readdirSync(data)).toEqual(['pg'])
    const pg = new PGlite(dir)
    await pg.exec('CREATE TABLE kept (id text); INSERT INTO kept VALUES (1)')
    await pg.close()
    expect(await upgradePgliteDir(dir, quiet)).toBeNull()
    expect(readdirSync(data)).toEqual(['pg'])
  })

  it('is upgraded with every row, sequence, index and constraint, and kept as a backup', async () => {
    const { data, pg: dir } = workspace()
    seedSmall(dir)
    const before = await summaryOfLegacy(dir)
    expect(before.notes).toBe(SMALL_ROWS + BIG_ROWS + 1)
    /* the sequence is past the row that was deleted */
    expect(before.lastAuthor).toBe('3')

    const backup = await upgradePgliteDir(dir, quiet)

    expect(backup).toBe(`${dir}.pg18-backup`)
    expect(readdirSync(data).sort()).toEqual(['pg', 'pg.pg18-backup'])
    expect(versionOf(dir)).toBe(CURRENT_PG_VERSION)
    const after = await summaryOfCurrent(dir)
    expect(after).toEqual(before)
    expect((after.awkward as { body: string }).body).toBe(AWKWARD)
    /* the backup is the old database, still opened by the old engine */
    expect(versionOf(`${dir}.pg18-backup`)).toBe('18')
    expect(await summaryOfLegacy(`${dir}.pg18-backup`)).toEqual(before)
    /* and a second start has nothing to do */
    expect(await upgradePgliteDir(dir, quiet)).toBeNull()
    expect(readdirSync(data).sort()).toEqual(['pg', 'pg.pg18-backup'])
  })

  it('is unchanged after an upgrade that failed half way, and the next start upgrades it', async () => {
    const { data, pg: dir } = workspace()
    seedSmall(dir)
    const before = await summaryOfLegacy(dir)
    const failing = {
      ...quiet,
      log: (line: string) => {
        if (line.includes('public.notes')) throw new Error('the disk is full')
      },
    }

    await expect(upgradePgliteDir(dir, failing)).rejects.toThrow(/it is unchanged/)

    expect(readdirSync(data)).toEqual(['pg'])
    expect(versionOf(dir)).toBe('18')
    expect(await summaryOfLegacy(dir)).toEqual(before)
    expect(await upgradePgliteDir(dir, quiet)).toBe(`${dir}.pg18-backup`)
    expect(await summaryOfCurrent(dir)).toEqual(before)
  })

  it('is upgraded again from scratch when a start died while copying or before moving it aside', async () => {
    const { data, pg: dir } = workspace()
    seedSmall(dir)
    const before = await summaryOfLegacy(dir)
    /* what a killed process leaves: a half-filled copy, and from another attempt a finished copy
       that never took the old directory's place. Neither is this database: both are empty */
    for (const leftover of [`${dir}.upgrade-tmp`, `${dir}.upgraded`]) {
      mkdirSync(leftover)
      const empty = new PGlite(leftover)
      await empty.close()
    }
    /* and a backup of that name from some earlier time, which must not be written over */
    mkdirSync(`${dir}.pg18-backup`)
    writeFileSync(path.join(`${dir}.pg18-backup`, 'mine'), 'keep')

    const backup = await upgradePgliteDir(dir, quiet)

    expect(backup).toMatch(/pg\.pg18-backup-\d+$/)
    expect(readdirSync(data).sort()).toEqual(['pg', 'pg.pg18-backup', path.basename(backup ?? '')].sort())
    expect(readdirSync(`${dir}.pg18-backup`)).toEqual(['mine'])
    expect(await summaryOfCurrent(dir)).toEqual(before)
    expect(await summaryOfLegacy(backup ?? '')).toEqual(before)
  })

  it('is finished by the next start when a start died after moving it aside', async () => {
    const { data, pg: dir } = workspace()
    seedSmall(dir)
    const before = await summaryOfLegacy(dir)
    await upgradePgliteDir(dir, quiet)
    /* the state between the last two renames: the old directory aside, the new one not in place */
    renameSync(dir, `${dir}.upgraded`)
    expect(readdirSync(data).sort()).toEqual(['pg.pg18-backup', 'pg.upgraded'])

    expect(await upgradePgliteDir(dir, quiet)).toBeNull()

    expect(readdirSync(data).sort()).toEqual(['pg', 'pg.pg18-backup'])
    expect(await summaryOfCurrent(dir)).toEqual(before)

    /* the same with the empty directory a start makes before it opens the database */
    renameSync(dir, `${dir}.upgraded`)
    mkdirSync(dir)
    expect(await upgradePgliteDir(dir, quiet)).toBeNull()
    expect(await summaryOfCurrent(dir)).toEqual(before)
  })

  it('refuses a directory from a PostgreSQL it cannot read, and changes nothing', async () => {
    const { data, pg: dir } = workspace()
    mkdirSync(dir)
    writeFileSync(path.join(dir, 'PG_VERSION'), '17\n')
    writeFileSync(path.join(dir, 'other'), 'x')

    await expect(upgradePgliteDir(dir, quiet)).rejects.toThrow(/PostgreSQL 17/)

    expect(readdirSync(data)).toEqual(['pg'])
    expect(readdirSync(dir).sort()).toEqual(['PG_VERSION', 'other'])
  })

  it(
    'boots the server: a canvas made on 0.5 is served on 0.6, which takes new rows',
    { timeout: 120_000 },
    async () => {
      const { root, data, pg: dir } = workspace()
      const old = legacy(dir)
      /* the schema as a 0.5 server made it: the migrations, run by the old engine */
      await migrate(drizzle(old), { migrationsFolder: 'server/db/migrations' })
      const html = `<!doctype html><html><body><h1>Olá, 世界</h1><p>${'x\\y\t'.repeat(2000)}</p></body></html>`
      await old.exec(`
      INSERT INTO "user" (id, name, email, email_verified) VALUES ('u-old', 'Zoë', 'zoe@example.com', true);
      INSERT INTO canvases (id, name, owner_id, link_access, created_at, updated_at)
      VALUES ('c-old', 'Made on 0.5', 'u-old', 'edit', 1, 1);
    `)
      for (const id of ['f-one', 'f-two']) {
        await old.query(
          `INSERT INTO frames (id, canvas_id, name, x, y, width, height, html, created_at, updated_at, updated_by)
         VALUES ($1, 'c-old', $1, 0, 0, 320, 200, $2, 1, 1, 'u-old')`,
          [id, html],
        )
      }
      const migrations = (await old.query<{ n: number }>('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations'))
        .rows[0]?.n
      await old.close()
      expect(versionOf(dir)).toBe('18')

      const server = await startServer({}, root)
      try {
        const client = new Client(server)
        await client.signUp('new@example.com', 'New')
        const res = await client.get('/api/canvases/c-old')
        expect(res.status).toBe(200)
        const canvas = (await res.json()) as { name: string; frames: { id: string; html: string }[] }
        expect(canvas.name).toBe('Made on 0.5')
        expect(canvas.frames.map((frame) => frame.id).sort()).toEqual(['f-one', 'f-two'])
        expect(canvas.frames.every((frame) => frame.html.includes('Olá, 世界') && frame.html.includes('x\\y\t'))).toBe(
          true,
        )
      } finally {
        await server.stop({ keepData: true })
      }

      expect(readdirSync(data).sort()).toEqual(['pg', 'pg.pg18-backup'])
      expect(versionOf(dir)).toBe(CURRENT_PG_VERSION)
      expect(existsSync(path.join(`${dir}.pg18-backup`, 'PG_VERSION'))).toBe(true)
      const pg = new PGlite(dir)
      try {
        const users = await pg.query<{ email: string }>('SELECT email FROM "user" ORDER BY email')
        expect(users.rows.map((row) => row.email)).toEqual(['new@example.com', 'zoe@example.com'])
        const frames = await pg.query<{ id: string; html: string }>('SELECT id, html FROM frames ORDER BY id')
        expect(frames.rows).toEqual([
          { id: 'f-one', html },
          { id: 'f-two', html },
        ])
        /* the journal came along, so no migration ran a second time */
        const journal = await pg.query<{ n: number }>('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')
        expect(journal.rows[0]?.n).toBe(migrations)
      } finally {
        await pg.close()
      }
    },
  )
})
