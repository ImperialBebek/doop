import { reportError } from '../../ops/errorReports.ts'
import { WRITE_RETRIES_MS, noteFailedWrite, pause } from './lifecycle.ts'

/*
 * Writes to one component row go one at a time, and only the latest state waits: a create
 * saves a blank definition and then the filled one, and on a pooled connection two
 * fire-and-forget upserts land in either order. The blank one landing last left a hollow
 * row that the next boot loaded as the component. A write
 * that fails is retried while nothing newer waits, and logged when it gives up.
 */
interface ComponentQueue {
  next: (() => Promise<unknown>) | undefined
  drained: Promise<void>
}

const componentWrites = new Map<string, ComponentQueue>()
/** components whose last write was given up: memory holds what their rows lack, until a later write lands */
const componentsUnfiled = new Set<string>()

export function queueComponentWrite(canvasId: string, id: string, write: () => Promise<unknown>) {
  const key = `${canvasId}\0${id}`
  const queued = componentWrites.get(key)
  if (queued) {
    queued.next = write
    return
  }
  const queue: ComponentQueue = { next: write, drained: Promise.resolve() }
  componentWrites.set(key, queue)
  queue.drained = drainComponentWrites(key, queue)
}

async function drainComponentWrites(key: string, queue: ComponentQueue) {
  try {
    for (let write = queue.next; write; write = queue.next) {
      queue.next = undefined
      await writeWithRetries(key, write, queue)
    }
  } finally {
    componentWrites.delete(key)
  }
}

async function writeWithRetries(key: string, write: () => Promise<unknown>, queue: ComponentQueue) {
  for (let attempt = 0; ; attempt++) {
    try {
      await write()
      componentsUnfiled.delete(key)
      return
    } catch (error) {
      const wait = WRITE_RETRIES_MS[attempt]
      /* a newer state is waiting: it replaces this one, so this one need not land (nor is given up) */
      noteFailedWrite('components', !queue.next && wait === undefined)
      if (queue.next) return
      if (wait === undefined) {
        console.error(`[db] component write failed for good: ${key.replace('\0', '/')}`)
        reportError(error, { where: 'db.components.write_lost' })
        componentsUnfiled.add(key)
        return
      }
      console.error(`[db] component write failed, retrying in ${wait}ms: ${key.replace('\0', '/')}`, error)
      await pause(wait)
      if (queue.next) return
    }
  }
}

/** Is a component write of this canvas queued, in flight, or given up with no later one landed?
 *  Then memory holds revisions the table does not have. */
export function componentWritePending(canvasId: string): boolean {
  const prefix = `${canvasId}\0`
  for (const key of componentWrites.keys()) if (key.startsWith(prefix)) return true
  for (const key of componentsUnfiled) if (key.startsWith(prefix)) return true
  return false
}

/** Every queued component write, settled: what a canvas delete waits for (so a queued save
 *  cannot put a row back afterwards), and what a test awaits. */
export function pendingComponentWrites(canvasId?: string): Promise<unknown> {
  const prefix = canvasId === undefined ? '' : `${canvasId}\0`
  return Promise.allSettled(
    [...componentWrites].filter(([key]) => key.startsWith(prefix)).map(([, queue]) => queue.drained),
  )
}

export const componentCount = () => componentWrites.size

/** Wait only for the definitions this edit needs. A drained queue can still have
 * failed, so the transaction must verify the actual rows before using them. */
export async function waitForComponents(canvasId: string, ids: readonly string[]) {
  await Promise.all(ids.map((id) => componentWrites.get(`${canvasId}\0${id}`)?.drained ?? Promise.resolve()))
}
