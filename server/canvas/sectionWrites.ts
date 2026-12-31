import type { z } from 'zod'
import { canvasPages } from '../../shared/pages.ts'
import { applySectionChanges, MAX_SECTIONS } from '../../shared/sectionWrites.ts'
import type { Actor, Canvas, CanvasSection } from '../../shared/types.ts'
import * as actions from './actions.ts'
import { runCanvasWrite, settleSectionMove } from './canvasWrites.ts'
import type { sectionEdit } from '../../shared/sectionSchemas.ts'

type Result =
  | { ok: true; sections: CanvasSection[] }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; sections?: CanvasSection[] }

const uncertain = new WeakSet<Canvas>()

export async function writeSections(
  canvas: Canvas,
  pageId: string,
  edit: z.output<typeof sectionEdit>,
  actor: Actor,
): Promise<Result> {
  if (uncertain.has(canvas)) {
    await settleSectionMove(canvas.id)
    uncertain.delete(canvas)
  }
  const page = canvasPages(canvas).find((p) => p.id === pageId)
  if (!page) return { ok: false, status: 404, error: 'page not found' }
  const current = page.sections ?? []
  const sections = applySectionChanges(current, edit.changes)
  if (!sections) return { ok: false, status: 409, error: 'Sections changed. Please try again.', sections: current }
  if (page.sectionHandoffs?.some((record) => !sections.some((s) => s.id === record.sectionId)))
    return { ok: false, status: 403, error: 'An approver must clear the handoff before removing this section.' }
  if (sections.length > MAX_SECTIONS)
    return { ok: false, status: 400, error: `A page holds at most ${MAX_SECTIONS} sections.` }
  if (edit.frames.length) {
    uncertain.add(canvas)
    const moved = await runCanvasWrite(canvas.id, { type: 'move-frames', pageId, frames: edit.frames, sections, actor })
    uncertain.delete(canvas)
    if (!moved) return { ok: false, status: 409, error: 'Frames changed. Please try again.', sections: current }
  } else actions.setSections(canvas.id, pageId, sections, actor)
  return { ok: true, sections }
}
