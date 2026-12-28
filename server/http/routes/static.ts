import { env } from '../../env.ts'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { canvasAppBanner } from '../../../shared/iosApp.ts'

export function mountStaticRoutes(app: express.Express): void {
  /* robots + minimal sitemap for every deployment */
  app.get('/robots.txt', (_req, res) => {
    res
      .type('text/plain')
      .send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /c/\n\nSitemap: ${env.BETTER_AUTH_URL}/sitemap.xml\n`)
  })
  app.get('/sitemap.xml', (_req, res) => {
    res
      .type('application/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${env.BETTER_AUTH_URL}/</loc></url>\n</urlset>\n`,
      )
  })

  /* production: serve the built client */
  if (env.isProduction) {
    const dist = path.join(process.cwd(), 'dist')
    /* Vite gives every asset a content hash. Keep the rest of dist revalidated. */
    app.use('/assets', express.static(path.join(dist, 'assets'), { immutable: true, maxAge: '1y' }))
    app.use(express.static(dist))
    /* a missing bundle or source map is a 404, not the app shell: HTML served
       as a .js or .map breaks module loads and source map resolution */
    app.get('/assets/{*splat}', (_req, res) => res.sendStatus(404))
    /* Safari reads Smart App Banners from the initial document, before React
       mounts. The native app checks the canvas link against its signed-in server. */
    let canvasIndex: string | undefined
    app.get('/c/:canvasId', (req, res) => {
      canvasIndex ??= readFileSync(path.join(dist, 'index.html'), 'utf8')
      const content = canvasAppBanner(req.params.canvasId, new URL(env.BETTER_AUTH_URL).origin)
      res
        .type('html')
        .send(canvasIndex.replace('</head>', `<meta name="apple-itunes-app" content="${content}"></head>`))
    })
    /* `root`: Express 5 refuses a file under a dot folder, and only the part below the root is checked */
    app.get('/{*splat}', (_req, res) => res.sendFile('index.html', { root: dist }))
  }
}
