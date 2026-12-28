import type express from 'express'
import { parse as parseQuery } from 'node:querystring'
import { viewMode } from '../../../shared/frameViews.ts'
import type { Frame } from '../../../shared/types.ts'
import * as actions from '../actions.ts'
import { frameForViewers, healPartialHtml } from '../actions/playback.ts'
import { compactBrowserPage } from '../frames/browserSource.ts'
import { backendNamed } from '../canvasBackend.ts'
import { reportViewResults } from '../components/componentRenderReports.ts'
import { resourcesOf } from '../frames/frameCompose.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import { firstPage, sentWhole, frameView, viewPage, viewQuery } from '../frames/frameViews.ts'
import { requireReader } from '../../http/middleware/canvasAccess.ts'
import { optionalSession } from '../../http/middleware/session.ts'
import { store } from '../store.ts'
import { writtenFrames } from '../frames/writeOut.ts'

/** Mounted ahead of the session gate: a signed-out visitor on a share link reads frames here too. */
export function mountFrameViewRoutes(app: express.Express): void {
  // The client already has the canvas metadata. Load only the named
  // frames, in viewport order, without waking the rest of their pages.
  app.get('/api/canvases/:id/frame-views', optionalSession, async (req, res) => {
    // The app-wide extended parser turns repeated keys into objects
    // after 20 items. This endpoint has a flat query with up to 32 IDs.
    // Read all keys so duplicates at the end cannot escape validation.
    const query = req.url.slice(req.url.indexOf('?') + 1)
    const parsed = viewQuery.safeParse(parseQuery(query, undefined, undefined, { maxKeys: 0 }))
    if (!parsed.success)
      return res.status(400).json({ error: 'Supply up to 32 distinct frameId values and a valid mode and version.' })
    const canvas = await requireReader(req, res, req.params.id)
    if (!canvas || res.closed) return
    const { frameId: ids } = parsed.data
    const { renderer } = parsed.data
    const mode = viewMode(parsed.data)
    const goesWhole = (frame: Frame, streaming: boolean) =>
      sentWhole(frame, resourcesOf(canvas), mode, streaming, renderer)
    const { read, reached, revision } = await store.frameViewReader(
      canvas,
      ids,
      (frames) => firstPage(frames.filter((frame) => goesWhole(frame, actions.isFrameStreaming(frame.id)))).full,
    )
    // A restart loses the in-process playback map. Only the actor knows
    // whether these documents are complete. Never promote a partial
    // document to editable HTML when the two reads straddle a write.
    const durable = await backendNamed(canvas.frameStore).readStreams(canvas.id, ids)
    const isStreaming = (id: string) => actions.isFrameStreaming(id) || !!durable?.streaming.includes(id)
    const { whole, ready } = await writtenFrames(
      canvas.id,
      () => {
        const frames = ids.flatMap((id) => read(id) ?? [])
        return firstPage(frames.filter((frame) => goesWhole(frame, isStreaming(frame.id)))).frames
      },
      () => res.closed,
    )
    // Membership can change while a cold page or actor is opening.
    if (res.closed || !(await requireReader(req, res, canvas.id))) return
    if (store.getCanvas(canvas.id) !== canvas) return res.status(404).json({ error: 'not found' })
    const resources = resourcesOf(canvas)
    const page = viewPage(ids, (frameId) => {
      if (durable && durable.revision !== revision()) return { frameId, kind: 'unavailable' }
      // The page ends where what was read and written out for it does, and
      // the caller goes on from there. It always answers the first frame.
      const first = frameId === ids[0]
      if (!first && !reached(frameId)) return undefined
      const frame = read(frameId)
      if (!frame) return { frameId, kind: 'missing' }
      if (!first && goesWhole(frame, isStreaming(frameId)) && !ready(frame)) return undefined
      // Keep the stream repairs and the current playback prefix that a
      // room with inline HTML would show, including a partial script.
      const streaming = isStreaming(frameId)
      if (!streaming || !htmlLoaded(frame))
        return frameView(frame, resources, mode, streaming, renderer, () => whole(frame).html)
      const written = whole(frame)
      const visible = actions.isFrameStreaming(frameId)
        ? frameForViewers(written)
        : { ...written, html: healPartialHtml(written.html) }
      return frameView(visible, resources, mode, streaming, renderer)
    })
    if (mode === 'source' && renderer === 'worker' && canvas.components?.length) {
      await compactBrowserPage(canvas.id, page.views, canvas.components)
      if (res.closed || !(await requireReader(req, res, canvas.id))) return
      if (store.getCanvas(canvas.id) !== canvas) return res.status(404).json({ error: 'not found' })
      if (durable && durable.revision !== revision())
        page.views = page.views.map(({ frameId }) => ({ frameId, kind: 'unavailable' }))
    }
    const retry = renderer === 'server' && mode === 'source' ? req.get('X-Doop-Render-Fallback') : undefined
    if (!durable || durable.revision === revision()) reportViewResults(canvas.id, page.views, retry)
    res.set('Cache-Control', 'private, no-store').json(page)
  })
}
