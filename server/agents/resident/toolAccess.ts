import type Anthropic from '@anthropic-ai/sdk'
import { store } from '../../canvas/store.ts'
import { isCompactCanvasView } from '../canvasOverview.ts'
import { loadOutlines } from '../../canvas/frames/frameOutlines.ts'
import { settleForRead } from '../../canvas/frames/propagation.ts'
import { canvasRole } from '../../workspaces/access.ts'
import { roleAllows } from '../../../shared/canvasRole.ts'
import type { RunState } from './runState.ts'

/* access is read from Postgres by the canvas's id alone (no role for a canvas with no row): the canvas itself is
   loaded afterwards, where a read that fails is the tool's error (withCanvasHeld) */
export async function canReadCanvas(userId: string, canvasId: string): Promise<boolean> {
  return roleAllows(await canvasRole(userId, { id: canvasId }), 'view')
}

export async function canEditCanvas(userId: string, canvasId: string): Promise<boolean> {
  return roleAllows(await canvasRole(userId, { id: canvasId }), 'edit')
}

/** Whose access a run reads other canvases with: the person who asked, else the account the run is billed to (an
 *  automation nobody asked for). */
export function readerOf(runState: RunState): string | undefined {
  return runState.requesterId ?? runState.payerId
}

/** The tools that may read a canvas other than the run's: one its reader can view, named by canvas_id or by a frame
 *  on it. They only read; every other tool works on the run's canvas alone. */
const READS_ELSEWHERE = new Set([
  'get_frame_images',
  'get_canvas',
  'list_sections',
  'get_section_handoff',
  'get_tokens',
  'screenshot_frame',
  'inspect_frame',
  'get_frame_html',
])

/** What a read answers for a frame it may not look at, the same whether the frame is missing or out of reach. A frame
 *  of another canvas is known once that canvas is read: an actor canvas's newest frames are listed only by its actor
 *  (server/canvas/store.ts `loadPages`), which get_canvas opens. */
export const FRAME_NOT_READABLE =
  'frame not found on this canvas or on one the person you work for can view. For a frame on another canvas, call get_canvas with that canvas_id first, then use a frame id it lists.'

/** The other canvas a call reads, if it reads one: the canvas it names, or the canvas of the frame it names (found by
 *  the frame's row when that canvas is not in memory: store.openFrame). */
export async function canvasReadElsewhere(tool: string, input: unknown, canvasId: string): Promise<string | undefined> {
  if (!READS_ELSEWHERE.has(tool) || typeof input !== 'object' || input === null) return undefined
  const { canvas_id: named, frame_id: frameId } = input as Record<string, unknown>
  const other =
    typeof named === 'string'
      ? named
      : typeof frameId === 'string'
        ? (store.getFrame(frameId) ?? (await store.openFrame(frameId).catch(() => undefined)))?.canvasId
        : undefined
  return other && other !== canvasId ? other : undefined
}

/** A call that reads another canvas, run with that canvas in memory and held, as MCP holds the canvases a call names
 *  (server/agents/toolLoads.ts). The run's own canvas is held for its whole sweep. */
export async function withCanvasHeld(
  otherId: string | undefined,
  tool: string,
  run: () => Promise<Anthropic.ToolResultBlockParam>,
  fail: (msg: string) => Anthropic.ToolResultBlockParam,
  input: Record<string, unknown>,
): Promise<Anthropic.ToolResultBlockParam> {
  if (!otherId) return run()
  try {
    if (tool === 'get_tokens' && typeof input.impact_of === 'string') await store.open(otherId)
    else if (
      tool === 'list_sections' ||
      tool === 'get_section_handoff' ||
      (tool === 'get_canvas' && isCompactCanvasView(input.view))
    )
      await store.loadPages(otherId, [])
    else if (tool === 'get_canvas') await loadOutlines(otherId)
    else await store.load(otherId)
  } catch {
    /* an actor canvas whose actor does not answer: the read fails, never an empty canvas */
    return fail(`canvas ${otherId} could not be read just now; try again shortly`)
  }
  const release = store.hold(otherId)
  try {
    await settleForRead(tool, [otherId])
    return await run()
  } finally {
    release()
  }
}
