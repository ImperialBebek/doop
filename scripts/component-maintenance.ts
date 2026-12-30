import { isRecord, recordOf } from '../shared/isRecord.ts'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { and, eq, gt } from 'drizzle-orm'
import { actors } from '../server/canvas/actor/actorClient.ts'
import { loadActorContent } from '../server/canvas/actor/actorContent.ts'
import type { Db } from '../server/db/index.ts'
import { canvases, frames } from '../server/db/schema.ts'
import { maintainServerFrame, maintenanceDefinitions } from '../server/db/writes/componentMaintenance.ts'
import { auditFrame, checkConversion, validBackup } from '../shared/componentMaintenance.ts'
import type { ConversionBackup } from '../shared/componentMaintenanceTypes.ts'
import type { ComponentDef } from '../shared/components.ts'

export type Operation = 'dry-run' | 'backup' | 'verify' | 'apply' | 'restore'
type Reporter = (line: Record<string, unknown>) => void | Promise<void>
type Options = { canvasId: string; operation: Operation; directory?: string; offset?: number; limit?: number }
type Entry = { id: string; checksum: string }
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const filename = (id: string) => hash(id) + '.json'

async function persist(path: string, value: unknown) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(JSON.stringify(value))
    await file.sync()
  } finally {
    await file.close()
  }
}
async function syncDir(path: string) {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function readBackup(path: string, entry: Entry, canvasId: string, owner: ConversionBackup['owner']) {
  const data = JSON.parse(await readFile(join(path, filename(entry.id)), 'utf8')) as ConversionBackup
  if (
    !validBackup(data) ||
    data.canvasId !== canvasId ||
    data.frameId !== entry.id ||
    data.owner !== owner ||
    data.checksum !== entry.checksum
  )
    throw new Error('Invalid backup for frame ' + entry.id)
  return data
}

// Rehearse both directions against the bytes read back from the archive.
// These comparisons are in addition to the live owner's locked checks.
function rehearse(backup: ConversionBackup, defs: readonly ComponentDef[]) {
  const { canvasId, frameId: id, original: html, version: updatedAt, owner } = backup
  const row = { canvasId, id, html, updatedAt }
  const next = checkConversion(owner, row, defs, backup, 'apply')
  if (typeof next === 'string') return false
  const restored = checkConversion(owner, { ...row, ...next }, defs, backup, 'restore')
  return typeof restored !== 'string' && restored.html === html && restored.updatedAt > next.updatedAt
}

async function ownerOf(db: Db, canvasId: string) {
  const [row] = await db.select({ owner: canvases.frameStore }).from(canvases).where(eq(canvases.id, canvasId))
  if (!row || (row.owner !== null && row.owner !== 'actor')) throw new Error('Unknown canvas or storage owner')
  return row.owner === 'actor' ? ('actor' as const) : ('server' as const)
}

/** Offline operator entry. No boot migrations, flags, version pruning or
 * ownership changes. Keep at most one document and its reopens at a time. */
export async function runMaintenance(db: Db, options: Options, report: Reporter) {
  const { canvasId, operation, directory, offset = 0, limit = 100 } = options
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new Error('Expected a nonnegative offset and a limit of 1 to 500')
  const owner = await ownerOf(db, canvasId)
  const actor = owner === 'actor' ? actors.CanvasActor.get(canvasId) : undefined
  const defs = actor ? (await loadActorContent(canvasId)).components : await maintenanceDefinitions(db, canvasId)
  let repairs = 0,
    changed = 0,
    detached = 0,
    remapped = 0
  const inventory = async () =>
    actor
      ? (await actor.index()).frames
      : db.select({ id: frames.id, updatedAt: frames.updatedAt }).from(frames).where(eq(frames.canvasId, canvasId))
  const inFlight = async (id: string) =>
    actor && ((await actor.frameStreams([id])).streaming.length || (await actor.pendingPropertyVersion(id)))
  const read = async (id: string) =>
    actor
      ? await actor.frame(id)
      : (
          await db
            .select({
              id: frames.id,
              canvasId: frames.canvasId,
              updatedAt: frames.updatedAt,
              html: frames.html,
            })
            .from(frames)
            .where(and(eq(frames.canvasId, canvasId), eq(frames.id, id)))
        )[0]
  if (operation === 'dry-run' || operation === 'backup') {
    if (operation === 'backup') {
      if (!directory) throw new Error('A new private backup directory is required')
      await mkdir(directory, { mode: 0o700 })
    }
    const entries: Entry[] = []
    const rows = await inventory()
    for (const { id, updatedAt } of rows) {
      const row = await read(id)
      const busy = await inFlight(id)
      if (!row || row.canvasId !== canvasId || row.updatedAt !== updatedAt || busy) {
        repairs++
        await report({ id, kind: 'repair', reason: busy ? 'busy' : 'changed' })
        continue
      }
      const plan = auditFrame(owner, row, defs)
      if (plan.kind === 'repair') repairs++
      if (plan.kind !== 'convert') {
        await report({ id, version: updatedAt, ...plan })
        continue
      }
      const { backup, ...detail } = plan
      changed++
      detached += plan.detached.length
      remapped += plan.remapped.length
      await report({ id, version: updatedAt, ...detail })
      if (operation === 'backup' && directory) {
        const entry = { id, checksum: backup.checksum }
        await persist(join(directory, filename(id)), backup)
        if (!rehearse(await readBackup(directory, entry, canvasId, owner), defs))
          throw new Error('Restore rehearsal failed for ' + id)
        entries.push(entry)
      }
    }
    const totals = {
      canvasId,
      owner,
      frames: rows.length,
      changed,
      unchanged: rows.length - changed - repairs,
      repairs,
      detached,
      remapped,
      resets: 0,
    }
    if (operation === 'backup' && directory) {
      await syncDir(directory)
      const manifest = { format: 1, ...totals, entries }
      await persist(join(directory, 'manifest.json'), { manifest, checksum: hash(JSON.stringify(manifest)) })
      await syncDir(directory)
      await syncDir(dirname(directory))
    }
    return totals
  }
  if (!directory || !['verify', 'apply', 'restore'].includes(operation))
    throw new Error('An existing backup and operation are required')
  const { manifest, checksum } = recordOf(JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')))
  if (
    !isRecord(manifest) ||
    typeof manifest.repairs !== 'number' ||
    hash(JSON.stringify(manifest)) !== checksum ||
    manifest.format !== 1 ||
    manifest.canvasId !== canvasId ||
    manifest.owner !== owner ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length !== manifest.changed ||
    !manifest.entries.every(
      (e: unknown): e is Entry => isRecord(e) && typeof e.id === 'string' && typeof e.checksum === 'string',
    )
  )
    throw new Error('Missing, corrupt or mismatched manifest')
  if (operation === 'apply' && manifest.repairs)
    throw new Error('Resolve all repairs and create a fresh backup before applying')
  const entries: Entry[] = manifest.entries
  async function verify(backup: ConversionBackup) {
    const row = await read(backup.frameId)
    if (!row || (await inFlight(backup.frameId)) || !rehearse(backup, defs)) return 'conflict'
    const patch = checkConversion(owner, row, defs, backup, 'apply')
    if (typeof patch !== 'string' || patch === 'already-applied') return 'verified'
    return checkConversion(owner, row, defs, backup, 'restore') === 'already-restored' ? 'verified' : 'conflict'
  }
  if (offset > entries.length) throw new Error('Offset exceeds the backup size')
  const batch = operation === 'verify' ? entries : entries.slice(offset, offset + limit)
  // Validate every file in this batch before the first write. No bulk
  // loading of source into memory, and a second check at point of use.
  for (const entry of batch) await readBackup(directory, entry, canvasId, owner)
  let conflicts = 0,
    completed = 0
  if (actor && operation !== 'verify' && batch.length) await actor.revokeAccess()
  for (const entry of batch) {
    const backup = await readBackup(directory, entry, canvasId, owner)
    if ((await ownerOf(db, canvasId)) !== owner) throw new Error('Canvas changed storage owner')
    const result =
      operation === 'verify'
        ? await verify(backup)
        : actor
          ? await actor.maintainComponentFrame(backup, operation)
          : await maintainServerFrame(db, backup, operation)
    if (result === 'busy' || result === 'conflict' || result === 'invalid') conflicts++
    else completed++
    await report({ id: entry.id, result })
  }
  const end = offset + batch.length
  return {
    canvasId,
    owner,
    completed,
    conflicts,
    repairs: manifest.repairs,
    ...(end < entries.length ? { nextOffset: end } : {}),
  }
}

// Enumerate even dormant and empty canvases. The offline operator must keep
// writers and transfers stopped throughout both scans. The catalogue digest
// catches accidental changes in membership and ownership between scans.
async function* catalogue(db: Db) {
  let cursor: string | undefined
  for (;;) {
    const page: { id: string; store: string | null }[] = await db
      .select({ id: canvases.id, store: canvases.frameStore })
      .from(canvases)
      .where(cursor === undefined ? undefined : gt(canvases.id, cursor))
      .orderBy(canvases.id)
      .limit(100)
    for (const row of page) yield row
    if (page.length < 100) return
    cursor = page.at(-1)!.id
  }
}

/** Read-only release check. A missing actor in the selected project must
 * not count as a successfully converted empty design. Even actors created
 * without frames have a committed seed and a positive revision. */
export async function checkAllCanvases(db: Db, report: Reporter) {
  const first = createHash('sha256')
  const last = createHash('sha256')
  const inventory = createHash('sha256')
  const totals = {
    canvases: 0,
    server: 0,
    actor: 0,
    frames: 0,
    changed: 0,
    unchanged: 0,
    repairs: 0,
    detached: 0,
    remapped: 0,
    resets: 0,
  }
  for await (const { id: canvasId, store } of catalogue(db)) {
    const key = JSON.stringify([canvasId, store])
    first.update(key)
    inventory.update(key)
    const actor = store === 'actor' ? actors.CanvasActor.get(canvasId) : undefined
    const revision = actor && (await actor.frameStreams([])).revision
    if (actor && !revision) throw new Error('Unseeded actor for canvas ' + canvasId)
    const versions: string[] = []
    const result = await runMaintenance(db, { operation: 'dry-run', canvasId }, async (line) => {
      versions.push(JSON.stringify([line.id, line.version]))
      if (line.kind !== 'unchanged') await report({ ...line, canvasId })
    })
    if (
      !('frames' in result) ||
      result.owner !== (actor ? 'actor' : 'server') ||
      (actor && (await actor.frameStreams([])).revision !== revision)
    )
      throw new Error('Canvas changed during audit ' + canvasId)
    for (const entry of versions.sort()) inventory.update(entry)
    await report({ kind: 'canvas', ...result })
    totals.canvases++
    totals[result.owner]++
    for (const field of ['frames', 'changed', 'unchanged', 'repairs', 'detached', 'remapped', 'resets'] as const)
      totals[field] += result[field]
  }
  if (!totals.canvases) throw new Error('No canvases in the selected database')
  for await (const { id, store } of catalogue(db)) last.update(JSON.stringify([id, store]))
  if (first.digest('hex') !== last.digest('hex')) throw new Error('Canvas catalogue changed during audit')
  return { ...totals, inventory: inventory.digest('hex') }
}
