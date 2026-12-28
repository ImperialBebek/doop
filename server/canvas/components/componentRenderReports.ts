import type { WakeNotify } from '../../../shared/frameWake.ts'
import { workerFallbacks, type FrameView, type WorkerFallback } from '../../../shared/frameViews.ts'
import { isActorCanvas } from '../actor/actorCanvasRegistry.ts'
import { capture } from '../../ops/analytics.ts'
import { reportLimiter, SERVER_DISTINCT_ID } from '../../ops/errorReports.ts'

type Reason =
  | 'lost'
  | 'revived'
  | 'left-behind'
  | 'failed'
  | 'unreadable'
  | 'too-large'
  | 'source-verification'
  | 'unavailable'
  | WorkerFallback
const slots = {
  component_reference_missing: reportLimiter(),
  component_render_failed: reportLimiter(),
  component_render_fallback: reportLimiter(),
}

// A missing reference can be arbitrary authored text. Only report generated IDs.
// The actor render worker has its own isolate and no canvas registry.
export function reportRender(
  canvasId: string,
  frameId: string,
  reason: Reason,
  componentId?: string,
  actor = isActorCanvas(canvasId),
) {
  try {
    const event =
      reason === 'lost'
        ? 'component_reference_missing'
        : reason === 'failed' || reason === 'unreadable' || reason === 'too-large' || reason === 'unavailable'
          ? 'component_render_failed'
          : 'component_render_fallback'
    const fields = {
      canvas_id: canvasId,
      frame_id: frameId,
      storage: actor ? 'actor' : 'server',
      reason,
      ...(componentId && /^c[a-z0-9]{9}$/.test(componentId) ? { component_id: componentId } : {}),
    }
    const suppressed = slots[event](JSON.stringify(fields), Date.now())
    if (suppressed === null) return
    const properties = { ...fields, suppressed }
    console.error('[frames]', event, JSON.stringify(properties))
    capture(SERVER_DISTINCT_ID, event, { ...properties, $process_person_profile: false })
  } catch {
    // A telemetry failure must never change the rendered document.
  }
}

export function renderNotices(canvasId: string, frameId: string, actor = isActorCanvas(canvasId)): WakeNotify {
  return (_, notice) => {
    // "placeheld" accompanies "failed". Report the underlying failure once.
    if (notice.kind !== 'placeheld')
      reportRender(canvasId, frameId, notice.kind, 'id' in notice ? notice.id : undefined, actor)
  }
}

// Only actual views returned to an authorized reader. Missing IDs may be arbitrary
// client input, and an intentional server expansion is not a worker failure.
export function reportViewResults(canvasId: string, views: FrameView[], retry?: string) {
  const fallback = workerFallbacks.find((reason) => reason === retry)
  for (const view of views) {
    if (view.kind === 'missing') continue
    if (fallback) reportRender(canvasId, view.frameId, fallback)
    if (view.kind === 'too-large' || view.kind === 'unavailable') reportRender(canvasId, view.frameId, view.kind)
  }
}
