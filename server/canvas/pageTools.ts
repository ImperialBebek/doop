import { checkFrameMetaPatch, type FrameMetaPatch, type FrameMetaRefusal } from '../../shared/frameFields.ts'
import * as actions from './actions.ts'
import { PageLimitError } from './store.ts'
import { canvasPages, framePageId, samePages } from '../../shared/pages.ts'
import type { Actor, Canvas, CanvasPageInfo } from '../../shared/types.ts'

/**
 * The page tools every agent gets, whether it connects over MCP
 * (server/agents/mcp.ts) or runs in the server (server/agents/resident.ts): one set of
 * checks for adding a page, saving the page list and moving a frame, so the
 * two surfaces cannot drift apart.
 */

export type PageToolResult<T> = { ok: true; value: T } | { ok: false; error: string }

export type { FrameMetaPatch } from '../../shared/frameFields.ts'

/** The canvas's pages as a tool reports them: id and name, in order. */
export function pageList(canvas: Canvas): CanvasPageInfo[] {
  return canvasPages(canvas).map(({ id, name }) => ({ id, name }))
}

function pageListText(canvas: Canvas): string {
  return pageList(canvas)
    .map((page) => `${page.id} ("${page.name}")`)
    .join(', ')
}

/** Add an empty page at the end of the canvas. */
export function addPage(
  canvasId: string,
  name: string,
  actor: Actor,
): PageToolResult<{ page: CanvasPageInfo; pages: CanvasPageInfo[] }> {
  try {
    const created = actions.createCanvasPage(canvasId, name, actor)
    return created ? { ok: true, value: created } : { ok: false, error: 'canvas not found' }
  } catch (e) {
    if (e instanceof PageLimitError) return { ok: false, error: e.message }
    throw e
  }
}

export function savePages(
  canvas: Canvas,
  expected: unknown,
  pages: CanvasPageInfo[],
  actor: Actor,
): PageToolResult<CanvasPageInfo[]> {
  if (!samePages(expected, canvasPages(canvas)))
    return { ok: false, error: `Pages changed. The pages are now: ${pageListText(canvas)}. Retry with that list.` }
  const retained = new Set(pages.map((page) => page.id))
  if (retained.size !== pages.length) return { ok: false, error: 'Page IDs must be unique' }
  const stranded = canvas.frames.find((f) => !retained.has(framePageId(canvas, f)))
  if (stranded)
    return {
      ok: false,
      error: `Move frames before deleting their page: "${stranded.name}" (${stranded.id}) is still on it — move it with update_frame's pageId`,
    }
  const occupied = canvasPages(canvas).find((page) => page.sections?.length && !retained.has(page.id))
  if (occupied)
    return {
      ok: false,
      error: `Remove the sections on "${occupied.name}" (${occupied.id}) with delete_section before deleting the page.`,
    }
  return { ok: true, value: actions.setCanvasPages(canvas.id, pages, actor) }
}

/** A frame metadata patch as the store takes it (shared/frameFields.ts `checkFrameMetaPatch`):
 *  unset fields dropped, the page checked against the canvas and the rotation normalised.
 *  Empty is refused unless `allowEmpty` (a fit adds the height afterwards). */
export function checkFrameMeta(
  canvas: Canvas,
  patch: FrameMetaPatch,
  { allowEmpty = false } = {},
): PageToolResult<FrameMetaPatch> {
  const checked = checkFrameMetaPatch(
    patch,
    canvasPages(canvas).map((page) => page.id),
  )
  if ('patch' in checked) return { ok: true, value: checked.patch }
  if (allowEmpty && checked.refusal.kind === 'nothing') return { ok: true, value: {} }
  return { ok: false, error: frameMetaError(checked.refusal, canvas) }
}

/** A refused metadata patch in the words the tools answer it with. */
export function frameMetaError(refusal: FrameMetaRefusal, canvas: Canvas): string {
  switch (refusal.kind) {
    case 'nothing':
      return 'nothing to update'
    case 'unknown_page':
      return `no page ${refusal.pageId} on this canvas — the pages are: ${pageListText(canvas)}`
    case 'bad_rotation':
      return 'rotation must be a finite number of degrees'
  }
}
