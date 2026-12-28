import express from 'express'
import { reportError } from '../../ops/errorReports.ts'
import * as ingest from '../ingest.ts'
import { isImportWriteFailure } from '../../canvas/canvasWrites.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'
import { requireCanvas, requireDurableCanvas } from '../../http/middleware/canvasAccess.ts'
import { undoRequestWrites } from '../../http/middleware/errors.ts'
import { loadCanvas } from '../../http/middleware/canvasLoading.ts'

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
    ingest.handleIngest(req, res).catch((err) => {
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
  app.get('/api/canvases/:id/sync-keys', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    const keys = await ingest.listSyncKeys(c.id)
    res.json(keys.map((k) => ({ ...k, frames: ingest.syncedFrameCount(c, k.id) })))
  })

  app.post('/api/canvases/:id/sync-keys', loadCanvas, async (req, res) => {
    const c = await requireDurableCanvas(req, res, req.params.id)
    if (!c) return
    const key = await ingest.createSyncKey(c.id, String(req.body?.name ?? ''), req.user!.id)
    res.json({ ...key, frames: 0 })
  })

  /* the flow map is design insight, not a credential — anyone who can see the
     frames can see how they connect */
  app.get('/api/canvases/:id/sync-flow', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'view')
    if (!c) return
    res.json(await ingest.getSyncFlow(c))
  })

  app.delete('/api/canvases/:id/sync-keys/:keyId', loadCanvas, async (req, res) => {
    if (!(await requireDurableCanvas(req, res, req.params.id))) return
    if (!(await ingest.deleteSyncKey(req.params.id, req.params.keyId)))
      return res.status(404).json({ error: 'sync key not found' })
    res.json({ ok: true })
  })
}
