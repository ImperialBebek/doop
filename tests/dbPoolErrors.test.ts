import { EventEmitter } from 'node:events'
import { eq, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool, PoolConfig } from 'pg'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { residentUsage } from '../server/db/schema.ts'
import { onWrite } from '../server/db/writes/lifecycle.ts'
import { migratedPglite } from './support/pgliteSnapshot.ts'

/**
 * The connections to a real Postgres when something goes wrong with them (server/db/guardedPool.ts), with
 * `pg` played by the test. Postgres restarting drops the pool's idle ones, and the pool emits each as an
 * 'error': one nobody listens to throws, which would take the server down with the database, so it is
 * reported. One that goes silent (a failover) closes nothing: no answer is waited for for ever, what was
 * given up on cannot land later, and nobody gets that connection again.
 */

const played = vi.hoisted(() => ({
  pools: [] as { config: PoolConfig; pool: EventEmitter }[],
  /** what each connection taken from the pool was sent, and what it was given back with */
  connections: [] as { client: EventEmitter; sent: string[]; released: (Error | undefined)[] }[],
  /** what the pool ran on a connection of its choice */
  direct: [] as string[],
  /** a statement that contains `at` fails with `error` */
  failure: undefined as { at: string; error: Error } | undefined,
  migration: { config: {} as PoolConfig, steps: [] as string[] },
}))
const reportError = vi.hoisted(() => vi.fn())

vi.mock('../server/env.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/env.ts')>()
  return { ...original, env: { ...original.env, DATABASE_URL: 'postgres://db.test/doop' } }
})
vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events')
  const answer = async (text: string) => {
    if (played.failure && text.includes(played.failure.at)) throw played.failure.error
    return { rows: [], rowCount: 0 }
  }
  class Pool extends EventEmitter {
    constructor(config: PoolConfig) {
      super()
      played.pools.push({ config, pool: this })
    }
    async connect() {
      const connection = { client: new EventEmitter(), sent: [] as string[], released: [] as (Error | undefined)[] }
      played.connections.push(connection)
      return Object.assign(connection.client, {
        query: ({ text }: { text: string }) => {
          connection.sent.push(text)
          return answer(text)
        },
        release: (error?: Error) => void connection.released.push(error),
      })
    }
    query({ text }: { text: string }) {
      played.direct.push(text)
      return answer(text)
    }
  }
  return { default: { Pool } }
})
const { migration } = played
const step = (name: string) => async () => void migration.steps.push(name)
vi.mock('drizzle-orm/node-postgres', async (importOriginal) => {
  const { drizzle } = await importOriginal<typeof import('drizzle-orm/node-postgres')>()
  return {
    drizzle: (config: { client: Pool } | { connection: PoolConfig }) => {
      if ('client' in config) return drizzle(config)
      migration.config = config.connection
      return { $client: { end: step('closed') } }
    },
  }
})
vi.mock('../server/db/upgradeLegacyJournal.ts', () => ({ upgradeLegacyJournal: step('journal upgraded') }))
vi.mock('drizzle-orm/node-postgres/migrator', () => ({ migrate: step('migrated') }))
vi.mock('../server/ops/errorReports.ts', () => ({ reportError }))

let db: NodePgDatabase

beforeAll(async () => {
  const opened = await import('../server/db/index.ts')
  await opened.initDb()
  db = opened.db as unknown as NodePgDatabase
})

beforeEach(() => {
  played.connections.length = played.direct.length = 0
  played.failure = undefined
})

const silent = () => new Error('Query read timeout')
const refused = () => Object.assign(new Error('deadlock detected'), { severity: 'ERROR', code: '40P01' })
/** drizzle wraps what a query failed with, but not what `begin` did */
const becauseOf = (error: Error) => (thrown: Error) => thrown === error || thrown.cause === error
const spend = (on: Pick<NodePgDatabase, 'insert'> = db) =>
  on.insert(residentUsage).values({ userId: 'ada', used: 1, updatedAt: 1 })
/** The first words of what the one connection was sent. */
const sent = () => {
  expect(played.connections).toHaveLength(1)
  return played.connections[0]!.sent.map((text) => /^[a-z]+/.exec(text)?.[0])
}
const released = () => played.connections[0]!.released

it('reports a dropped idle connection instead of exiting', () => {
  const dropped = new Error('terminating connection due to administrator command')
  expect(() => played.pools[0]!.pool.emit('error', dropped)).not.toThrow()
  expect(reportError).toHaveBeenCalledWith(dropped, { where: 'db.pool' })
})

