import type { Frame } from '../../shared/types'
import { DEFAULT_FRAME_STATUSES, isSignOff, type FrameStatus } from '../../shared/frameStatuses'
import { api, errorMessage } from './api'
import { beginMutation } from './editorMutation'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { useFrameSaves } from './frameSaves'

/** The open canvas's frame statuses: its workspace's, or the defaults. */
export function useFrameStatuses(): readonly FrameStatus[] {
  return useStore((s) => s.canvas?.frameStatuses) ?? DEFAULT_FRAME_STATUSES
}

/** Move frames to a status. Waits for server confirmation: a sign-off must
 *  never appear to succeed offline, and a frame with changes still saving or
 *  streaming is never signed off. */
export function setFramesStatus(frames: Frame[], status: FrameStatus): Promise<void> {
  const mutation = beginMutation(frames[0]?.canvasId)
  return mutation.track(saveBatch())

  async function saveBatch() {
    let saved = 0
    let failed: { what: string; error?: unknown; frameId: string } | undefined
    for (const frame of frames) {
      if (!mutation.current()) break
      if (
        isSignOff(status.category) &&
        (useFrameSaves.getState().pending[frame.id] || useStore.getState().streams[frame.id])
      ) {
        failed = { what: 'Wait for changes to finish saving before approving.', frameId: frame.id }
        continue
      }
      try {
        const updated = await api.setFrameStatus(frame.id, status.id, frame.updatedAt)
        if (!mutation.current()) break
        const current = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
        // A newer websocket update may arrive before this response. Keep it.
        if (current && current.updatedAt <= updated.updatedAt) {
          useStore.getState().patchFrameLocal(frame.id, {
            approval: updated.approval,
            updatedAt: updated.updatedAt,
            updatedBy: updated.updatedBy,
          })
        }
        saved++
      } catch (err) {
        failed = { what: 'Couldn’t update the status. Please try again.', error: err, frameId: frame.id }
      }
    }
    if (failed) {
      const prefix = saved ? `${saved} of ${frames.length} screens updated. ` : ''
      tellEditFailed(failed.what, {
        error: failed.error,
        frameId: failed.frameId,
        canvasId: frames[0]?.canvasId,
        says: prefix + errorMessage(failed.error, failed.what),
        shown: mutation.current(),
      })
    }
  }
}
