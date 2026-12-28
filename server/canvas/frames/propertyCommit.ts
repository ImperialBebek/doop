/** The database holds row locks, but the legacy writer can still change
 * memory synchronously. Close that gap from the final generation check
 * through COMMIT. No lock is held while waiting for an earlier save. */
const committing = new Map<string, Promise<void>>()

export function pendingPropertyCommit(canvasId: string) {
  return committing.get(canvasId)
}

export class PropertyCommitPending extends Error {
  constructor() {
    super('A component edit is being saved. Retry this change.')
  }
}

/** Commands wait at dispatch. A writer already in flight (e.g. a worker
 * result) must instead retry with a fresh view of the frame. */
export function checkPropertyCommit(canvasId: string) {
  if (committing.has(canvasId)) throw new PropertyCommitPending()
}

export function holdPropertyCommit(canvasId: string) {
  checkPropertyCommit(canvasId)
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  committing.set(canvasId, promise)
  return () => {
    committing.delete(canvasId)
    resolve()
  }
}
