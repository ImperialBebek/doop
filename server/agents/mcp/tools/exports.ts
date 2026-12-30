import { extensions } from '../../../extensions.ts'
import { env } from '../../../env.ts'
import { reportCaughtToolError } from '../diagnostics.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TOOL_SHAPES } from '../../agentToolShapes.ts'
import {
  MAX_PDF_FRAMES,
  PDF_UNAVAILABLE_MESSAGE,
  pdfFileName,
  pdfRendererAvailable,
  renderFramesPdf,
  selectPdfFrames,
  takePdfExportSlot,
} from '../../../render/pdfExport.ts'
import {
  PRINT_UNAVAILABLE_MESSAGE,
  parsePrintOptions,
  printExportAvailable,
  renderPrintPdf,
  type PrintOptions,
} from '../../../render/printExport.ts'
import { DEFAULT_BLEED_MM, MAX_BLEED_MM } from '../../../../shared/printSizes.ts'
import { layerExport } from '../../../render/layerExport.ts'
import {
  DEFAULT_EXPORT_SCALE,
  MAX_EXPORT_SCALE,
  MIN_EXPORT_SCALE,
  exportPixelSize,
  fitExportScale,
  fullFrameRenderScale,
  parseExportScale,
} from '../../../../shared/exportScale.ts'
import type { Frame } from '../../../../shared/types.ts'
import { text, err } from '../responses.ts'
import type { ToolContext } from '../context.ts'

/** A PDF returned inline as base64; beyond this, export fewer frames. */
const MAX_MCP_PDF_BYTES = 15_000_000

