import { extensions } from '../../extensions.ts'
import { startUpload, UploadLimitError } from '../../agents/mcp/rateLimits.ts'
import { rateLimiter } from '../../http/rateLimit.ts'
import { env } from '../../env.ts'
import { refuse, routesOn } from '../../http/apiRoute.ts'
import type express from 'express'
import { renderableFrame } from '../../canvas/frames/unloadedFrames.ts'
import { NO_PAGES, store } from '../../canvas/store.ts'
import { cachedCapture, getImage } from '../../render/previews.ts'
import { LayerNotFoundError, layerRefFromQuery, layerSelector } from '../../render/layerExport.ts'
import { addCanvasFont, uploadedFontResult } from '../canvasFontUpload.ts'
import { MAX_FONT_BYTES } from '../../../shared/fonts.ts'
import { readSession } from '../../accounts/sessions.ts'
import { uploadCap } from '../../workspaces/entitlements.ts'
import { reportError } from '../../ops/errorReports.ts'
import { getAsset, beginTicketUpload, endTicketUpload, createAsset, storeAsset } from '../assets.ts'
import { keep } from '../../db/writes/journal.ts'
import * as backgrounds from '../backgrounds.ts'
import { serveIcon } from '../iconProxy.ts'
import { servePhoto } from '../photoProxy.ts'
import * as storage from '../storage.ts'
import {
  exportScaleSuffix,
  fitExportScale,
  fullFrameRenderScale,
  parseExportScale,
} from '../../../shared/exportScale.ts'
import { holdForResponse } from '../../http/middleware/canvasLoading.ts'
import { canvas } from '../../http/middleware/gates.ts'
import { sendRenderFailure } from '../../http/middleware/errors.ts'
import { messageOf } from '../../http/http.ts'

