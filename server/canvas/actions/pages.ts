import type { PrintColor } from '../../../shared/printColors.ts'
import { nanoid } from 'nanoid'
import { atomic } from '../../db/writes/journal.ts'
import { addCopiedPage, copyPage, queuePageWrite, type PageCopy, type PageCopyPlan } from '../canvasCopies.ts'
import * as settings from '../canvasSettings.ts'
import { MAX_PAGES, PageLimitError, store } from '../store.ts'
import { canvasPages } from '../../../shared/pages.ts'
import { applyHandoff, type SectionHandoff } from '../../../shared/sectionHandoff.ts'
import type { Actor, CanvasGuide, CanvasPageInfo, CanvasSection } from '../../../shared/types.ts'
import { broadcast, emitEvent, logActivity, touch } from './effects.ts'

/* ------------------------------------------------------------------ */

export const setCanvasPages = atomic(function setCanvasPages(canvasId: string, pages: CanvasPageInfo[], actor: Actor) {
  const saved = settings.setPages(canvasId, pages)
  const next = saved?.pages ?? pages
  broadcast(canvasId, { type: 'canvas:pages', pages: next, actor })
  for (const guide of saved?.dropped ?? []) broadcast(canvasId, { type: 'guide', id: guide.id, guide: null, actor })
  return next
})

/** Add one page at the end of the canvas, named `name`, with a fresh id; peers
 *  get the page list. Returns the new page and the whole list. */
export function createCanvasPage(canvasId: string, name: string, actor: Actor) {
  const canvas = store.canvases.get(canvasId)
  if (!canvas) return undefined
  const pages = canvasPages(canvas)
  if (pages.length >= MAX_PAGES) throw new PageLimitError()
  const page = { id: nanoid(10), name }
  return { page, pages: setCanvasPages(canvasId, [...pages, page], actor) }
}

/** Point a page's prototype flow at a frame (or clear it); peers get the page list. */
export function setFlowStart(canvasId: string, pageId: string, frameId: string | null, actor: Actor) {
  const pages = settings.setFlowStart(canvasId, pageId, frameId)
  if (pages) broadcast(canvasId, { type: 'canvas:pages', pages, actor })
  return pages
}

/** Paint a page's canvas a color of its own (or clear it); peers get the page list. */
export function setPageBackground(canvasId: string, pageId: string, background: string | null, actor: Actor) {
  const pages = settings.setPageBackground(canvasId, pageId, background)
  if (pages) broadcast(canvasId, { type: 'canvas:pages', pages, actor })
  return pages
}

export const saveSectionHandoff = atomic(function saveSectionHandoff(
  canvasId: string,
  page: CanvasPageInfo,
  section: CanvasSection,
  handoff: SectionHandoff | null,
  revision: number,
  actor: Actor,
) {
  const pages = store.updatePage(canvasId, page.id, (current) => applyHandoff(current, section.id, handoff, revision))
  if (!pages) return
  broadcast(canvasId, { type: 'canvas:pages', pages, actor })
  const state = handoff?.status === 'completed' ? 'completed' : 'ready for development'
  logActivity(
    canvasId,
    actor,
    handoff ? `marked section “${section.name}” ${state}` : `cleared handoff for section “${section.name}”`,
  )
  touch(canvasId, actor)
})

export function setSections(
  canvasId: string,
  pageId: string,
  sections: CanvasSection[],
  actor: Actor,
  revision?: number,
) {
  const pages = store.setSections(canvasId, pageId, sections, revision)
  if (pages) broadcast(canvasId, { type: 'canvas:pages', pages, actor })
}

/** Add or move a ruler guide; peers see it at once. Guides are view
 *  furniture, not design content, so the canvas stays as recently edited
 *  as it was and no activity is logged. */
export function setGuide(canvasId: string, guide: CanvasGuide, actor: Actor) {
  const saved = settings.setGuide(canvasId, guide)
  if (saved) broadcast(canvasId, { type: 'guide', id: saved.id, guide: saved, actor })
  return saved
}

/** The canvas's print color map replaced; peers get the whole map. */
export function setPrintColors(canvasId: string, colors: PrintColor[], actor: Actor) {
  const saved = settings.setPrintColors(canvasId, colors)
  if (saved) broadcast(canvasId, { type: 'canvas:print-colors', printColors: saved, actor })
  return saved
}

export function deleteGuide(canvasId: string, guideId: string, actor: Actor) {
  if (settings.deleteGuide(canvasId, guideId)) broadcast(canvasId, { type: 'guide', id: guideId, guide: null, actor })
}

/** Copy a page with its frames; peers get the page list and each new frame. The copies of one
 *  canvas run one after another, whichever host makes them (the canvas write entry's
 *  `copy-page`: this server's store, or the canvas's actor for one kept in an actor). */
export function duplicatePage(canvasId: string, pageId: string, actor: Actor): Promise<PageCopy | undefined> {
  return queuePageWrite(canvasId, async () => {
    /* the source page first: on an actor canvas its first load settles which
       frames there are against the actor, which a copy's plan reads (a row lost in a crash) */
    await store.loadPages(canvasId, [pageId])
    const { runCanvasWrite } = await import('../canvasWrites.ts')
    return runCanvasWrite(canvasId, { type: 'copy-page', pageId, actor })
  })
}

/** The page copy as the local host makes it: durable first, then memory and the room. */
export async function copyPageLocally(canvasId: string, pageId: string, actor: Actor): Promise<PageCopy | undefined> {
  const copy = await copyPage(canvasId, pageId, actor.name)
  if (!copy) return undefined
  const canvas = store.getCanvas(canvasId)!
  broadcast(canvasId, {
    type: 'canvas:pages',
    /* as they are when it is said: the copy stands, and a change it was made on top of may not */
    get pages() {
      return canvasPages(canvas)
    },
    actor,
  })
  for (const guide of copy.guides) broadcast(canvasId, { type: 'guide', id: guide.id, guide, actor })
  for (const frame of copy.frames) {
    broadcast(canvasId, { type: 'frame:created', frame, actor })
    emitEvent(canvasId, { type: 'frame.created', frame, actor })
  }
  logActivity(canvasId, actor, `duplicated page “${copy.source.name}” as “${copy.page.name}”`)
  touch(canvasId, actor)
  return copy
}

/** canvas-actors: the page of a copy whose frames the canvas's actor copies (or of a page with
 *  none) joins the canvas: peers get the page list and the guides, and the activity feed its
 *  line, as `copyPageLocally` says them. The frames follow from the actor's commit
 *  (server/canvas/actor/actorHost.ts). Undefined when the canvas is gone or already has the page. */
export const adoptCopiedPage = atomic(function adoptCopiedPage(
  canvasId: string,
  plan: Pick<PageCopyPlan, 'source' | 'page' | 'guides'>,
  actor: Actor,
) {
  const added = addCopiedPage(canvasId, plan)
  if (!added) return undefined
  broadcast(canvasId, { type: 'canvas:pages', pages: added.pages, actor })
  for (const guide of added.guides) broadcast(canvasId, { type: 'guide', id: guide.id, guide, actor })
  logActivity(canvasId, actor, `duplicated page “${plan.source.name}” as “${added.page.name}”`)
  touch(canvasId, actor)
  return added
})
