import {
  DEFAULT_FRAME_STATUSES,
  statusView,
  type FrameStatus,
  type FrameStatusView,
} from '../../../shared/frameStatuses.ts'
import type { Frame } from '../../../shared/types.ts'
import { store } from '../store.ts'
import { heldWorkspace } from '../heldWorkspaces.ts'

/** The statuses an open canvas offers: its workspace's, or the defaults on a personal canvas. */
export function frameStatusesFor(canvasId: string): FrameStatus[] {
  const workspaceId = store.getCanvas(canvasId)?.workspaceId
  if (!workspaceId) return [...DEFAULT_FRAME_STATUSES]
  const held = heldWorkspace(workspaceId)
  /* never the defaults instead: a team's own statuses would read as unknown */
  if (!held) throw new Error(`the workspace of canvas ${canvasId} is not held: open the canvas first (store.open)`)
  return held.frameStatuses
}

/** A frame's status as agents read it (shared/frameStatuses.ts statusView),
 *  against its canvas's statuses; the defaults for a frame not on a canvas. */
export function frameStatusView(frame: { canvasId?: string; approval?: Frame['approval'] }): FrameStatusView {
  return statusView(frame.approval, frame.canvasId ? frameStatusesFor(frame.canvasId) : DEFAULT_FRAME_STATUSES)
}
