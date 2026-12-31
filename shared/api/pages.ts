import { z } from 'zod'
import { MAX_GUIDE_POSITION, roundGuidePosition } from '../guides.ts'
import { normalizePageBackground } from '../pageBackground.ts'
import { parsePrintColors, type PrintColor } from '../printColors.ts'
import type { SectionHandoff } from '../sectionHandoff.ts'
import { handoffEdit, restoredSections, sectionEdit } from '../sectionSchemas.ts'
import type { CanvasGuide, CanvasPageInfo, CanvasSection, WireFrame } from '../types.ts'
import { actor, orIgnored, readBy, worded } from './fields.ts'
import { json, type RouteTable } from './route.ts'

const pageList = z
  .array(
    z.object({
      id: z.string().max(100).regex(/\S/),
      name: z.string().max(100).trim().min(1),
      sections: restoredSections.optional(),
    }),
  )
  .min(1)
  .max(100)
  .refine((pages) => new Set(pages.map(({ id }) => id)).size === pages.length)

export const pageRoutes = {
  /** the canvas's pages, whole and in order. `expectedPages` is the list they were made from: once
   *  someone else has changed it the answer is a 409 with `pages` as they are */
  'PUT /api/canvases/:id/pages': {
    body: z.object({
      pages: worded('Provide 1–100 pages with unique IDs and names of up to 100 characters.', pageList),
      expectedPages: orIgnored(
        z.array(z.object({ id: z.string(), name: z.string(), sections: restoredSections.optional() })),
      ),
    }),
    answer: json<CanvasPageInfo[]>(),
  },
  'PUT /api/canvases/:id/pages/:pageId/sections': {
    body: sectionEdit.extend({ actor }),
    answer: json<CanvasSection[]>(),
  },
  'PUT /api/canvases/:id/pages/:pageId/sections/:sectionId/handoff': {
    body: handoffEdit,
    answer: json<{ handoff: SectionHandoff | null; revision: number }>(),
  },
  /** a page's own canvas color; null puts the theme's paper back */
  'PUT /api/canvases/:id/pages/:pageId/background': {
    body: z.object({
      color: z
        .preprocess(
          (typed: string) => normalizePageBackground(typed),
          z.string('color must be a hex color such as #f5f5f5, or null'),
        )
        .nullable(),
    }),
    answer: json<CanvasPageInfo[]>(),
  },
  /** the frame a page's prototype flow starts on; null clears it */
  'PUT /api/canvases/:id/pages/:pageId/flow-start': {
    body: z.object({ frameId: z.string('frameId must be a string or null').nullable() }),
    answer: json<CanvasPageInfo[]>(),
  },
  /** a copy of the page, after it. `pagesOnDemand`: the caller reads the HTML of a large copy when it
   *  shows it. Without that (a tab on an older bundle) every frame has its own */
  'POST /api/canvases/:id/pages/:pageId/duplicate': {
    body: z.object({ pagesOnDemand: orIgnored(z.literal(true)) }),
    answer: json<{ page: CanvasPageInfo; pages: CanvasPageInfo[]; frames: WireFrame[] }>(),
    failure: 'Could not duplicate the page. Please try again.',
  },
  /** a ruler guide, one to a request, so two people dragging different ones never overwrite each
   *  other. The id is the client's, which lets undo put a removed guide back as itself */
  'PUT /api/canvases/:id/guides/:guideId': {
    body: z.object({
      axis: z.enum(['v', 'h'], "A guide's axis is 'v' or 'h'."),
      at: worded(
        `A guide sits within ${MAX_GUIDE_POSITION}px of the origin.`,
        z.number().min(-MAX_GUIDE_POSITION).max(MAX_GUIDE_POSITION),
      ).transform(roundGuidePosition),
      pageId: z.string('page not found'),
      frameId: z.string('frame not found').optional(),
    }),
    answer: json<CanvasGuide>(),
  },
  /** answers the same for a guide a collaborator has already removed */
  'DELETE /api/canvases/:id/guides/:guideId': { answer: json<{ ok: true }>() },
  /** the CMYK profiles a print export may pick, the default first */
  'GET /api/print/profiles': { answer: json<{ profiles: { id: string; name: string; condition: string }[] }>() },
  /** the solid colors that `frames` (ids, separated by commas) use, and the inks the canvas pins */
  'GET /api/canvases/:id/print-colors': {
    query: z.object({ frames: orIgnored(z.string()) }),
    answer: json<{ colors: { hex: string; uses: number }[]; printColors: PrintColor[] }>(),
  },
  /** the design colors that print with exact inks (shared/printColors.ts), all of them at once */
  'PUT /api/canvases/:id/print-colors': {
    body: z.object({
      colors: readBy(
        parsePrintColors,
        z.array(
          z.object({ hex: z.string(), cmyk: z.object({ c: z.number(), m: z.number(), y: z.number(), k: z.number() }) }),
        ),
      ),
    }),
    answer: json<{ printColors: PrintColor[] }>(),
  },
} satisfies RouteTable
