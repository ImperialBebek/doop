import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { Db } from '../server/db/index.ts'
import * as schema from '../server/db/schema.ts'
import { checkAllCanvases, runMaintenance, type Operation } from './component-maintenance.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  strict: true,
  options: {
    canvas: { type: 'string' },
    directory: { type: 'string' },
    postgres: { type: 'boolean' },
    pglite: { type: 'string' },
    offset: { type: 'string' },
    limit: { type: 'string' },
    'writers-stopped': { type: 'boolean' },
  },
})
const [command = 'dry-run'] = positionals
const all = command === 'check-all'
const validTarget = all
  ? Object.keys(values).every((key) => key === 'postgres' || key === 'pglite')
  : ['dry-run', 'backup', 'verify', 'apply', 'restore'].includes(command) &&
    !!values.canvas &&
    (command === 'dry-run' || !!values.directory) &&
    (!['apply', 'restore'].includes(command) || values['writers-stopped'])
if (positionals.length > 1 || !validTarget || !!values.postgres === !!values.pglite)
  throw new Error(
    'Usage: node scripts/convert-components.ts check-all (--pglite DIR | --postgres)\nOr: node scripts/convert-components.ts dry-run|backup|verify|apply|restore --canvas ID (--pglite DIR | --postgres) [--directory BACKUP] [--writers-stopped --offset N --limit N]',
  )
const output = (line: Record<string, unknown>) => console.log(JSON.stringify(line))
async function run(db: Db) {
  if (all) {
    const summary = await checkAllCanvases(db, output)
    output({ operation: command, ...summary })
    if (summary.changed || summary.repairs) process.exitCode = 2
    return
  }
  const summary = await runMaintenance(
    db,
    {
      canvasId: values.canvas!,
      operation: command as Operation,
      directory: values.directory,
      offset: values.offset === undefined ? undefined : Number(values.offset),
      limit: values.limit === undefined ? undefined : Number(values.limit),
    },
    output,
  )
  output({ operation: command, ...summary })
  if (summary.repairs || ('conflicts' in summary && summary.conflicts)) process.exitCode = 2
}
if (values.pglite) {
  if (!(await stat(join(values.pglite, 'PG_VERSION'))).isFile())
    throw new Error('An existing PGlite cluster is required')
  const { PGlite } = await import('@electric-sql/pglite')
  const { drizzle } = await import('drizzle-orm/pglite')
  const client = new PGlite(values.pglite)
  try {
    await run(drizzle(client, { schema }) as unknown as Db)
  } finally {
    await client.close()
  }
} else {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for --postgres')
  const { drizzle } = await import('drizzle-orm/node-postgres')
  const db = drizzle({ connection: { connectionString: process.env.DATABASE_URL, max: 2 }, schema })
  try {
    await run(db)
  } finally {
    await db.$client.end()
  }
}
