import { afterCommit, atomic, detached, stand, storeRow, transaction } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import { accessWrite } from '../../workspaces/accessReads.ts'
import * as thumbs from '../../render/thumbs.ts'
import { forgetLibrary } from '../components/componentLibrary.ts'
import type { Actor } from '../../../shared/types.ts'
import { broadcast, logActivity } from './effects.ts'
import { forgetFrameHistory } from './versions.ts'
import { dropMemoryLogs } from './memory.ts'
import { dropTaskLogs } from './taskLog.ts'
import { dropComments } from './commentLog.ts'

/** Remove a canvas with everything attached to it; viewers are told to leave. An operation of its
 *  own, awaited: its rows and invites are gone when this answers, so nobody keeps access to it; when
 *  Postgres does not take that, nothing changes and the error goes to the caller (AccessNotSaved).
 *  It leaves memory first, so nothing is changed on it while its rows go. */
export async function deleteCanvas(canvasId: string): Promise<boolean> {
  if (!store.getCanvas(canvasId)) return false
  const deletion = async () => {
    storeRow(canvasId, (rows) => persist.deleteCanvasRows(rows, canvasId))
    return dropCanvas(canvasId)
  }
  stand()
  return accessWrite(detached(() => transaction(deletion)))
}

/** A canvas whose row is deleted already: the copy this server holds goes, and its viewers are told
 *  to leave. False when the server does not hold it. */
export const dropCanvas = atomic(function dropCanvas(canvasId: string): boolean {
  /* one not in memory (never opened since boot, or left idle) has no copy here, and is not taken in
     by an open that was reading it */
  const c = store.deleteCanvas(canvasId)
  forgetLibrary(canvasId)
  if (!c) return false
  for (const f of c.frames) {
    afterCommit(() => thumbs.purge(f.id))
    forgetFrameHistory(f.id)
  }
  broadcast(canvasId, { type: 'canvas:deleted' })
  dropTaskLogs(canvasId)
  dropComments(canvasId)
  dropMemoryLogs(canvasId)
  return true
})

/** "Set as thumbnail": the frame the canvas is previewed by on dashboards, or
 *  null to go back to the default (its first frame). Undefined when the canvas
 *  or the frame on it is gone. */
export function setCanvasThumbnail(canvasId: string, frameId: string | null, actor: Actor) {
  const canvas = store.setThumbnail(canvasId, frameId)
  if (!canvas) return undefined
  broadcast(canvasId, { type: 'canvas:thumbnail', frameId, actor })
  const frame = frameId ? store.getFrame(frameId) : undefined
  logActivity(
    canvasId,
    actor,
    frame ? `set “${frame.name}” as the canvas thumbnail` : 'reset the canvas thumbnail',
    frame?.id,
  )
  return canvas
}

export function renameCanvas(canvasId: string, name: string, actor: Actor) {
  /* the same name changes nothing, so nobody is told it did */
  const current = store.getCanvas(canvasId)
  if (current?.name === name) return current
  const canvas = store.renameCanvas(canvasId, name)
  if (!canvas) return undefined
  broadcast(canvasId, { type: 'canvas:renamed', name, actor })
  logActivity(canvasId, actor, `renamed the canvas to “${name}”`)
  return canvas
}