export function registerExportTools(server: McpServer, ctx: ToolContext): void {
  const { owner, ownerId, canvasFor, frameFor, noFrame } = ctx

  /* export_frame's PDF: the file travels inside the tool result, not as a
     public URL, so it stays behind the same canvas gate as the frames */
  const exportPdf = async (first: Frame, more: string[]) => {
    const canvas = await canvasFor(first.canvasId, 'view')
    if (!canvas) return noFrame(first.id)
    const selection = selectPdfFrames(canvas, { frameIds: [first.id, ...more] })
    if (!selection.ok) return err(selection.error)
    if (!pdfRendererAvailable()) return err(PDF_UNAVAILABLE_MESSAGE)
    if (!takePdfExportSlot(ownerId ?? `mcp:${owner ?? 'anonymous'}`))
      return err('PDF export rate limit — wait a minute before exporting again')
    try {
      const pdf = await renderFramesPdf(selection.frames)
      if (pdf.length > MAX_MCP_PDF_BYTES) return err('The PDF is too large to return — export fewer frames at once')
      const fileName = pdfFileName(canvas, selection.frames)
      return {
        content: [
          {
            type: 'resource' as const,
            resource: {
              uri: `doop://canvas/${canvas.id}/${encodeURIComponent(fileName)}`,
              mimeType: 'application/pdf',
              blob: pdf.toString('base64'),
            },
          },
          {
            type: 'text' as const,
            text: JSON.stringify({
              file_name: fileName,
              bytes: pdf.length,
              pages: selection.frames.length,
              note: 'The PDF is the embedded application/pdf resource (base64). Save it to disk as the file name above; each page is one frame at its own size, text stays selectable.',
            }),
          },
        ],
      }
    } catch (e) {
      reportCaughtToolError(e)
      return err(`PDF export failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  /* export_frame's print PDF (printExport.ts): PDF/X in CMYK with bleed and crop marks, preflight in the text */
  const exportPrintPdf = async (first: Frame, more: string[], options: PrintOptions) => {
    const canvas = await canvasFor(first.canvasId, 'view')
    if (!canvas) return noFrame(first.id)
    const selection = selectPdfFrames(canvas, { frameIds: [first.id, ...more] })
    if (!selection.ok) return err(selection.error)
    if (!printExportAvailable()) return err(PRINT_UNAVAILABLE_MESSAGE)
    if (!takePdfExportSlot(ownerId ?? `mcp:${owner ?? 'anonymous'}`))
      return err('PDF export rate limit — wait a minute before exporting again')
    try {
      const fileName = pdfFileName(canvas, selection.frames).replace(/\.pdf$/, '-print.pdf')
      const result = await renderPrintPdf(selection.frames, options, fileName.replace(/\.pdf$/, ''))
      if (result.pdf.length > MAX_MCP_PDF_BYTES)
        return err('The PDF is too large to return — export fewer frames at once')
      return {
        content: [
          {
            type: 'resource' as const,
            resource: {
              uri: `doop://canvas/${canvas.id}/${encodeURIComponent(fileName)}`,
              mimeType: 'application/pdf',
              blob: result.pdf.toString('base64'),
            },
          },
          {
            type: 'text' as const,
            text: JSON.stringify({
              file_name: fileName,
              bytes: result.pdf.length,
              pages: selection.frames.length,
              pdfx: options.pdfx === 'x4' ? 'PDF/X-4' : 'PDF/X-1a',
              profile: result.profile,
              bleed_mm: options.bleedMm,
              crop_marks: options.cropMarks,
              preflight: result.warnings.map((w) => `${w.frameName}: ${w.message}`),
              note: 'Print-ready CMYK PDF: mapped solid colors carry their exact inks. Remaining colors are converted through the print profile. Fix what preflight lists before your human sends it to print.',
            }),
          },
        ],
      }
    } catch (e) {
      reportCaughtToolError(e)
      return err(`Print PDF export failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const downloads = extensions.flatMap(({ publicFrameExport }) => publicFrameExport ?? [])
  const formats = downloads.map(({ format }) => format)
  const descriptions = downloads.map(({ description }) => description)
  server.registerTool(
    'export_frame',
    {
      title: `Export frame as ${['image', ...formats.map((f) => f.toUpperCase())].join(', ')} or PDF`,
      description:
        "Export the frame's CURRENT design. PNG/JPG return public URLs for publishing it elsewhere (CMS media library, social post, og:image; the URL re-renders when the frame changes) at `scale` (default 2x; 1, 3 or 4 for other sizes). " +
        [
          ...descriptions,
          'PDF returns the file itself (an embedded application/pdf resource): vector, text selectable, one page per frame sized to the frame; pass frame_ids to put several frames of the same canvas into one multi-page PDF (pages in the order given: frame_id first, then frame_ids as listed). PRINT-PDF is the file for a print shop: PDF/X in CMYK through the print profile, solid colors mapped in print_colors at their exact inks, pure black as black ink only, TrimBox/BleedBox from bleed_mm and crop marks, plus a preflight list (low-resolution images, too much ink).',
        ].join(' '),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        frame_id: z.string(),
        format: z
          .enum(['png', 'jpg', ...formats, 'pdf', 'print-pdf'])
          .optional()
          .describe('default png'),
        quality: z.number().min(1).max(100).optional().describe('jpg only, default 90'),
        scale: z
          .number()
          .min(MIN_EXPORT_SCALE)
          .max(MAX_EXPORT_SCALE)
          .optional()
          .describe(
            `png/jpg only: pixel density, default ${DEFAULT_EXPORT_SCALE} (a 1080x1350 frame at 2 is 2160x2700). Above 2 a very large frame comes down to fit the render limit; the returned width and height are what you get.`,
          ),
        frame_ids: z
          .array(z.string())
          .max(MAX_PDF_FRAMES)
          .optional()
          .describe(
            `pdf/print-pdf only: more frames from the same canvas to include as extra pages, in this order after frame_id (up to ${MAX_PDF_FRAMES} in all)`,
          ),
        bleed_mm: z
          .number()
          .min(0)
          .max(MAX_BLEED_MM)
          .optional()
          .describe(
            `print-pdf only: the bleed the frame is drawn with on each side, default ${DEFAULT_BLEED_MM} (the frame is the trim size plus this, e.g. A4 + 3mm = 818x1147)`,
          ),
        crop_marks: z.boolean().optional().describe('print-pdf only: crop marks around the trim, default true'),
        pdfx: z
          .enum(['x4', 'x1a'])
          .optional()
          .describe('print-pdf only: PDF/X-4 (default) or PDF/X-1a when the printer asks for it'),
        profile: z
          .string()
          .optional()
          .describe(
            "print-pdf only: the CMYK profile's id, e.g. the printer's FOGRA39 or GRACoL; the server's default when unset. An unknown id gets the default; the result names the profile used.",
          ),
        print_colors: z
          .array(
            z.object({
              hex: z.string().describe('#rrggbb as the design uses it'),
              cmyk: z.object({ c: z.number(), m: z.number(), y: z.number(), k: z.number() }).describe('inks 0-100'),
            }),
          )
          .max(300)
          .optional()
          .describe(
            "print-pdf only: design colors to print with exact inks for this export, on top of the canvas's print color map (no tokens needed)",
          ),
      },
    },
    async ({ frame_id, format, quality, scale, frame_ids, bleed_mm, crop_marks, pdfx, profile, print_colors }) => {
      const f = await frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      if (format === 'pdf') return exportPdf(f, frame_ids ?? [])
      if (format === 'print-pdf')
        return exportPrintPdf(
          f,
          frame_ids ?? [],
          parsePrintOptions({ bleed: bleed_mm, marks: crop_marks, pdfx, profile, printColors: print_colors }),
        )
      const file = downloads.find((item) => item.format === format)
      if (file) {
        return text({
          [`${file.format}_url`]: `${env.BETTER_AUTH_URL}/i/${frame_id}.${file.format}`,
          width: f.width,
          height: f.height,
          note: file.note,
        })
      }
      const ext = format === 'jpg' ? 'jpg' : 'png'
      const q = ext === 'jpg' ? `&quality=${quality ?? 90}` : ''
      const requested = fitExportScale(f, parseExportScale(scale ?? DEFAULT_EXPORT_SCALE) ?? DEFAULT_EXPORT_SCALE)
      const density = fullFrameRenderScale(f, requested)
      const pixels = exportPixelSize({ width: Math.round(f.width), height: Math.round(f.height) }, density)
      return text({
        image_url: `${env.BETTER_AUTH_URL}/i/${frame_id}.${ext}?scale=${requested}${q}`,
        download_url: `${env.BETTER_AUTH_URL}/i/${frame_id}.${ext}?scale=${requested}${q}&download`,
        scale: density,
        width: pixels.width,
        height: pixels.height,
        note: 'Public URL, no auth needed. To publish: fetch the URL and upload the bytes to the target platform (e.g. WordPress POST /wp/v2/media), or hotlink it directly — it always shows the current design.',
      })
    },
  )

  server.registerTool(
    'export_layer',
    {
      title: 'Export one layer of a frame as an image',
      description:
        "Export a layer as PNG or JPG by element_id or CSS selector (first match). The image includes the background within the layer's bounds. Returns public URLs that re-render when the frame changes.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        ...TOOL_SHAPES.export_layer,
      },
    },
    async ({ frame_id, element_id, selector, format, quality, scale }) => {
      const f = await frameFor(frame_id, 'view')
      if (!f) return noFrame(frame_id)
      if (!element_id === !selector) return err('pass exactly one of element_id or selector')
      const result = await layerExport(f, element_id ? { elementId: element_id } : { selector: selector! }, {
        format,
        quality,
        scale,
      })
      if (!result.ok) return err(result.error)
      const { ok: _ok, ...urls } = result
      return text(urls)
    },
  )
}
