import { installSavedPages } from '../sectionEdits'
import { applyPageChanges, canvasPages, framePageId, samePages } from '../../../shared/pages'
import { pageBackground } from '../../../shared/pageBackground'
import type { ClientCanvas, CanvasGuide, CanvasPageInfo } from '../../../shared/types'
import { api } from '../api'
import { editorSession } from '../editorSession'
import { useStore } from '../store'
import { tellEditFailed } from '../tellEditFailed'
import type { Command, Direction } from './entries'

/** The guides on `canvas` that a page list of `next` would remove with
 *  their pages. */
export function guidesLeaving(canvas: ClientCanvas, next: CanvasPageInfo[]): CanvasGuide[] {
  return (canvas.guides ?? [])
    .filter((g) => g.frameId === undefined && !next.some((page) => page.id === g.pageId))
    .map((g) => ({ ...g }))
}

/* The departing pages' guides as they are now, replacing what was
   remembered for those pages: a guide a teammate deleted meanwhile is not
   brought back, even when none are left on the page. */
function rememberGuides(kept: CanvasGuide[] = [], departing: string[], now: CanvasGuide[]): CanvasGuide[] {
  return [...kept.filter((g) => !departing.includes(g.pageId)), ...now]
}

/* Update the entry's copies of the pages a list change removes with the
   color and sections it has now (a teammate may have edited it since the
   step was recorded), so the opposite direction restores that one. */
function rememberPageDetails(e: Command<'pages'>, current: CanvasPageInfo[], next: CanvasPageInfo[]) {
  for (const page of current) {
    if (next.some((p) => p.id === page.id)) continue
    for (const list of [e.before, e.after]) {
      const copy = list.find((p) => p.id === page.id)
      if (!copy) continue
      delete copy.sections
      if (page.sections) copy.sections = page.sections
      delete copy.background
      if (page.background) copy.background = page.background
    }
  }
}

/* A page comes back from the page route without its color (page-list saves
   never carry one): paint the pages that just came back the color the
   entry remembers for them, at once locally and then on the server. Each
   is its own request; one that fails does not hold the page change back,
   and a reply never repaints, so an edit made meanwhile stands. A failed
   request takes its color off again (the server shows the theme paper),
   unless the page already shows a newer one, and says so. */
async function restoreBackgrounds(canvasId: string, remembered: CanvasPageInfo[], restored: CanvasPageInfo[]) {
  const painted = restored.flatMap((page) => {
    const background = pageBackground(remembered.find((p) => p.id === page.id))
    return background ? [{ id: page.id, background }] : []
  })
  const s = useStore.getState()
  if (s.canvas?.id !== canvasId) return
  for (const { id, background } of painted) s.setPageBackgroundLocal(id, background)
  const session = editorSession()
  const results = await Promise.allSettled(
    painted.map(({ id, background }) => api.setPageBackground(canvasId, id, background)),
  )
  const failed = painted.filter((_, i) => results[i]!.status === 'rejected')
  if (!failed.length) return
  const current = useStore.getState()
  /* the canvas was left (or revisited, under a fresh history) meanwhile:
     whatever it shows now is that visit's, not this restore's */
  const canvas = !session.disposed && current.canvas?.id === canvasId ? current.canvas : null
  for (const { id, background } of canvas ? failed : []) {
    const page = canvas && canvasPages(canvas).find((p) => p.id === id)
    if (page && pageBackground(page) === background) current.setPageBackgroundLocal(id, null)
  }
  const reason: unknown = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason
  const what = `${failed.length === 1 ? 'A page’s background' : `${failed.length} pages’ backgrounds`} could not be put back`
  tellEditFailed(what, {
    error: reason,
    canvasId,
    says: `${what}: ${reason instanceof Error ? reason.message : 'request failed'}`,
    shown: !!canvas,
  })
}

/* Put back the remembered guides of pages that just came back, those not
   already there. Each guide is its own request; one that fails (the canvas
   reached its guide limit meanwhile) does not hold the page change back. */
