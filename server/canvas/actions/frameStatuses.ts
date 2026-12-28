import {
  DEFAULT_FRAME_STATUSES,
  statusView,
  type FrameStatus,
  type FrameStatusView,
} from '../../../shared/frameStatuses.ts'
import type { Frame } from '../../../shared/types.ts'
import { store } from '../store.ts'
import { frameStatusesOf } from '../../workspaces/workspaces.ts'

/** The statuses a frame's canvas offers: its workspace's, or the defaults. */
export function frameStatusesFor(canvasId: string): FrameStatus[] {
  return frameStatusesOf(store.getCanvas(canvasId)?.workspaceId)
}

/** A frame's status as agents read it (shared/frameStatuses.ts statusView),
 *  against its canvas's statuses; the defaults for a frame not on a canvas. */
export function frameStatusView(frame: { canvasId?: string; approval?: Frame['approval'] }): FrameStatusView {
  return statusView(frame.approval, frame.canvasId ? frameStatusesFor(frame.canvasId) : DEFAULT_FRAME_STATUSES)
}
