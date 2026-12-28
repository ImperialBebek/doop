import { canvasPages } from '../../../shared/pages.ts'
import type { Canvas } from '../../../shared/types.ts'
import type express from 'express'
import { NO_PAGES, store, type HoldScope } from '../../canvas/store.ts'
import * as actions from '../../canvas/actions.ts'

/* Each canvas route declares what it needs after the session gate. The loader holds
   the pages until the response closes, including while a handler awaits a slow operation.
   A missing target falls through to the handler for its usual access check and 404. */
/** What a route reads: loaded before it runs, and held (`scope`, worked out once it is
 *  loaded) until its response is done. A route that reads no frame HTML holds the canvas and
 *  none of its pages (`NO_PAGES`), so it stays in memory however long the route waits. */
type LoadTarget = { canvasId: string; load: () => Promise<Canvas | undefined>; scope: () => HoldScope }

const wholeCanvas = (canvasId: string): LoadTarget => ({
  canvasId,
  load: () => store.load(canvasId),
  scope: () => 'all',
})

const framesOfCanvas = (canvasId: string, frameIds: readonly string[]): LoadTarget => ({
  canvasId,
  load: () => store.loadForFrames(canvasId, frameIds),
  scope: () => store.framesScope(canvasId, frameIds),
})

/** No frame HTML, but the canvas opened with its components and tokens: every route may read
 *  those, and a canvas whose actor is the only place they are kept has them read from it first
 *  (store.open). */
const contentOf = (canvasId: string): LoadTarget => ({
  canvasId,
  load: () => store.open(canvasId),
  scope: () => NO_PAGES,
})

/** Keep what a route works on in memory until its response is done (store.hold). A client that
 *  went away while the canvas loaded has had its 'close' already, which a listener added now
 *  would never hear: released at once then. */
export function holdForResponse(res: express.Response, canvasId: string, scope: HoldScope) {
  const release = store.hold(canvasId, scope)
  if (res.closed) release()
  else res.once('close', release)
}

type RouteParams = { id: string; canvasId?: string }

function loadFirst(
  target: (req: express.Request<RouteParams>) => LoadTarget | undefined | Promise<LoadTarget | undefined>,
) {
  /* Keep Express's inferred path parameters for the handler that follows. */
  return async <P extends RouteParams>(req: express.Request<P>, res: express.Response, next: express.NextFunction) => {
    const found = await target(req)
    if (found && (await found.load())) holdForResponse(res, found.canvasId, found.scope())
    next()
  }
}

/* Card actions name the card :id and the canvas :canvasId. */
export const loadCanvas = loadFirst((req) => wholeCanvas(req.params.canvasId ?? req.params.id))
export const loadCanvasContent = loadFirst((req) => contentOf(req.params.id))

/** A ticket for an edit needs the frame's page. Actor reads need no HTML here.
 *  Older clients ask for neither and expect the whole canvas. */
export const loadActorTicket = loadFirst(async (req) => {
  const canvasId = req.params.id
  const frameId = req.query.frameId
  if (typeof frameId === 'string') {
    if (!(await store.open(canvasId))) return
    if (store.getFrame(frameId)?.canvasId === canvasId) return framesOfCanvas(canvasId, [frameId])
  }
  return req.query.read === '1' ? contentOf(canvasId) : wholeCanvas(canvasId)
})

export const loadNewFramePage = loadFirst(async (req) => {
  const canvasId = req.params.id
  const canvas = await store.open(canvasId)
  if (!canvas) return
  const named = req.body?.pageId
  const pageId = typeof named === 'string' ? named : canvasPages(canvas)[0]!.id
  return {
    canvasId,
    load: () => store.loadForPage(canvasId, pageId),
    scope: () => store.pageScope(canvasId, pageId),
  }
})

export const loadStackFrames = loadFirst((req) => {
  const writes: unknown = req.body?.frames
  const ids = Array.isArray(writes)
    ? writes.flatMap((w: { id?: unknown }) => (typeof w?.id === 'string' ? [w.id] : []))
    : []
  return framesOfCanvas(req.params.id, ids)
})

/** Most frame writes read the page and component mains. Deletions and
 * legacy instance routes need the whole canvas. Guarded edits need one frame. */
async function frameRouteTarget(req: express.Request): Promise<LoadTarget | undefined> {
  const frameId = String(req.params.id)
  const canvasId = (await store.openFrame(frameId))?.canvasId
  if (!canvasId) return undefined
  // A guarded edit operates on the owning row and definitions. It never
  // prepares a general HTML write or searches other frames for mains.
  if (req.method === 'PATCH' && /^\/component-property\/?$/i.test(req.path)) {
    return {
      canvasId,
      load: () => store.loadPages(canvasId, [], [frameId]),
      scope: () => ({ pages: [], frames: [frameId] }),
    }
  }
  if ((req.method === 'DELETE' && req.path === '/') || req.path.startsWith('/instances')) return wholeCanvas(canvasId)
  return framesOfCanvas(canvasId, [frameId])
}

/** What a comment route reads: the frame it is pinned to and the frame a
 *  move takes it to (an element's id is stamped there). A canvas comment reads none.
 *  Finding the comment reads its canvas's comments when they are not in memory. */
async function commentRouteTarget(req: express.Request): Promise<LoadTarget | undefined> {
  const comment = await actions.comment(String(req.params.id))
  if (!comment) return undefined
  const canvasId = comment.canvasId
  if (!(await store.open(canvasId))) return undefined
  const moveTo = (req.body as { frameId?: unknown } | undefined)?.frameId
  const frameIds = [comment.frameId, moveTo].filter(
    (id): id is string => typeof id === 'string' && store.getFrame(id)?.canvasId === canvasId,
  )
  if (!frameIds.length) return contentOf(canvasId)
  return framesOfCanvas(canvasId, frameIds)
}

export function mountCanvasLoading(app: express.Express): void {
  app.use('/api/frames/:id', loadFirst(frameRouteTarget))
  app.use('/api/comments/:id', loadFirst(commentRouteTarget))
}
