import { z } from 'zod'
import { anyNumber, orIgnored } from './fields.ts'
import { sent, type RouteTable } from './route.ts'

/* Frames as files. A GET each, so someone who may only look can export too. */

/** Which frames of a canvas, a page for each. */
const pages = z.object({
  /** their ids with commas between, in the order wanted */
  frames: orIgnored(z.string().transform((ids) => ids.split(',').filter(Boolean))),
  /** without `frames`: every visible one on this page, or on the first page */
  page: orIgnored(z.string().min(1)),
})

export const exportRoutes = {
  'GET /api/frames/:id/screenshot.png': {
    query: z.object({ scale: orIgnored(z.string()) }),
    answer: sent('image/png'),
  },
  /** a PDF for the screen, its text and shapes kept as such */
  'GET /api/canvases/:id/export.pdf': { query: pages, answer: sent('application/pdf') },
  /** a PDF for a print shop, in CMYK. What it found wrong on the way is in the
   *  `X-Doop-Export-Warnings` header */
  'GET /api/canvases/:id/export-print.pdf': {
    query: pages.extend({
      /** in millimetres */
      bleed: orIgnored(anyNumber),
      /** crop marks: `1` or `0` */
      marks: orIgnored(z.string()),
      /** the standard to follow: `x4`, or `x1a` */
      pdfx: orIgnored(z.string()),
      /** black text in black ink alone: `1` or `0` */
      black: orIgnored(z.string()),
      /** the id of the CMYK profile */
      profile: orIgnored(z.string()),
    }),
    answer: sent('application/pdf'),
  },
} satisfies RouteTable