export function mountFrameImageRoutes(app: express.Express): void {
  /* ------------------------------------------------------------------ */
  /* Public frame images: /i/<frameId>.png|jpg — shareable/hotlinkable   */
  /* (og:image etc). Unauthenticated by the same unguessable-id logic as */
  /* canvas share links; renders the CURRENT frame, so embedded images   */
  /* stay up to date as the design iterates. Caching, rate limiting and  */
  /* render dispatch live in previews.ts — this route is HTTP only.      */
  /* ------------------------------------------------------------------ */

  const downloads = new Map(
    extensions.flatMap(({ publicFrameExport: file }) =>
      file ? [[file.format, { file, limit: rateLimiter({ limit: file.perMinute, windowMs: 60_000 }) }] as const] : [],
    ),
  )

  /* how long a browser may keep a frame's image: a frame changes, its URL does not */
  const FRAME_IMAGE_MAX_AGE = 60
  const FRAME_IMAGE_CACHE = `public, max-age=${FRAME_IMAGE_MAX_AGE}`

  app.get('/i/:id.:ext', async (req, res) => {
    const { id, ext } = req.params as { id: string; ext: string }
    if (ext !== 'png' && ext !== 'jpg' && !downloads.has(ext)) return res.status(404).end()
    /* metadata only: a cached image needs no html, and a render reads the
       one frame's html when it starts (renderableFrame). A canvas not in
       memory is opened (one in memory is not: a cached image is served without
       its actor's content), and kept in memory until the image is sent */
    const frame = store.getFrame(id) ?? (await store.openFrame(id))
    if (!frame) return res.status(404).end()
    holdForResponse(res, frame.canvasId, NO_PAGES)

    if (req.query.capture !== undefined) {
      if (ext !== 'jpg' || typeof req.query.capture !== 'string') return res.status(404).end()
      const buf = await cachedCapture(frame, req.query.capture)
      if (!buf) return res.status(404).end()
      return res.set('Cache-Control', FRAME_IMAGE_CACHE).type('image/jpeg').send(buf)
    }

    if (ext !== 'png' && ext !== 'jpg') {
      const { file, limit } = downloads.get(ext)!
      const label = file.format.toUpperCase()
      if (!limit.take(req.ip ?? 'unknown')) {
        res.set('Retry-After', '60')
        return res.status(429).json({ error: `${label} export rate limit — wait a minute` })
      }
      try {
        const source = await renderableFrame(id)
        if (!source) return res.status(404).end()
        const buf = await file.render(source)
        const safe = frame.name.replace(/[^\w\- ]+/g, '').trim() || 'frame'
        res.set('Content-Type', file.contentType)
        res.set('Content-Disposition', `attachment; filename="${safe}.${file.format}"`)
        return res.send(buf)
      } catch (e) {
        return sendRenderFailure(res, e, `${label} export failed`)
      }
    }

    /* ?element=<data-doop-id> or ?selector=<css>: one layer, cut from the render */
    const layer = layerRefFromQuery(req.query)
    if (layer === null)
      return res.status(400).json({ error: 'element must be a data-doop-id; selector a CSS selector' })
    /* any multiplier the export picker offers; a missing or unreadable one
       is 1x, as before there was a picker */
    const requested = fitExportScale(frame, parseExportScale(req.query.scale) ?? 1)
    const preview = !layer && ext === 'jpg' && req.query.preview !== undefined
    const scale = layer || preview ? requested : fullFrameRenderScale(frame, requested)
    const download = req.query.download !== undefined
    const redirect = req.method === 'GET' && !download && req.query.card === undefined
    let result: Awaited<ReturnType<typeof getImage>>
    try {
      result = await getImage(frame, {
        ext,
        scale,
        quality: Math.min(100, Math.max(1, Number(req.query.quality) || 90)),
        /* ?preview — the dashboard-card variant; see previews.ts */
        preview,
        card: req.query.card !== undefined && !download && !layer && !preview && ext === 'jpg',
        reuseStored: redirect,
        layer: layer ? layerSelector(layer) : undefined,
        ip: req.ip ?? 'unknown',
        /* the render limit targets anonymous hotlink abuse — a logged-in user
           loading a dashboard of many canvases shouldn't hit it (and behind
           the Railway proxy many users can share one req.ip). Only called
           when the budget is exhausted, so cached serves stay auth-free. */
        isAuthenticated: async () => !!(await readSession(req).catch(() => null)),
      })
    } catch (e) {
      if (e instanceof LayerNotFoundError) return res.status(404).json({ error: e.message })
      return sendRenderFailure(res, e)
    }
    if (result.status === 'rate-limited') {
      res.set('Retry-After', '60')
      return res.status(429).json({ error: 'render rate limit — cached URLs are unaffected' })
    }
    let buf: Buffer | null
    if ('stored' in result) {
      /* the image rests in the bucket (ASSET_REDIRECTS): the browser is sent there for it, and a
         request a redirect cannot serve reads it back: a HEAD, a download with its file name, and
         an agent app's preview card (`?card`), whose host lets images load from this origin alone */
      const link = redirect ? await storage.signedGetUrl(result.stored, { cacheControl: FRAME_IMAGE_CACHE }) : null
      if (link) {
        res.set('Cache-Control', `public, max-age=${Math.min(FRAME_IMAGE_MAX_AGE, link.maxAge)}`)
        return res.redirect(302, link.url)
      }
      buf = await storage.getObject(result.stored)
      if (!buf) return res.status(500).json({ error: 'render failed' })
    } else {
      buf = result.buf
    }

    res.set('Content-Type', ext === 'jpg' ? 'image/jpeg' : 'image/png')
    res.set('Cache-Control', FRAME_IMAGE_CACHE)
    if (download) {
      const safe = frame.name.replace(/[^\w\- ]+/g, '').trim() || 'frame'
      const part = layer ? ` ${'elementId' in layer ? layer.elementId : 'layer'}` : ''
      res.set('Content-Disposition', `attachment; filename="${safe}${part}${exportScaleSuffix(scale)}.${ext}"`)
    }
    res.send(buf)
  })
}

