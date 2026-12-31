import { beginMutation } from './editorMutation'
import { editorSession } from './editorSession'
import type { Frame } from '../../shared/types'
import { api, ApiError } from './api'
import { dropFrameUpdate, recordUpdate, recordUpdates, trackSave, type FrameUpdate } from './history'
import { t } from './i18n'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { watchFrameFlags } from './theirSaves'

/** Ordinary edits keep their optimistic value on failure. A late rollback of
 *  HTML or geometry could overwrite another edit. Report the first failure
 *  per command, and keep every request visible to undo until it settles. */
function persist(changes: FrameUpdate[]) {
  const mutation = beginMutation()
  for (const { frameId, after } of changes) {
    /* A straight frame stores no rotation. JSON would drop an undefined field. */
    const patch = 'rotation' in after && after.rotation === undefined ? { ...after, rotation: 0 } : after
    mutation.submit(api.updateFrame(frameId, patch), {
      failure: { what: t('inspector.saveFailed'), frameId },
    })
  }
}

/** Consecutive typing can share one undo step. A discrete command gets its own. */
export function commitFrameEdit(
  frameId: string,
  before: FrameUpdate['before'],
  after: FrameUpdate['after'],
  discrete = false,
) {
  recordUpdate(frameId, before, after, discrete)
  useStore.getState().patchFrameLocal(frameId, after)
  persist([{ frameId, before, after }])
}

function applyBatch(changes: FrameUpdate[]) {
  const entry = recordUpdates(changes)
  useStore.getState().patchFramesLocal(Object.fromEntries(changes.map(({ frameId, after }) => [frameId, after])))
  return entry
}

/** A single command such as align or replace all. Publish one store change
 *  and one undo step, even when many frames are involved. */
export function commitFrameBatch(changes: FrameUpdate[]) {
  if (!changes.length) return
  applyBatch(changes)
  persist(changes)
}

/** A pointer gesture has already applied its final preview to the store. */
export function commitFrameGesture(changes: FrameUpdate[], discrete = false) {
  const [first] = changes
  if (!first) return
  if (changes.length === 1) recordUpdate(first.frameId, first.before, first.after, discrete)
  else recordUpdates(changes)
  persist(changes)
}

type FlagWrite = {
  value: boolean
  entry: ReturnType<typeof recordUpdates>
  result: 'pending' | 'saved' | 'failed'
  savedAt?: number
}
export type FlagQueue = {
  version: number
  confirmed: boolean
  confirmedAt: number
  room: ReturnType<typeof watchFrameFlags>
  writes: FlagWrite[]
}

/** Send toggles immediately, but reconcile them in click order. A rejected
 *  toggle can have an optimistic predecessor that was also rejected. */
export function commitFrameFlag(
  frames: Frame[],
  key: 'hidden' | 'locked',
  value: boolean,
  failure: (frame: Frame) => string,
) {
  const changed = frames.filter((frame) => !!frame[key] !== value)
  if (!changed.length) return
  const changes = changed.map((frame) => ({ frameId: frame.id, before: { [key]: !value }, after: { [key]: value } }))
  const session = editorSession()
  const pendingFlags = session.flags
  const entry = applyBatch(changes)
  for (const [i, change] of changes.entries()) {
    const frame = changed[i]!
    const id = key + ':' + frame.id
    const previous = pendingFlags.get(id)
    const queue: FlagQueue =
      previous?.version === frame.updatedAt
        ? previous
        : {
            version: frame.updatedAt,
            confirmed: !value,
            confirmedAt: frame.updatedAt,
            room: watchFrameFlags(frame.id),
            writes: [],
          }
    const write: FlagWrite = { value, entry, result: 'pending' }
    queue.writes.push(write)
    pendingFlags.set(id, queue)

    const settle = (result: 'saved' | 'failed', error?: unknown) => {
      write.result = result
      const latest = queue.writes.at(-1)!
      const state = useStore.getState()
      const active = !session.disposed && state.canvas?.id === frame.canvasId
      const current = state.canvas?.frames.find((f) => f.id === frame.id)
      const newer = current && current.updatedAt > queue.version
      const isOurs = pendingFlags.get(id) === queue
      const stands = active && isOurs && !!current && !newer && current[key] === latest.value
      while (queue.writes.length && queue.writes[0]!.result !== 'pending') {
        const next = queue.writes.shift()!
        if (next.result === 'failed') {
          if (active) dropFrameUpdate(next.entry, frame.id)
          continue
        }
        /* A rename after our save carries our value. Only edits before
           the save can tell us what undo should restore. */
        const prior = queue.room.between(queue.confirmedAt, next.savedAt ?? Infinity)
        const before = prior ? !!prior[key] : queue.confirmed
        if (active && next.value === before) dropFrameUpdate(next.entry, frame.id)
        queue.confirmed = next.value
        queue.confirmedAt = next.savedAt ?? queue.confirmedAt
      }
      if (!queue.writes.length) queue.room.stop()
      if (isOurs && !queue.writes.length) pendingFlags.delete(id)
      if (result === 'failed') {
        const { id: frameId, canvasId } = frame
        tellEditFailed(failure(frame), { error, frameId, canvasId, shown: stands && write === latest })
      }
      if (stands && !queue.writes.length && latest.value !== queue.confirmed) {
        state.patchFrameLocal(frame.id, { [key]: queue.confirmed })
      }
    }
    trackSave(
      api.updateFrame(frame.id, change.after).then(
        (saved) => {
          write.savedAt = saved?.updatedAt
          settle('saved')
        },
        (error: unknown) => settle('failed', error),
      ),
    )
  }
}

export function frameConflict(error: unknown): Frame | undefined {
  return error instanceof ApiError && error.status === 409 ? (error.body.frame as Frame | undefined) : undefined
}

/** A crop, path edit or drawing move inside the drawing queue commits only
 *  against the version it read. Never revive a deleted frame or replace a
 *  newer broadcast with the reply. The queue reports errors to the user. */
export async function commitVersionedFrame(
  frame: Frame,
  patch: FrameUpdate['after'],
  session = editorSession(),
): Promise<Frame> {
  const current = () => {
    const canvas = useStore.getState().canvas
    if (!session.disposed && canvas?.id === frame.canvasId) return canvas.frames.find((f) => f.id === frame.id)
  }
  let saved: Frame
  try {
    saved = await api.updateFrame(frame.id, patch, frame.updatedAt)
  } catch (error) {
    const remote = frameConflict(error)
    const local = current()
    if (remote?.id === frame.id && remote.canvasId === frame.canvasId && local && remote.updatedAt > local.updatedAt)
      useStore.getState().upsertFrame(remote, { theirs: true })
    throw error
  }
  const local = current()
  if (local) {
    if (local.updatedAt <= saved.updatedAt) useStore.getState().upsertFrame(saved)
    recordUpdates([{ frameId: frame.id, before: frame, after: patch }])
  }
  return saved
}