async function restoreGuides(canvasId: string, guides: CanvasGuide[], restored: CanvasPageInfo[]) {
  const session = editorSession()
  const back = guides.filter((g) => restored.some((page) => page.id === g.pageId))
  const results = await Promise.allSettled(
    back.map(async (guide) => {
      await api.putGuide(canvasId, guide)
      const s = useStore.getState()
      if (!session.disposed && s.canvas?.id === canvasId) s.setGuideLocal(guide.id, guide)
    }),
  )
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (!failed.length) return
  const reason: unknown = failed[0]!.reason
  const what = `${failed.length === 1 ? 'A guide' : `${failed.length} guides`} could not be put back`
  tellEditFailed(what, {
    error: reason,
    canvasId,
    says: `${what}: ${reason instanceof Error ? reason.message : 'the save failed.'}`,
    shown: !session.disposed && useStore.getState().canvas?.id === canvasId,
  })
}

export async function applyPages(e: Command<'pages'>, direction: Direction) {
  const session = editorSession()
  const forward = direction === 'redo'
  const state = useStore.getState()
  const canvas = state.canvas
  if (!canvas || canvas.id !== e.canvasId) throw new Error('ClientCanvas changed')
  const expected = canvasPages(canvas)
  const next = applyPageChanges(expected, forward ? e.before : e.after, forward ? e.after : e.before)
  const leaving = guidesLeaving(canvas, next)
  rememberPageDetails(e, expected, next)
  const saved = await api.setPages(canvas.id, next, expected)
  if (session.disposed) return null
  const departing = expected.filter((page) => !next.some((p) => p.id === page.id)).map((page) => page.id)
  if (departing.length) e.guides = rememberGuides(e.guides, departing, leaving)
  const current = useStore.getState()
  if (current.canvas?.id !== e.canvasId) throw new Error('ClientCanvas changed')
  if (samePages(canvasPages(current.canvas), expected) || samePages(canvasPages(current.canvas), saved)) {
    installSavedPages(canvas.id, saved)
    const active = forward ? e.activeAfter : e.activeBefore
    if (active) current.setActivePage(active)
  }
  const restored = saved.filter((page) => !expected.some((p) => p.id === page.id))
  if (restored.length) {
    await restoreBackgrounds(canvas.id, forward ? e.after : e.before, restored)
    if (!session.disposed && e.guides?.length) await restoreGuides(canvas.id, e.guides, restored)
  }
  return e
}

/* Put a guide where the entry says (or remove it), keeping the local copy
   in step with the server either way. A guide whose page is gone has
   nowhere to go back to. */
export async function applyGuide(e: Command<'guide'>, direction: Direction) {
  const target = direction === 'redo' ? e.after : e.before
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== e.canvasId) throw new Error('ClientCanvas changed')
  const id = (e.after ?? e.before)!.id
  let next = target
  if (target) {
    if (target.frameId !== undefined) {
      const frame = canvas.frames.find((f) => f.id === target.frameId)
      if (!frame) throw new Error('Frame removed')
      next = { ...target, pageId: framePageId(canvas, frame) }
    } else if (!canvasPages(canvas).some((page) => page.id === target.pageId)) {
      throw new Error('Page removed')
    }
  }
  const current = canvas.guides?.find((guide) => guide.id === id) ?? null
  useStore.getState().setGuideLocal(id, next)
  const session = editorSession()
  try {
    if (next) await api.putGuide(canvas.id, next)
    else await api.deleteGuide(canvas.id, id)
  } catch (err) {
    if (useStore.getState().canvas?.id === canvas.id && !session.disposed)
      useStore.getState().setGuideLocal(id, current)
    throw err
  }
}

/* Paint the page the color the entry says, keeping the local copy in step
   with the server either way. A page that is gone has nothing to paint. */
export async function applyPageBackground(e: Command<'page-background'>, direction: Direction) {
  const target = direction === 'redo' ? e.after : e.before
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== e.canvasId) throw new Error('ClientCanvas changed')
  if (!canvasPages(canvas).some((page) => page.id === e.pageId)) throw new Error('Page removed')
  const current = pageBackground(canvasPages(canvas).find((page) => page.id === e.pageId))
  useStore.getState().setPageBackgroundLocal(e.pageId, target)
  const session = editorSession()
  try {
    await api.setPageBackground(canvas.id, e.pageId, target)
  } catch (err) {
    /* the color goes back only where this step's is still showing: a
       teammate's newer one, or a fresh visit's, is theirs to keep */
    const s = useStore.getState()
    const page = s.canvas?.id === canvas.id && !session.disposed && canvasPages(s.canvas).find((p) => p.id === e.pageId)
    if (page && pageBackground(page) === target) s.setPageBackgroundLocal(e.pageId, current)
    throw err
  }
}