export function mountPublicAssetRoutes(app: express.Express): void {
  /* ------------------------------------------------------------------ */
  /* Uploaded assets: /a/<assetId>.<ext> — written once by the upload_asset */
  /* MCP tool, immutable thereafter, so far-future caching is safe. Public  */
  /* by the same unguessable-id logic as /i/ (frame HTML embedding these    */
  /* URLs renders for anyone who can see the canvas).                       */
  /* ------------------------------------------------------------------ */

  /* With ASSET_REDIRECTS the browser is sent to a signed link on the bucket and fetches the bytes
     there: no database read, no download through this process. The redirect carries the open CORS
     header too, since a CORS fetch (a font, a mask) checks every hop. SVGs and capture stylesheets stay on the app origin so their response policies apply
     and a capture can allow its exact stylesheet URL. */
  async function redirectToBucket(req: express.Request, res: express.Response, id: string, ext: string) {
    /* a link is signed for GET alone, so the bucket refuses a HEAD that follows the redirect */
    if (req.method !== 'GET') return false
    if (ext === 'svg' || ext === 'css' || !/^[A-Za-z0-9_-]+$/.test(id) || !/^[a-z0-9]+$/.test(ext)) return false
    const link = await storage.signedGetUrl(`${id}.${ext}`, {
      downloadAs: req.query.download !== undefined ? `${id}.${ext}` : undefined,
    })
    if (!link) return false
    res.set('Cache-Control', `public, max-age=${link.maxAge}`)
    res.set('Access-Control-Allow-Origin', '*')
    res.redirect(302, link.url)
    return true
  }

  app.get('/a/:id.:ext', async (req, res) => {
    const { id, ext } = req.params as { id: string; ext: string }
    try {
      if (await redirectToBucket(req, res, id, ext)) return
      const found = await getAsset(id)
      if (!found || found.meta.ext !== ext) return res.status(404).end()
      res.set('Content-Type', found.meta.mime)
      res.set('Cache-Control', 'public, max-age=31536000, immutable')
      res.set('X-Content-Type-Options', 'nosniff')
      /* CSS mask-image fetches
         with CORS, and frames render in sandboxed iframes whose origin is
         opaque — without this header every masked layer silently disappears.
         Assets are public by unguessable id, so open CORS gives nothing away. */
      res.set('Access-Control-Allow-Origin', '*')
      /* Limit what user-supplied SVG and CSS assets can load when opened directly. */
      if (found.meta.mime === 'image/svg+xml' || found.meta.mime === 'text/css')
        res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
      if (req.query.download !== undefined) res.set('Content-Disposition', `attachment; filename="${id}.${ext}"`)
      res.send(found.buf)
    } catch (e) {
      reportError(e, { where: 'assets.read', req })
      res.status(500).json({ error: messageOf(e, 'asset fetch failed') })
    }
  })

  /* Curated background library (server/assets/backgrounds.ts): /bg/<id>.webp and  */
  /* /bg/<id>-t.webp straight from object storage. Public and immutable —  */
  /* the catalog is checked in, the bytes are put there by the import      */
  /* script and never rewritten under the same id.                         */
  app.get('/bg/:file', async (req, res) => {
    const key = backgrounds.keyForFile(req.params.file)
    if (!key) return res.status(404).end()
    try {
      const buf = await storage.getObject(key)
      if (!buf) return res.status(404).end()
      res.set('Content-Type', 'image/webp')
      res.set('Cache-Control', 'public, max-age=31536000, immutable')
      res.set('X-Content-Type-Options', 'nosniff')
      res.send(buf)
    } catch (e) {
      reportError(e, { where: 'backgrounds.read', req })
      res.status(500).json({ error: messageOf(e, 'background fetch failed') })
    }
  })

  /* search_icons' icons from Doop's origin (server/assets/iconProxy.ts) */
  app.get('/icons/iconify/:prefix/:file', (req, res) => void serveIcon(req, res))
  /* search_images' photos from Doop's origin (server/assets/photoProxy.ts) */
  app.get('/photos/pexels/:file', (req, res) => void servePhoto(req, res))

  /* ------------------------------------------------------------------ */
  /* One-time asset uploads: the upload_asset MCP tool mints a ticket and */
  /* the agent curls the file here (curl -T file /u/<token>), so bytes    */
  /* go disk -> doop without ever passing through the model. Mounted      */
  /* before express.json — the body IS the file. The token is the         */
  /* capability: unguessable, single-use, 15-minute TTL.                  */
  /* ------------------------------------------------------------------ */

  /* A font ticket's command ends the URL with a slash, so curl appends the
     local file name (/u/<token>/Oxanium-Light.ttf) and the library keeps it. */
  app.put<{ token: string; name?: string }>(['/u/:token', '/u/:token/:name'], async (req, res) => {
    const token = req.params.token ?? ''
    const ticket = beginTicketUpload(token)
    if (!ticket)
      return res
        .status(410)
        .json({ error: 'invalid, expired or already-used upload ticket — request a new one via the upload_asset tool' })
    let success = false
    try {
      using upload = startUpload(ticket.ownerId ?? ticket.uploadedBy)
      /* on any early rejection, destroy the request stream — otherwise curl
         keeps sending a body nobody reads and the connection deadlocks */
      const font = ticket.kind === 'font'
      /* the ticket's canvas, kept in memory while the file comes in */
      if (store.canvasIfLoaded(ticket.canvasId) ?? (await store.open(ticket.canvasId)))
        holdForResponse(res, ticket.canvasId, NO_PAGES)
      const imageCap = await uploadCap({ canvasId: ticket.canvasId, userId: ticket.ownerId })
      const cap = font ? MAX_FONT_BYTES : imageCap.bytes
      const tooBig = font ? `file exceeds the ${cap / 1024 / 1024} MB limit` : imageCap.exceeded
      const length = Number(req.headers['content-length'] ?? 0)
      if (length > cap) {
        res.status(413).json({ error: tooBig })
        req.destroy()
        return
      }
      if (length) upload.charge(length)
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        total += (chunk as Buffer).length
        if (total > cap) {
          res.status(413).json({ error: tooBig })
          req.destroy()
          return
        }
        if (!length) upload.charge((chunk as Buffer).length)
        chunks.push(chunk as Buffer)
      }
      if (font) {
        if (!ticket.ownerId) return res.status(400).json({ error: 'fonts are added by a signed-in account' })
        const added = await addCanvasFont(
          ticket.canvasId,
          { id: ticket.ownerId, name: ticket.uploadedBy },
          Buffer.concat(chunks),
          req.params.name ?? 'font',
        )
        success = true
        return res.json(uploadedFontResult(added))
      }
      const asset = await createAsset(
        Buffer.concat(chunks),
        { canvasId: ticket.canvasId, ownerId: ticket.ownerId, uploadedBy: ticket.uploadedBy },
        imageCap,
      )
      success = true
      const url = `${env.BETTER_AUTH_URL}/a/${asset.id}.${asset.ext}`
      res.json({
        ok: true,
        url,
        mime: asset.mime,
        size_bytes: asset.size,
        usage: `<img src="${url}" alt="">`,
        note: 'Permanent public URL — reference it in frame HTML.',
      })
    } catch (e) {
      if (e instanceof UploadLimitError) {
        res.set('Retry-After', String(e.retryAfter)).set('Connection', 'close').status(429).json({ error: e.message })
        return
      }
      res.status(400).json({ error: messageOf(e, 'upload failed') })
    } finally {
      endTicketUpload(token, success)
    }
  })
}

