import { isDeepStrictEqual } from 'node:util'
import { and, eq, getTableColumns, gt, inArray, lte } from 'drizzle-orm'
import { isDeleted, isHollow, type ComponentDef } from '../../../shared/components.ts'
import { propertyRequest, type PropertyPatch, type PropertySnapshot } from '../../../shared/componentPropertyCommand.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { cachedPropertySource } from '../../canvas/frames/browserSource.ts'
import { isActorCanvas } from '../../canvas/actor/actorCanvasRegistry.ts'
import type { PropertyInput } from '../../canvas/frames/frameChange/editProperty.ts'
import { jobOutput, type Lane } from '../../canvas/frames/frameChange/run.ts'
import { frameThread, WORKER_THRESHOLD } from '../../canvas/frames/frameThread.ts'
import type normalize from '../../canvas/frames/propertySourceWorker.ts'
import { chargeWorkerWork, WorkBudgetError } from '../../canvas/workBudget.ts'
import { componentRow } from '../contentRows.ts'
import { db, type Db } from '../index.ts'
import { canvases, components, frames, propertyEdits } from '../schema.ts'
import { waitForComponents } from './componentQueue.ts'
import { awaited } from './lifecycle.ts'

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0]

interface Dependencies {
  canvasId: string
  frameId: string
  baseVersion: number
  baseSource?: string
  /** The owning writer supplies the complete set for the frame and history,
   * including nested components. Never take this list from the request. */
  required: readonly ComponentDef[]
  /** Check the writer's generation of the frame and its definitions. */
  isCurrent: () => boolean
  /** Guard the final COMMIT round trip against concurrent in-memory updates. */
  beforeCommit?: () => void
}

type Result<T> = { kind: 'committed'; value: T } | { kind: 'pending' } | { kind: 'conflict' }

const { legacyHistory: _retired, ...columns } = getTableColumns(components)

/** Transaction boundary for direct reference edits on server-owned canvases.
 * Keep the draft until committed. Only write through tx here, including history
 * and retry records. Publish changes after this promise resolves. */
export function withStoredComponents<T>(
  dependencies: Dependencies,
  write: (tx: Transaction) => Promise<T>,
): Promise<Result<T>> {
  return awaited(commit(dependencies, write))
}

async function commit<T>(
  { canvasId, frameId, baseVersion, baseSource, required, isCurrent, beforeCommit }: Dependencies,
  write: (tx: Transaction) => Promise<T>,
): Promise<Result<T>> {
  const current = () => !isActorCanvas(canvasId) && isCurrent()
  if (!current() || !required.length || required.some((def) => isDeleted(def) || isHollow(def)))
    return { kind: 'conflict' }

  // Snapshot before yielding. JSON columns omit undefined properties on their way to PostgreSQL.
  const expected = new Map(
    required.map((def) => {
      const row = componentRow(canvasId, def)
      return [def.id, JSON.parse(JSON.stringify({ ...row, renderRev: row.renderRev ?? row.rev })) as unknown]
    }),
  )
  if (expected.size !== required.length) return { kind: 'conflict' }
  const ids = [...expected.keys()]
  await waitForComponents(canvasId, ids)
  if (!current()) return { kind: 'conflict' }

  const stale = new Error('Source changed during a component edit')
  try {
    return await db.transaction(async (tx): Promise<Result<T>> => {
      // Keep a concurrent move to an actor or another edit from changing the
      // owner or replacing the frame while this transaction uses it.
      const [owner] = await tx
        .select({ store: canvases.frameStore })
        .from(canvases)
        .where(eq(canvases.id, canvasId))
        .for('share')
      if (!owner || owner.store !== null) return { kind: 'conflict' }
      const [frame] = await tx
        .select({ version: frames.updatedAt })
        .from(frames)
        .where(
          and(
            eq(frames.canvasId, canvasId),
            eq(frames.id, frameId),
            baseSource === undefined ? undefined : eq(frames.html, baseSource),
          ),
        )
        .for('update')
      if (frame?.version !== baseVersion) return { kind: 'conflict' }

      // Lock the exact rows until the dependent writes commit. Revision alone
      // cannot distinguish a recreated definition or a blank from its fill.
      const rows = await tx
        .select(columns)
        .from(components)
        .where(and(eq(components.canvasId, canvasId), inArray(components.id, ids)))
        .orderBy(components.id)
        .for('share')
      if (!current()) return { kind: 'conflict' }
      if (
        rows.length !== ids.length ||
        rows.some((row) => !isDeepStrictEqual(expected.get(row.id), { ...row, renderRev: row.renderRev ?? row.rev }))
      )
        return { kind: 'pending' }
      const value = await write(tx)
      if (!current()) throw stale
      beforeCommit?.()
      return { kind: 'committed', value }
    })
  } catch (error) {
    if (error === stale) return { kind: 'conflict' }
    throw error
  }
}

// A frame stored before compact storage, or whose conversion failed, is full HTML.
// Give interactive recovery its own worker. Bound queued documents and
// let the caller retry, never hold a row lock across a worker round trip.
const verify = frameThread<Parameters<typeof normalize>[0], ReturnType<typeof normalize>>(
  new URL('../../canvas/frames/propertySourceWorker.ts', import.meta.url),
)
const MAX_PENDING_VERIFICATIONS = 4
let verifying = 0

