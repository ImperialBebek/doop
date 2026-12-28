import type { Pool, QueryConfig, QueryResult } from 'pg'
import { writes } from './writes/lifecycle.ts'

/**
 * The connections to Postgres as drizzle uses them (server/db/index.ts). One can go silent without closing (a
 * failover, a network that stalls), so no answer is waited for for ever. Two things hold for what was given up on:
 *
 * - It never lands afterwards, over what was stored since. What was sent may still arrive once the network is back, so
 *   everything that writes is in a transaction, a single statement too: its commit is only sent when all before it was
 *   answered, and Postgres ends a transaction it hears nothing of before we give up on that commit. The limits go with
 *   each transaction rather than with the connection, which a pooler (PgBouncer) shares out anew every time.
 * - Its connection goes back to nobody, also when `begin` failed (drizzle releases none then) or when whoever sent the
 *   query went on after the failure.
 */

/** How long to wait for a connection, and for the answer to a query. */
export const CLIENT_LIMITS = { connectionTimeoutMillis: 10_000, query_timeout: 25_000 }

/* Shorter than ours, so that Postgres gives up first. The last one leaves room for what some do in a transaction (a token
   renewed at Linear, server/integrations/linear/oauth.ts: 20 s at most). */
const LIMITS = `set local lock_timeout = '10s'; set local statement_timeout = '20s'; set local idle_in_transaction_session_timeout = '22s'`

const BEGIN = /^\s*begin\b/i
const ROLLBACK = /^\s*rollback\s*$/i

interface Connection {
  query(query: QueryConfig, values?: unknown[]): Promise<QueryResult | undefined>
  release(): void
}

/** drizzle knows a pool by its class's name: it takes a connection of its own for a transaction. */
export class GuardedPool {
  private readonly pool: Pool

  constructor(pool: Pool) {
    this.pool = pool
  }

  async query(query: QueryConfig, values?: unknown[]): Promise<QueryResult | undefined> {
    if (!writes(query.text)) return this.pool.query(query, values)
    const connection = await this.connect()
    try {
      await connection.query({ text: 'begin' })
      const result = await connection.query(query, values)
      await connection.query({ text: 'commit' })
      return result
    } catch (error) {
      await connection.query({ text: 'rollback' })
      throw error
    } finally {
      connection.release()
    }
  }

  async connect(): Promise<Connection> {
    const client = await this.pool.connect()
    let lost: Error | undefined
    let released = false
    const release = () => {
      if (released) return
      released = true
      client.off('error', lose)
      client.release(lost)
    }
    /* also between two queries, where nobody else listens and Node would exit on it */
    const lose = (error: Error) => {
      lost ??= error
      release()
    }
    client.on('error', lose)
    return {
      release,
      query: async (query, values) => {
        if (lost && ROLLBACK.test(query.text)) return undefined
        if (lost) throw lost
        const begins = BEGIN.test(query.text)
        try {
          return await client.query(begins ? { ...query, text: `${query.text}; ${LIMITS}` } : query, values)
        } catch (error) {
          if (begins || !answered(error)) lose(error as Error)
          throw error
        }
      },
    }
  }
}

/** Did Postgres answer that it does not do this? If not, no answer came or the connection is over, which is what
 *  FATAL says. */
export function answered(error: unknown): boolean {
  const cause = (error instanceof Error && error.cause) || error
  const { severity } = Object(cause) as { severity?: unknown }
  return severity !== undefined && severity !== 'FATAL'
}