export function mountCanvasAssetRoutes(app: express.Express): void {
  /* Pasted images use the same type detection and plan limits as MCP uploads.
     A capture stylesheet is stored with a fixed CSS media type and a 5 MB cap. */
  routesOn(app)('POST /api/canvases/:id/assets', canvas('edit'), async ({ canvas, user, file, req }) => {
    try {
      const meta = { canvasId: canvas.id, ownerId: user.id, uploadedBy: user.name }
      const limit = await uploadCap({ canvasId: canvas.id, userId: user.id })
      const stylesheet = req.is('text/css')
      if (stylesheet && (!file.length || file.length > Math.min(5_000_000, limit.bytes)))
        return refuse(400, 'Capture stylesheet must be between 1 byte and 5 MB')
      keep()
      const asset = stylesheet
        ? await storeAsset(file, { mime: 'text/css', ext: 'css' }, meta)
        : await createAsset(file, meta, limit)
      /* absolute like the MCP flow: frame HTML renders inside sandboxed
         srcdoc iframes where root-relative URLs don't resolve */
      return { url: `${env.BETTER_AUTH_URL}/a/${asset.id}.${asset.ext}`, mime: asset.mime, size: asset.size }
    } catch (error) {
      return refuse(400, messageOf(error, 'upload failed'))
    }
  })
}