/** The edit of a large frame, worked out on a worker. */
async function preparedOnWorker(input: PropertyInput, lane: Lane) {
  const { canvasId, components } = input.snapshot
  const patch = await jobOutput(canvasId, 'prepareProperty', input, lane)
  if (patch.kind !== 'ready' && patch.kind !== 'unchanged') return patch
  /* the definitions themselves, not the worker's copies: a commit checks that these still stand */
  const ids = new Set(patch.required.map((def) => def.id))
  return { ...patch, required: components.filter((def) => ids.has(def.id)) }
}

interface PropertyHost extends PropertySnapshot, Pick<Dependencies, 'isCurrent' | 'beforeCommit'> {
  principal: string
  lane?: Lane
  /** of the frame's HTML as it is shown, which its source may stand for in a few references */
  length?: number
  busy?: () => boolean
  /** what the write needs worked out first, while no row is locked */
  beforeLocks?: (patch: PropertyPatch) => Promise<void>
}

/** Internal adapter. The authorized host writes the frame and its history on
 * tx, returning the new frame version. Recheck the receipt after lock races,
 * including when the winning edit made this snapshot stale. */
export async function commitServerPropertyEdit(
  host: PropertyHost,
  input: unknown,
  write: (tx: Transaction, patch: PropertyPatch) => Promise<number>,
) {
  const { canvasId, frameId, principal, source, isCurrent } = host
  const request = propertyRequest('server', canvasId, principal, input)
  if (request.kind !== 'request') return request
  if (request.frameId !== frameId || isActorCanvas(canvasId)) return { kind: 'conflict' } as const
  const lookup = async (requestId: string) => {
    const [row] = await db
      .select()
      .from(propertyEdits)
      .where(and(eq(propertyEdits.canvasId, canvasId), eq(propertyEdits.requestId, requestId)))
    return row
  }
  const previous = async () => request.check(await lookup(request.requestId))
  const repeat = await previous()
  if (repeat) return repeat
  if (host.busy?.()) return { kind: 'pending' } as const
  const { targetRequestId } = request
  const prior = targetRequestId ? await lookup(targetRequestId) : undefined
  let verified: PropertySnapshot['source'] | null | undefined
  if (source.length >= WORKER_THRESHOLD && source.includes(DOOP_ATTR.instance)) {
    const candidate = cachedPropertySource(canvasId, frameId, host.version, source, host.components)
    if (verifying >= MAX_PENDING_VERIFICATIONS) return { kind: 'pending' } as const
    verifying++
    try {
      const reply = await verify({
        canvasId,
        frameId,
        source,
        version: host.version,
        components: host.components,
        candidate,
      })
      chargeWorkerWork(reply)
      if (!reply.ok) {
        if (reply.reason) throw new WorkBudgetError('verify stored instances', canvasId, reply.reason)
        throw new Error(reply.message)
      }
      verified = reply.output
    } finally {
      verifying--
    }
    if (!isCurrent()) return (await previous()) ?? ({ kind: 'conflict' } as const)
  }
  const large = Math.max(source.length, host.length ?? 0) >= WORKER_THRESHOLD
  const { version, components } = host
  const snapshot = { canvasId, frameId, version, source, components }
  const patch = large
    ? await preparedOnWorker({ snapshot, principal, command: input, prior, verified }, host.lane ?? 'editor')
    : request.prepare(host, prior, verified)
  if (patch.kind !== 'ready' && patch.kind !== 'unchanged')
    return targetRequestId ? ((await previous()) ?? patch) : patch
  if (patch.kind === 'ready') await host.beforeLocks?.(patch)
  const race = new Error('Property request already committed')
  try {
    const dependencies = { ...patch, baseSource: source, isCurrent, beforeCommit: host.beforeCommit }
    const result = await withStoredComponents(dependencies, async (tx) => {
      if (request.check()) throw race
      if (targetRequestId) {
        if (!prior?.inverse) throw race
        const consumed = await tx
          .update(propertyEdits)
          .set({ inverse: null })
          .where(
            and(
              eq(propertyEdits.canvasId, canvasId),
              eq(propertyEdits.requestId, targetRequestId),
              eq(propertyEdits.inverse, prior.inverse),
              gt(propertyEdits.expiresAt, Date.now()),
            ),
          )
          .returning({ id: propertyEdits.requestId })
        if (!consumed.length) throw race
      }
      const version = patch.kind === 'ready' ? await write(tx, patch) : patch.baseVersion
      const receipt = request.receipt(patch, version)
      const [stored] = await tx
        .select({ version: frames.updatedAt, html: frames.html })
        .from(frames)
        .where(and(eq(frames.canvasId, canvasId), eq(frames.id, frameId)))
      if (stored?.version !== version || stored.html !== (receipt.changed ? patch.source : source))
        throw new Error('Property edit was not stored')
      await tx
        .delete(propertyEdits)
        .where(and(eq(propertyEdits.canvasId, canvasId), lte(propertyEdits.expiresAt, Date.now())))
      const inserted = await tx
        .insert(propertyEdits)
        .values({ canvasId, ...receipt })
        .onConflictDoNothing()
        .returning({ id: propertyEdits.requestId })
      if (!inserted.length || request.check()) throw race
      return { kind: 'committed', version, changed: receipt.changed } as const
    })
    if (result.kind === 'committed') return result.value
    return (await previous()) ?? result
  } catch (error) {
    if (error !== race) throw error
    return (await previous()) ?? ({ kind: 'conflict' } as const)
  }
}
