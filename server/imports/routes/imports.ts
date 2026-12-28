import type express from 'express'
import { extensions } from '../../extensions.ts'
import { createImportedWebpageFrame } from '../webpageImport.ts'
import { landImportFrame } from '../../canvas/canvasWrites.ts'
import { rateLimiter } from '../../http/rateLimit.ts'
import { userActor, requireCanvas } from '../../http/middleware/canvasAccess.ts'
import { undoRequestWrites, importRefusal } from '../../http/middleware/errors.ts'
import { loadCanvas } from '../../http/middleware/canvasLoading.ts'

/* Import one page immediately, or discover + import a user-reviewed set of
   same-site pages. Discovery and capture are separate requests on purpose:
   nothing gets added to the canvas until the user confirms the page list. */
const imports = rateLimiter({ limit: 5, windowMs: 60_000 })
export function takeImportSlot(userId: string): boolean {
  return imports.take(userId)
}

export function mountImportRoutes(app: express.Express): void {
  app.post('/api/canvases/:id/import/discover', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    try {
      const { discoverSitePages, assertPublicHttpUrl } = await import('../importer.ts')
      const url = String(req.body?.url ?? '')
      assertPublicHttpUrl(url)
      if (!takeImportSlot(req.user!.id)) return res.status(429).json({ error: 'too many imports — wait a minute' })
      res.json(await discoverSitePages(url))
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : 'page discovery failed' })
    }
  })

  /* Extension routes share the canvas gate and import rate slot. */
  for (const extension of extensions) {
    if (extension.canvasRouter) {
      app.use(
        `/api/canvases/:id/${extension.canvasPath ?? extension.id}`,
        loadCanvas,
        extension.canvasRouter({ requireCanvas, takeImportSlot, undoRequest: undoRequestWrites }),
      )
    }
  }

  /* Imports write through the canvas write entry. Whatever fails (a capture, a file that cannot
     be read, a refused write) goes to `importRefusal`, which undoes the request first */
  app.post<{ id: string }>(
    '/api/canvases/:id/import',
    loadCanvas,
    async (req: express.Request<{ id: string }>, res: express.Response) => {
      const canvas = await requireCanvas(req, res, req.params.id, 'edit')
      if (!canvas) return
      const { importSitePages, assertPublicHttpUrl, isSameSiteUrl, MAX_SITE_PAGES } = await import('../importer.ts')
      const requested: string[] | null = Array.isArray(req.body?.urls)
        ? (req.body.urls as unknown[]).map((value) => String(value))
        : null

      if (requested) {
        if (!requested.length) return res.status(400).json({ error: 'select at least one page' })
        if (requested.length > MAX_SITE_PAGES) {
          return res.status(400).json({ error: `a website import is limited to ${MAX_SITE_PAGES} pages` })
        }
        /* Validate the whole batch before consuming a slot or opening Chromium. */
        const validated = requested.map((url) => assertPublicHttpUrl(url))
        const [first, ...rest] = validated
        if (first && rest.some((url) => !isSameSiteUrl(url, first))) {
          return res.status(400).json({ error: 'all selected pages must belong to the same website' })
        }
        const urls = [...new Set(validated.map((url) => url.href))]
        if (!takeImportSlot(req.user!.id)) return res.status(429).json({ error: 'too many imports — wait a minute' })

        const captures = await importSitePages(urls)
        const actor = userActor(req)
        const frames = []
        const failures: { url: string; error: string }[] = []
        const rightmost = canvas.frames.reduce((right, frame) => Math.max(right, frame.x + frame.width), 0)
        const startX = canvas.frames.length ? rightmost + 80 : 120
        const columns = 3
        let column = 0
        let y = 120
        let rowHeight = 0

        for (const capture of captures) {
          if (!capture.page) {
            failures.push({ url: capture.url, error: capture.error ?? 'import failed' })
            continue
          }
          const imported = capture.page
          /* page by page: one refused is reported like a page that could not be captured, and
             the pages already landed stay */
          const landed = await landImportFrame('website import', canvas.id, {
            type: 'create-frame',
            input: {
              name: imported.title.slice(0, 80),
              x: startX + column * (imported.width + 80),
              y,
              width: imported.width,
              height: imported.height,
              html: imported.html,
            },
            actor,
          })
          if (!landed.ok || !landed.result) {
            failures.push({ url: capture.url, error: landed.ok ? 'canvas not found' : landed.error.message })
            continue
          }
          frames.push(landed.result)
          rowHeight = Math.max(rowHeight, imported.height)
          column++
          if (column === columns) {
            column = 0
            y += rowHeight + 80
            rowHeight = 0
          }
        }
        return res.json({ frames, failures })
      }

      const url = String(req.body?.url ?? '')
      /* Validate before consuming a rate-limit slot — typos shouldn't burn quota. */
      assertPublicHttpUrl(url)
      if (!takeImportSlot(req.user!.id)) return res.status(429).json({ error: 'too many imports — wait a minute' })
      const { frame } = await createImportedWebpageFrame({ canvasId: canvas.id, url, actor: userActor(req) })
      if (!frame) return res.status(404).json({ error: 'canvas not found' })
      res.json(frame)
    },
    importRefusal('import failed'),
  )
}
