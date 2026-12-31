import { and, eq, getTableColumns, getTableName, or, sql, type SQLWrapper } from 'drizzle-orm'
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core'
import { storable } from '../../../shared/storableText.ts'
import { answered } from '../guardedPool.ts'
import { db, type Db } from '../index.ts'
import { queueFrameBatch } from './frameWrites.ts'

type Row = Record<string, unknown>
type ColumnOf<T extends PgTable> = keyof T['$inferInsert'] & string

interface TableChanges {
  /** the primary key: the name each of its columns has in a row, and the column */
  key: [name: string, column: PgColumn][]
  /** what a row that is there already takes from the new one */
  update: readonly string[]
  puts: Map<string, Row>
  drops: Map<string, Row>
}

/** Writes of several steps, in their order, with the connection of the transaction they are in. */
type Steps = (tx: Pick<Db, 'select' | 'insert' | 'delete' | 'execute'>) => Promise<void>

/**
 * The rows an operation changed, as its commit stores them (server/db/writes/journal.ts): in one statement, so
 * all of them land or none does, and no transaction is held open while other work runs (PGlite has
 * a single connection). A row changed twice is written once, as it was last. Every write here may be
 * made a second time (`store`).
 */
export class RowBatch {
  private readonly tables = new Map<PgTable, TableChanges>()
  private readonly others = new Map<string, SQLWrapper>()
  private readonly steps: Steps[] = []
  private readonly frames = new Map<string, string>()

  /** Write a row, as it is now and with its text as Postgres can hold it. One that is there already
   *  takes the columns `update` names, and stays as it is when none are. */
  put<T extends PgTable>(table: T, row: T['$inferInsert'], update: readonly ColumnOf<T>[] = []) {
    const changes = this.changesOf(table)
    const stored = storable(structuredClone(row))
    const id = rowId(changes, stored)
    changes.update = update
    changes.drops.delete(id)
    changes.puts.set(id, stored)
  }

  /** Delete the row with this primary key. */
  drop<T extends PgTable>(table: T, key: Partial<T['$inferInsert']>) {
    const changes = this.changesOf(table)
    const stored = storable(key)
    const id = rowId(changes, stored)
    changes.puts.delete(id)
    changes.drops.set(id, stored)
  }

  /** Another write to go with them, once per `name`. It reads the tables as they were before. */
  also(name: string, write: SQLWrapper) {
    this.others.set(name, write)
  }

  /** Go before the rest, in one transaction with it: for writes that must take their rows in the order
   *  other transactions take them, which one statement does not promise. */
  inSteps(steps: Steps, frames: readonly { id: string; canvasId: string }[] = []) {
    this.steps.push(steps)
    for (const { id, canvasId } of frames) this.frames.set(id, canvasId)
  }

  get empty(): boolean {
    const rows = [...this.tables.values()].some(({ puts, drops }) => puts.size || drops.size)
    return !rows && !this.others.size && !this.steps.length
  }

  /** Leave out the rows that a commit made later has stored as they are now. */
  giveWay(later: RowBatch) {
    for (const [table, { puts, drops }] of later.tables)
      for (const id of [...puts.keys(), ...drops.keys()]) {
        this.tables.get(table)?.puts.delete(id)
        this.tables.get(table)?.drops.delete(id)
      }
  }

  clear() {
    this.tables.clear()
    this.others.clear()
    this.steps.length = 0
    this.frames.clear()
  }

  /** Rejects when Postgres did not take them. It may have, unheard, when the connection was cut or
   *  went silent: they go once more then, which changes nothing about the ones that landed. The first try
   *  cannot land any more (server/db/guardedPool.ts). */
  store(landing?: Promise<void>): Promise<void> {
    if (!this.frames.size) return this.tryStore()
    return queueFrameBatch(this.frames, () => this.tryStore(), landing)
  }

  private async tryStore(): Promise<void> {
    try {
      await this.send()
    } catch (error) {
      if (answered(error)) throw error
      await this.send()
    }
  }

  private async send(): Promise<void> {
    const writes = [...this.tables].flatMap(([table, changes]) => statementsFor(table, changes))
    const parts = [...writes, ...this.others.values()].map((write, at) => sql`${sql.identifier(`w${at}`)} as ${write}`)
    const statement = parts.length ? sql`with ${sql.join(parts, sql`, `)} select 1` : undefined
    if (!this.steps.length) return void (statement && (await db.execute(statement)))
    await db.transaction(async (tx) => {
      for (const steps of this.steps) await steps(tx)
      if (statement) await tx.execute(statement)
    })
  }

  private changesOf(table: PgTable): TableChanges {
    let changes = this.tables.get(table)
    if (!changes)
      this.tables.set(table, (changes = { key: primaryKey(table), update: [], puts: new Map(), drops: new Map() }))
    return changes
  }
}

function primaryKey(table: PgTable): TableChanges['key'] {
  /* by name: the columns of a joint key are not the objects the table has */
  const joint = new Set(getTableConfig(table).primaryKeys.flatMap(({ columns }) => columns.map(({ name }) => name)))
  const key = Object.entries(getTableColumns(table)).filter(([, column]) => column.primary || joint.has(column.name))
  if (!key.length) throw new Error(`${getTableName(table)} has no primary key`)
  return key
}

const rowId = ({ key }: TableChanges, row: Row) => JSON.stringify(key.map(([name]) => row[name]))

function statementsFor(table: PgTable, { key, update, puts, drops }: TableChanges): SQLWrapper[] {
  const statements: SQLWrapper[] = []
  if (puts.size) {
    const insert = db.insert(table).values([...puts.values()])
    const columns = getTableColumns(table)
    const set = Object.fromEntries(
      update.map((name) => [name, sql`excluded.${sql.identifier(columns[name]!.name)}`] as const),
    )
    statements.push(
      update.length
        ? insert.onConflictDoUpdate({ target: key.map(([, column]) => column), set })
        : insert.onConflictDoNothing(),
    )
  }
  if (drops.size) {
    const isRow = (row: Row) => and(...key.map(([name, column]) => eq(column, row[name])))
    statements.push(db.delete(table).where(or(...[...drops.values()].map(isRow))))
  }
  return statements
}
