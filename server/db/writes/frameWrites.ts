import { swallow } from './lifecycle.ts'

/* A frame's row, asset refs, versions and deletion go to Postgres one at a time, in the order asked
   for. On connections of their own, a save that arrives after the deletion puts the row back, and a
   version is compared with one that is no longer the newest. */
const frameWrites = new Map<string, { canvasId: string; queued: Promise<unknown> }>()

/** Reports a failure itself: only a caller that needs the outcome awaits it. */
export function queueFrameWrite<T>(frameId: string, canvasId: string, work: () => Promise<T>): Promise<T> {
  const previous = frameWrites.get(frameId)?.queued ?? Promise.resolve()
  const queued = previous.then(work, work)
  frameWrites.set(frameId, { canvasId, queued })
  swallow(queued.finally(() => frameWrites.get(frameId)?.queued === queued && frameWrites.delete(frameId)))
  return queued
}

// Reserve every affected frame before waiting for any of them. Later saves read live frames,
// so after a refusal they must wait for the commit's rollback as well as the failed SQL.
export function queueFrameBatch(
  frames: ReadonlyMap<string, string>,
  write: () => Promise<void>,
  landing?: Promise<void>,
) {
  const ids = [...frames.keys()]
  const previous = ids.flatMap((id) => frameWrites.get(id)?.queued ?? [])
  const batch = Promise.allSettled(previous).then(write)
  const queued = (landing ?? batch).catch(() => {})
  for (const [id, canvasId] of frames) frameWrites.set(id, { canvasId, queued })
  swallow(
    queued.finally(() => {
      for (const id of ids) if (frameWrites.get(id)?.queued === queued) frameWrites.delete(id)
    }),
  )
  return batch
}

/** Settles once every queued write of the frames the filter picks has landed. */
export function pendingFrameWrites(pick: (frameId: string, canvasId: string) => boolean) {
  const queued = [...frameWrites].filter(([frameId, e]) => pick(frameId, e.canvasId)).map(([, e]) => e.queued)
  return Promise.allSettled(queued)
}

export const framesBeingWritten = () => frameWrites.size
export const isFrameBeingWritten = (frameId: string) => frameWrites.has(frameId)

export function hasFrameWrites(canvasId: string) {
  for (const queued of frameWrites.values()) if (queued.canvasId === canvasId) return true
  return false
}
