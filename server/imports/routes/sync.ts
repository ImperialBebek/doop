import express from 'express'
import { reportError } from '../../ops/errorReports.ts'
import * as ingest from '../ingest.ts'
import { isImportWriteFailure } from '../../canvas/canvasWrites.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'
import { refuse, routesOn } from '../../http/apiRoute.ts'
import { canvas, durableCanvas } from '../../http/middleware/gates.ts'
import { undoRequestWrites } from '../../http/middleware/errors.ts'
import { loadOutlines } from '../../canvas/frames/frameOutlines.ts'

export function mountIngestRoutes(app: express.Express): void {
  /* ------------------------------------------------------------------ */
  /* Design sync ingest: the doop-sync snippet on a foreign origin posts */
  /* DOM snapshots here. The canvas-scoped write-only secret in the path */
  /* is the whole credential (no cookies), so this stays outside the     */
  /* /api session gate and answers its own CORS preflight. The route-    */
  /* level parser also accepts text/plain — that's what sendBeacon      */
  /* sends when a page unloads mid-capture.                              */
  /* ------------------------------------------------------------------ */

  app.options('/ingest/:key', (_req, res) => {
    ingest.setIngestCors(res)
    res.status(204).end()
  })

  app.post('/ingest/:key', express.json({ limit: '10mb', type: () => true }), (req, res, next) => {
    ingest.handleIngest(req, res).catch((err: unknown) => {
      if (err instanceof RetryLaterError) return next(err)
      /* a refused write undoes the request; a failure after the frame was written leaves it */
      if (isImportWriteFailure(err)) undoRequestWrites(res)
      if (err instanceof WriteRefusedError && !res.headersSent) return res.status(422).json({ error: err.message })
      reportError(err, { where: 'ingest', req })
      if (!res.headersSent) res.status(500).json({ error: 'sync failed' })
    })
  })
}

export function mountSyncRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('GET /api/canvases/:id/sync-keys', durableCanvas, async ({ canvas }) => {
    const keys = await ingest.listSyncKeys(canvas.id)
    if (keys.length) await loadOutlines(canvas.id)
    return keys.map((key) => ({ ...key, frames: ingest.syncedFrameCount(canvas, key.id) }))
  })

  on('POST /api/canvases/:id/sync-keys', durableCanvas, async ({ canvas, user, body }) => ({
    ...(await ingest.createSyncKey(canvas.id, body.name, user.id)),
    frames: 0,
  }))

  on('DELETE /api/canvases/:id/sync-keys/:keyId', durableCanvas, async ({ canvas, params }) =>
    (await ingest.deleteSyncKey(canvas.id, params.keyId)) ? { ok: true } : refuse(404, 'sync key not found'),
  )

  on('GET /api/canvases/:id/sync-flow', canvas('view'), async ({ canvas }) => {
    await loadOutlines(canvas.id)
    return ingest.getSyncFlow(canvas)
  })
}
