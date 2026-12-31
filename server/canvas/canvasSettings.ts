import { MAX_GUIDES } from '../../shared/guides.ts'
import { canvasPages } from '../../shared/pages.ts'
import type { PrintColor } from '../../shared/printColors.ts'
import type { Canvas, CanvasGuide, CanvasPageInfo } from '../../shared/types.ts'
import { recordUndo, requireBoundary } from '../db/writes/journal.ts'
import { InputError } from '../http/inputError.ts'
import { markSectionRevision, sectionRevision } from '../db/pageRevisions.ts'
import { appliedRevision } from './actor/actorWriters.ts'
import { checkPropertyCommit } from './frames/propertyCommit.ts'
import { withSections } from './pageSections.ts'
import { store } from './store.ts'

/** What a canvas's own row holds besides who can open it: its name, thumbnail, pages, guides and print colors. */

export class GuideLimitError extends InputError {
  constructor() {
    super(`A canvas holds at most ${MAX_GUIDES} guides.`)
  }
}

/** Null restores automatic preview selection. */
export function setThumbnail(canvasId: string, frameId: string | null): Canvas | undefined {
  const c = store.getCanvas(canvasId)
  if (!c) return undefined
  if (frameId !== null && store.getFrame(frameId)?.canvasId !== canvasId) return undefined
  requireBoundary('setThumbnail')
  store.remember(c, ['thumbnailFrameId'])
  if (frameId) c.thumbnailFrameId = frameId
  else delete c.thumbnailFrameId
  store.previews.want(c)
  store.saveCanvasLater(c)
  return c
}

export function renameCanvas(id: string, name: string) {
  const c = store.getCanvas(id)
  if (!c) return undefined
  requireBoundary('renameCanvas')
  store.remember(c, ['name', 'updatedAt'])
  c.name = name
  c.updatedAt = Date.now()
  store.saveCanvasLater(c)
  return c
}

/** Return deleted guides so peers can remove them. */
export function setPages(
  canvasId: string,
  pages: CanvasPageInfo[],
): { pages: CanvasPageInfo[]; dropped: CanvasGuide[] } | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return undefined
  requireBoundary('setPages')
  checkPropertyCommit(canvasId)
  store.remember(canvas, ['pages', 'guides', 'updatedAt'])
  const firstId = canvasPages(canvas)[0]!.id
  for (const frame of canvas.frames) {
    if (!frame.pageId) {
      frame.pageId = firstId
      recordUndo(() => {
        if (frame.pageId === firstId) delete frame.pageId
      })
      store.saveFrameLater(frame, true)
    }
  }
  const current = canvasPages(canvas)
  const merged = pages.map(({ id, name, sections, figmaSource }) => {
    const kept = current.find((page) => page.id === id)
    const next: CanvasPageInfo = { ...kept, id, name }
    if (figmaSource) next.figmaSource = figmaSource
    if (kept) return markSectionRevision(next, sectionRevision(kept))
    return markSectionRevision(sections?.length ? withSections(next, sections) : next, appliedRevision(canvasId))
  })
  canvas.pages = merged
  const kept = (guide: CanvasGuide) => guide.frameId !== undefined || merged.some((page) => page.id === guide.pageId)
  const dropped = (canvas.guides ?? []).filter((guide) => !kept(guide))
  if (dropped.length) canvas.guides = canvas.guides!.filter(kept)
  canvas.updatedAt = Date.now()
  store.saveCanvasLater(canvas)
  return { pages: merged, dropped }
}

export function setFlowStart(canvasId: string, pageId: string, frameId: string | null) {
  return store.updatePage(canvasId, pageId, ({ startFrameId: _previous, ...rest }) =>
    frameId ? { ...rest, startFrameId: frameId } : rest,
  )
}

export function setPageBackground(canvasId: string, pageId: string, background: string | null) {
  return store.updatePage(canvasId, pageId, ({ background: _previous, ...rest }) =>
    background ? { ...rest, background } : rest,
  )
}

export function setGuide(canvasId: string, guide: CanvasGuide): CanvasGuide | undefined {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return undefined
  const guides = canvas.guides ?? []
  const exists = guides.some((g) => g.id === guide.id)
  if (!exists && guides.length >= MAX_GUIDES) throw new GuideLimitError()
  requireBoundary('setGuide')
  store.remember(canvas, ['guides'])
  canvas.guides = exists ? guides.map((g) => (g.id === guide.id ? guide : g)) : [...guides, guide]
  store.saveCanvasLater(canvas)
  return guide
}

export function deleteGuide(canvasId: string, guideId: string): boolean {
  const canvas = store.getCanvas(canvasId)
  if (!canvas?.guides?.some((g) => g.id === guideId)) return false
  requireBoundary('deleteGuide')
  store.remember(canvas, ['guides'])
  canvas.guides = canvas.guides.filter((g) => g.id !== guideId)
  store.saveCanvasLater(canvas)
  return true
}

export function setPrintColors(canvasId: string, colors: PrintColor[]): PrintColor[] | undefined {
  const canvas = store.canvasIfLoaded(canvasId)
  if (!canvas) return undefined
  requireBoundary('setPrintColors')
  store.remember(canvas, ['printColors'])
  canvas.printColors = colors.length ? colors : undefined
  store.saveCanvasLater(canvas)
  return colors
}

export function setDecisionCapture(canvasId: string, enabled: boolean) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return false
  requireBoundary('setDecisionCapture')
  store.remember(canvas, ['decisionCaptureEnabled'])
  canvas.decisionCaptureEnabled = enabled
  store.saveCanvasLater(canvas)
  return true
}

export function recordCommunityCopy(id: string) {
  const c = store.getCanvas(id)
  if (!c) return
  requireBoundary('recordCommunityCopy')
  store.remember(c, ['copyCount'])
  c.copyCount = (c.copyCount ?? 0) + 1
  store.saveCanvasLater(c)
}
