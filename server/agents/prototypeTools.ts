import { env } from '../env.ts'
import * as actions from '../canvas/actions.ts'
import { canvasPages, framePageId, pageFrames } from '../../shared/pages.ts'
import {
  actionString,
  flowStartFrame,
  overlayValues,
  prototypeLinks,
  sectionEntryFrame,
  targetsFrame,
  triggerString,
  sectionAction,
} from '../../shared/prototype.ts'
import type { Actor, Canvas, CanvasPageInfo } from '../../shared/types.ts'
import { pageSectionContents } from '../../shared/sectionGeometry.ts'
import { frameMeta } from '../canvas/frames/frameHtml.ts'
import { indexedPrototype } from '../canvas/prototypeIndex.ts'

/**
 * The prototype tools every agent gets, whether it connects over MCP
 * (server/agents/mcp.ts) or runs in the server (server/agents/resident.ts): one reading of
 * the wiring and one way to move a page's flow start, so the two surfaces
 * cannot drift apart. See .context/reference/prototypes.md.
 */

export function prototypeUrl(canvasId: string, pageId?: string): string {
  const url = `${env.BETTER_AUTH_URL}/c/${canvasId}/proto`
  return pageId === undefined ? url : `${url}?page=${encodeURIComponent(pageId)}`
}

function snapshotPage(canvas: Canvas, page: CanvasPageInfo) {
  const start = flowStartFrame(canvas, page.id)
  const sections = page.sections?.map((section) => ({ ...section })) ?? []
  return {
    id: page.id,
    name: page.name,
    prototype_url: prototypeUrl(canvas.id, page.id),
    startFrameId: start?.id ?? null,
    startIsExplicit: !!page.startFrameId && page.startFrameId === start?.id,
    sections,
    frames: sections.length
      ? pageFrames(canvas, page.id)
          .filter((f) => !f.hidden)
          .map(frameMeta)
      : [],
  }
}

export async function prototypeReport(canvas: Canvas) {
  const names = new Map(canvas.frames.map((f) => [f.id, f.name]))
  const snapshots = canvasPages(canvas).map((page) => snapshotPage(canvas, page))
  const scan = await indexedPrototype(canvas)
  const targets = new Map<string, { name: string; startFrameId: string | null }>()
  const pages = snapshots.map(({ sections, frames, ...page }) => {
    const visible = frames.filter((frame) => !scan.standalone.has(frame.id))
    const startId = (page.startIsExplicit && page.startFrameId) || undefined
    const flows = pageSectionContents(sections, visible).map(({ sections: branch, parent, frames }) => {
      const { id, name } = branch[0]!
      const entry = sectionEntryFrame(frames, startId)
      const action = sectionAction({ pageId: page.id, sectionId: id })
      const target = {
        id,
        name,
        parentSectionId: parent?.id ?? null,
        startFrameId: entry?.id ?? null,
        screenCount: frames.length,
        action,
        prototype_url: entry ? page.prototype_url + '&section=' + encodeURIComponent(id) : null,
      }
      targets.set(action, target)
      return target
    })
    return { ...page, sections: flows }
  })
  const links = prototypeLinks(scan, (section) => {
    const target = targets.get(sectionAction(section))
    if (!target) return 'target section ' + section.sectionId + ' does not exist on page ' + section.pageId
    if (!target.startFrameId) return 'target section ' + section.sectionId + ' has no visible screens'
  })
  return {
    prototype_url: prototypeUrl(canvas.id),
    pages,
    interactions: links.map((link) => ({
      frameId: link.fromFrameId,
      frameName: names.get(link.fromFrameId),
      element: link.element,
      on: triggerString(link.interaction),
      action: actionString(link.interaction),
      ...(targetsFrame(link.interaction) ? { targetName: names.get(link.interaction.target) ?? null } : {}),
      ...(link.interaction.section
        ? { targetName: targets.get(sectionAction(link.interaction.section))?.name ?? null }
        : {}),
      transition: link.interaction.transition,
      duration: link.interaction.duration,
      /* an overlay's settings that differ from the defaults, as its attributes say them */
      ...(Object.keys(overlayValues(link.interaction)).length ? { overlay: overlayValues(link.interaction) } : {}),
      ...(link.problem ? { problem: link.problem } : {}),
    })),
  }
}

export type FlowStartResult = { ok: true; pages: CanvasPageInfo[]; pageId: string } | { ok: false; error: string }

/**
 * Point a page's flow at a frame, or clear it with null. The page defaults to
 * the frame's own page (the first page when clearing); a frame on another
 * page, or one that does not exist, is refused.
 */
export function setPrototypeStart(
  canvas: Canvas,
  pageId: string | undefined,
  frameId: string | null,
  actor: Actor,
): FlowStartResult {
  const frame = frameId ? canvas.frames.find((f) => f.id === frameId) : undefined
  if (frameId && !frame)
    return { ok: false, error: `no frame ${frameId} on canvas ${canvas.id} — use a frame id from the canvas` }
  const pages = canvasPages(canvas)
  const page = pageId ?? (frame ? framePageId(canvas, frame) : pages[0]!.id)
  if (!pages.some((p) => p.id === page)) return { ok: false, error: `no page ${page} on canvas ${canvas.id}` }
  if (frame && framePageId(canvas, frame) !== page)
    return { ok: false, error: 'the start frame must be on the same page' }
  const saved = actions.setFlowStart(canvas.id, page, frame?.id ?? null, actor)
  if (!saved) return { ok: false, error: `canvas ${canvas.id} not found` }
  return { ok: true, pages: saved, pageId: page }
}