it('migrates on a connection of its own, for as long as that takes', () => {
  expect(migration.steps).toEqual(['journal upgraded', 'migrated', 'closed'])
  expect(migration.config).toEqual({ connectionString: 'postgres://db.test/doop', max: 1 })
})

it('writes in a transaction, a single statement too, whose end is sent once the rest was answered', async () => {
  await spend()
  expect(sent()).toEqual(['begin', 'insert', 'commit'])
  expect(released()).toEqual([undefined])
  expect(played.direct).toEqual([])
})

it('reads on any connection, with no transaction around it', async () => {
  await db.select().from(residentUsage).where(eq(residentUsage.userId, 'ada'))
  expect(played.direct).toEqual([expect.stringMatching(/^select/)])
  expect(played.connections).toEqual([])
})

it('waits for nothing for ever, and has Postgres give up on a transaction first', async () => {
  await db.transaction(async () => {})
  const [begin] = played.connections[0]!.sent
  const database = await migratedPglite()
  const limits = async () => {
    const limit = (name: string) => `extract(epoch from current_setting('${name}')::interval)::int * 1000`
    const [lock, statement, idle] = ['lock', 'statement', 'idle_in_transaction_session'].map((of) => `${of}_timeout`)
    const { rows } = await database.query(`select ${[lock, statement, idle].map((of) => limit(of!)).join(', ')}`, [], {
      rowMode: 'array',
    })
    return rows[0] as unknown as [lock: number, statement: number, idle: number]
  }
  const before = await limits()
  await database.exec(begin!)
  const [lock, statement, idle] = await limits()
  const { connectionTimeoutMillis, query_timeout: client } = played.pools[0]!.config
  expect(connectionTimeoutMillis).toBeGreaterThan(0)
  expect(lock).toBeGreaterThan(0)
  expect(statement).toBeGreaterThan(lock)
  expect(idle).toBeGreaterThan(statement)
  expect(client).toBeGreaterThan(idle)
  /* a pooler gives the connection to somebody else then */
  await database.exec('commit')
  expect(await limits()).toEqual(before)
})

describe.each<[string, () => Promise<unknown>]>([
  ['a single write', () => spend()],
  ['a transaction', () => db.transaction((tx) => spend(tx))],
])('%s', (_what, write) => {
  it.each([
    ['begin', silent()],
    ['insert', silent()],
    ['commit', silent()],
    ['insert', Object.assign(new Error('terminating connection'), { severity: 'FATAL', code: '57P01' })],
  ])('is given up with its connection when %s fails with "%s"', async (at, error) => {
    played.failure = { at, error }
    await expect(write()).rejects.toSatisfy(becauseOf(error))
    /* nothing more is sent there, and nobody gets it again */
    expect(sent().at(-1)).toBe(at)
    expect(released()).toEqual([error])
  })

  it('gives its connection back when Postgres refused the statement, and throws it away when it did not begin', async () => {
    played.failure = { at: 'insert', error: refused() }
    await expect(write()).rejects.toThrow()
    expect(sent()).toEqual(['begin', 'insert', 'rollback'])
    expect(released()).toEqual([undefined])

    played.connections.length = 0
    const error = refused()
    played.failure = { at: 'begin', error }
    await expect(write()).rejects.toThrow()
    expect(sent()).toEqual(['begin'])
    expect(released()).toEqual([error])
  })
})

it('does not commit a transaction whose connection went silent, though its work goes on regardless', async () => {
  const error = silent()
  played.failure = { at: 'insert', error }
  const goesOn = db.transaction(async (tx) => {
    await spend(tx).catch(() => {})
    played.failure = undefined
  })
  await expect(goesOn).rejects.toSatisfy(becauseOf(error))
  expect(sent()).toEqual(['begin', 'insert'])
  expect(released()).toEqual([error])
})

it('ends a transaction whose connection breaks between two statements, not the server', async () => {
  const cut = new Error('Connection terminated unexpectedly')
  const work = db.transaction(async (tx) => {
    expect(() => played.connections[0]!.client.emit('error', cut)).not.toThrow()
    await tx.execute(sql`select 1`)
  })
  await expect(work).rejects.toSatisfy(becauseOf(cut))
  expect(sent()).toEqual(['begin'])
  expect(released()).toEqual([cut])
})

it('asks before each statement that writes, and sends none that is refused', async () => {
  const ask = vi.fn()
  onWrite(ask)
  await db.select().from(residentUsage).for('update')
  expect(ask).not.toHaveBeenCalled()
  await spend()
  expect(ask).toHaveBeenCalledOnce()
  played.connections.length = 0
  ask.mockImplementation(() => {
    throw new Error('it was undone')
  })
  await expect(spend()).rejects.toThrow('it was undone')
  expect(played.connections).toEqual([])
})
