import type { Frame } from '../../shared/types'
import { api } from './api'
import { useStore } from './store'
import { useCamera } from './camera'
import { posthog } from './posthog'
import { recordCreate } from './history'

export function frameCenterPosition(
  viewport: { x: number; y: number; zoom: number },
  viewportSize: { width: number; height: number },
  frameSize: { width: number; height: number },
): { x: number; y: number } {
  return {
    x: Math.round((viewportSize.width / 2 - viewport.x) / viewport.zoom - frameSize.width / 2),
    y: Math.round((viewportSize.height / 2 - viewport.y) / viewport.zoom - frameSize.height / 2),
  }
}

/**
 * A new frame's default size. Written down once here and sent explicitly
 * with every create request below, so it can never quietly drift apart from
 * the placement math that centers around it - store.ts's own `?? 640` /
 * `?? 480` fallback exists only for callers that skip this helper (the MCP
 * tool, imports, etc.) and matches this value today, but the two used to be
 * two independent literals that happened to agree.
 */
export const DEFAULT_FRAME_SIZE = { width: 640, height: 480 } as const

/* Window dimensions include the app chrome and would push new frames below the visible center. */
export function stageViewportSize(): { width: number; height: number } {
  const rect = document.querySelector('.stage')?.getBoundingClientRect()
  return rect ? { width: rect.width, height: rect.height } : { width: window.innerWidth, height: window.innerHeight }
}

/**
 * Create a frame centered in the current view (issue #98), like Figma,
 * instead of always to the right of the right-most frame - which can be
 * off-screen on a large canvas. Pulled out of CanvasPage so the Stage-bounds
 * and viewport wiring driving the Layers panel's "New frame" has something to test directly, the
 * same way frameClipboard.ts's paste helpers already do.
 */
export async function createCenteredFrame(canvasId: string, name: string, html: string): Promise<Frame> {
  const { x, y } = frameCenterPosition(useCamera.getState().viewport, stageViewportSize(), DEFAULT_FRAME_SIZE)
  const frame = await api.createFrame(canvasId, {
    name,
    html,
    x,
    y,
    pageId: useStore.getState().activePageId ?? undefined,
    ...DEFAULT_FRAME_SIZE,
  })
  posthog.capture('frame_created')
  recordCreate(frame)
  return frame
}
