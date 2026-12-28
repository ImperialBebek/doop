import type express from 'express'
import { extensions } from '../../extensions.ts'
import { fitExportScale, fullFrameRenderScale, parseExportScale } from '../../../shared/exportScale.ts'
import { requireCanvas, requireFrame } from '../../http/middleware/canvasAccess.ts'
import { sendRenderFailure } from '../../http/middleware/errors.ts'
import { loadCanvas } from '../../http/middleware/canvasLoading.ts'

export function mountExportRoutes(app: express.Express): void {
  for (const { frameExport } of extensions) {
    if (!frameExport) continue
    app.get(`/api/frames/:id/export.${frameExport.format}`, async (req, res) => {
      const frame = await requireFrame(req, res, req.params.id, 'view')
      if (frame) await frameExport.send(frame, req, res)
    })
  }

  app.get('/api/frames/:id/screenshot.png', async (req, res) => {
    const frame = await requireFrame(req, res, req.params.id, 'view')
    if (!frame) return
    try {
      const { renderFrame } = await import('../screenshot.ts')
      const scale = fitExportScale(frame, parseExportScale(req.query.scale) ?? 1)
      const png = await renderFrame(frame, fullFrameRenderScale(frame, scale))
      res.type('png').send(png)
    } catch (e) {
      sendRenderFailure(res, e)
    }
  })

  /* Vector PDF of frames on a canvas, a page per frame: ?frames=<id>,<id>
     picks frames, pages in the order listed, else ?page=<pageId> (default the
     first page) takes every visible frame there, in reading order. A GET so a read-only
     impersonation session can export too. */
  app.get('/api/canvases/:id/export.pdf', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    const pdf = await import('../pdfExport.ts')
    const frameIds = typeof req.query.frames === 'string' ? req.query.frames.split(',').filter(Boolean) : undefined
    const pageId = typeof req.query.page === 'string' && req.query.page ? req.query.page : undefined
    const selection = pdf.selectPdfFrames(canvas, { frameIds, pageId })
    if (!selection.ok) return res.status(selection.status).json({ error: selection.error })
    if (!pdf.pdfRendererAvailable()) {
      return res.status(503).json({ error: pdf.PDF_UNAVAILABLE_MESSAGE })
    }
    if (!pdf.takePdfExportSlot(req.user!.id)) {
      res.set('Retry-After', '60')
      return res.status(429).json({ error: 'PDF export rate limit — wait a minute' })
    }
    try {
      const buf = await pdf.renderFramesPdf(selection.frames)
      res.set('Content-Type', 'application/pdf')
      res.set('Content-Disposition', `attachment; filename="${pdf.pdfFileName(canvas, selection.frames)}"`)
      res.set('Cache-Control', 'no-store')
      return res.send(buf)
    } catch (e) {
      if (e instanceof pdf.PdfRendererUnavailableError) return res.status(503).json({ error: e.message })
      return sendRenderFailure(res, e, 'PDF export failed')
    }
  })

  /* Print-ready PDF/X of frames (printExport.ts): the same frame selection as
     export.pdf, plus ?bleed=<mm>&marks=0|1&pdfx=x4|x1a&black=0|1&profile=<id>. What preflight
     found travels in X-Doop-Export-Warnings, as for the other exports. */
  app.get('/api/canvases/:id/export-print.pdf', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    const pdf = await import('../pdfExport.ts')
    const print = await import('../printExport.ts')
    const frameIds = typeof req.query.frames === 'string' ? req.query.frames.split(',').filter(Boolean) : undefined
    const pageId = typeof req.query.page === 'string' && req.query.page ? req.query.page : undefined
    const selection = pdf.selectPdfFrames(canvas, { frameIds, pageId })
    if (!selection.ok) return res.status(selection.status).json({ error: selection.error })
    if (!print.printExportAvailable()) return res.status(503).json({ error: print.PRINT_UNAVAILABLE_MESSAGE })
    if (!pdf.takePdfExportSlot(req.user!.id)) {
      res.set('Retry-After', '60')
      return res.status(429).json({ error: 'PDF export rate limit — wait a minute' })
    }
    const options = print.parsePrintOptions({
      bleed: req.query.bleed,
      marks: req.query.marks,
      pdfx: req.query.pdfx,
      pureBlack: req.query.black,
      profile: req.query.profile,
    })
    try {
      const fileName = pdf.pdfFileName(canvas, selection.frames).replace(/\.pdf$/, '-print.pdf')
      const result = await print.renderPrintPdf(selection.frames, options, fileName.replace(/\.pdf$/, ''))
      res.set('Content-Type', 'application/pdf')
      res.set('Content-Disposition', `attachment; filename="${fileName}"`)
      res.set('Cache-Control', 'no-store')
      /* the toast lists these under the download (src/lib/frameExport.ts) */
      const warnings = result.warnings.map((w) => `${w.frameName}: ${w.message}`)
      res.set('X-Doop-Export-Warnings', encodeURIComponent(JSON.stringify(warnings)))
      return res.send(result.pdf)
    } catch (e) {
      if (e instanceof print.PrintFrameSizeError) return res.status(400).json({ error: e.message })
      if (e instanceof print.PrintUnavailableError || e instanceof pdf.PdfRendererUnavailableError)
        return res.status(503).json({ error: e.message })
      return sendRenderFailure(res, e, 'Print PDF export failed')
    }
  })
}
