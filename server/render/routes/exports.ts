import type express from 'express'
import { extensions } from '../../extensions.ts'
import { fitExportScale, fullFrameRenderScale, parseExportScale } from '../../../shared/exportScale.ts'
import { refuse, routesOn, SENT } from '../../http/apiRoute.ts'
import { requireFrame } from '../../http/middleware/canvasAccess.ts'
import { sendRenderFailure } from '../../http/middleware/errors.ts'
import { loadWholeCanvas } from '../../http/middleware/canvasLoading.ts'
import { canvas, frame } from '../../http/middleware/gates.ts'

const TOO_MANY_PDFS = refuse(429, 'PDF export rate limit — wait a minute', { 'Retry-After': '60' })

export function mountExportRoutes(app: express.Express): void {
  for (const { frameExport } of extensions) {
    if (!frameExport) continue
    app.get(`/api/frames/:id/export.${frameExport.format}`, async (req, res) => {
      const frame = await requireFrame(req, res, req.params.id, 'view')
      if (frame) await frameExport.send(frame, req, res)
    })
  }

  const on = routesOn(app)

  on('GET /api/frames/:id/screenshot.png', frame('view'), async ({ frame, query, res }) => {
    try {
      const { renderFrame } = await import('../screenshot.ts')
      const scale = fitExportScale(frame, parseExportScale(query.scale) ?? 1)
      res.type('png').send(await renderFrame(frame, fullFrameRenderScale(frame, scale)))
    } catch (error) {
      sendRenderFailure(res, error)
    }
    return SENT
  })

  on('GET /api/canvases/:id/export.pdf', canvas('view', loadWholeCanvas), async ({ canvas, user, query, res }) => {
    const pdf = await import('../pdfExport.ts')
    const selection = pdf.selectPdfFrames(canvas, { frameIds: query.frames, pageId: query.page })
    if (!selection.ok) return refuse(selection.status, selection.error)
    if (!pdf.pdfRendererAvailable()) return refuse(503, pdf.PDF_UNAVAILABLE_MESSAGE)
    if (!pdf.takePdfExportSlot(user.id)) return TOO_MANY_PDFS
    try {
      sendPdf(res, await pdf.renderFramesPdf(selection.frames), pdf.pdfFileName(canvas, selection.frames))
    } catch (error) {
      if (error instanceof pdf.PdfRendererUnavailableError) return refuse(503, error.message)
      sendRenderFailure(res, error, 'PDF export failed')
    }
    return SENT
  })

  /* PDF/X (printExport.ts), of the same frames export.pdf would take */
  on(
    'GET /api/canvases/:id/export-print.pdf',
    canvas('view', loadWholeCanvas),
    async ({ canvas, user, query, res }) => {
      const pdf = await import('../pdfExport.ts')
      const print = await import('../printExport.ts')
      const selection = pdf.selectPdfFrames(canvas, { frameIds: query.frames, pageId: query.page })
      if (!selection.ok) return refuse(selection.status, selection.error)
      if (!print.printExportAvailable()) return refuse(503, print.PRINT_UNAVAILABLE_MESSAGE)
      if (!pdf.takePdfExportSlot(user.id)) return TOO_MANY_PDFS
      const options = print.parsePrintOptions({ ...query, pureBlack: query.black })
      try {
        const fileName = pdf.pdfFileName(canvas, selection.frames).replace(/\.pdf$/, '-print.pdf')
        const made = await print.renderPrintPdf(selection.frames, options, fileName.replace(/\.pdf$/, ''))
        /* the toast lists these under the download (src/lib/frameExport.ts) */
        const warnings = made.warnings.map((warning) => `${warning.frameName}: ${warning.message}`)
        res.set('X-Doop-Export-Warnings', encodeURIComponent(JSON.stringify(warnings)))
        sendPdf(res, made.pdf, fileName)
      } catch (error) {
        if (error instanceof print.PrintFrameSizeError) return refuse(400, error.message)
        if (error instanceof print.PrintUnavailableError || error instanceof pdf.PdfRendererUnavailableError)
          return refuse(503, error.message)
        sendRenderFailure(res, error, 'Print PDF export failed')
      }
      return SENT
    },
  )
}

function sendPdf(res: express.Response, pdf: Buffer, fileName: string) {
  res.set('Content-Type', 'application/pdf')
  res.set('Content-Disposition', `attachment; filename="${fileName}"`)
  res.set('Cache-Control', 'no-store')
  res.send(pdf)
}
