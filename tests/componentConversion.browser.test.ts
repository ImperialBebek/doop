import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { expect, it } from 'vitest'
import { componentRow } from '../server/db/contentRows.ts'
import type { Db } from '../server/db/index.ts'
import * as schema from '../server/db/schema.ts'
import { maintainServerFrame } from '../server/db/writes/componentMaintenance.ts'
import { findBrowserPath } from '../server/render/screenshot.ts'
import { auditFrame } from '../shared/componentMaintenance.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import type { Canvas } from '../shared/types.ts'
import { openBrowser } from './browser.ts'
import { Client, startServer } from './harness.ts'

const badge = {
  ...blankComponent(() => 'cbadge0001', { name: 'Badge', by: 'Ada', now: 1 }),
  rev: 1,
  template: '<span data-doop-part="root" data-doop-prop="label">Default</span>',
  props: [{ name: 'label', type: 'text' as const }],
  css: '[data-doop-instance="cbadge0001"]{background:var(--accent);padding:8px}',
}
const card = {
  ...blankComponent(() => 'ccard00001', { name: 'Card', by: 'Ada', now: 1 }),
  rev: 1,
  template:
    '<a href="#detail" data-doop-part="root"><svg width="18" height="18" data-doop-part="icon"><circle cx="9" cy="9" r="9" fill="currentColor" data-doop-part="dot"/></svg><doop-use component="cbadge0001" data-doop-part="tag" label="Crème 🦀"></doop-use></a>',
  css: '[data-doop-instance="ccard00001"]{display:flex;gap:10px;align-items:center;color:#234}',
}
const components = [card, badge]
const source = `<!doctype html><html><head><style>
  main{--accent:#fd0}
  @media (max-width:500px){ main{--accent:#cdf} }
</style></head><body><main><doop-use component="ccard00001" id="abc123"></doop-use>
<p id="detail" data-doop-id="xyz123">Authored &amp; linked</p></main></body></html>`

it.skipIf(!findBrowserPath())(
  'preserves nested bindings, anchors and pixels across conversion, two reopens and rollback',
  async () => {
    const env = { DURABLE_ACTORS_CONTROL_PLANE_URL: '', DOOP_TEST_COMPONENT_CUTOVER: 'true' }
    let server = await startServer(env)
    try {
      const owner = await new Client(server).signUp('conversion@example.test', 'Ada')
      const created = await owner.post('/api/canvases', { name: 'Conversion' })
      expect(created.ok).toBe(true)
      const canvas = (await created.json()) as Canvas
      const canvasId = canvas.id
      const row = { canvasId, id: 'view', updatedAt: 1, html: wakingHtml(source, components, 'view') }
      const report = auditFrame('server', row, components, 2)
      if (report.kind !== 'convert') throw new Error(JSON.stringify(report))

      // Each read starts a fresh server on the same files. Only the stopped
      // database is opened for maintenance. The browser gets the actual
      // composed HTML from the authenticated canvas read on each boot.
      const reopen = async (action: 'seed' | 'apply' | 'check' | 'restore') => {
        await server.settleWrites()
        await server.stop({ keepData: true })
        const client = new PGlite(join(server.dataDir, 'data', 'pg'))
        try {
          const db = drizzle(client, { schema }) as unknown as Db
          if (action === 'seed') {
            await db.insert(schema.components).values(components.map((def) => componentRow(canvasId, def)))
            await db.insert(schema.frames).values({
              ...row,
              name: 'Page',
              x: 0,
              y: 0,
              width: 1024,
              height: 240,
              createdAt: 1,
              updatedBy: 'Ada',
              pageId: canvas.pages![0]!.id,
            })
          } else if (action !== 'check') {
            expect(await maintainServerFrame(db, report.backup, action)).toBe(
              action === 'apply' ? 'applied' : 'restored',
            )
          }
          const [stored] = await db.select().from(schema.frames).where(eq(schema.frames.id, row.id))
          if (action === 'apply' || action === 'check') {
            expect(stored!.html).toContain('<doop-use')
            expect(stored!.updatedAt).toBe(report.backup.convertedVersion)
            expect(auditFrame('server', stored!, components).kind).toBe('unchanged')
          } else expect(stored!.html).toBe(row.html)
        } finally {
          await client.close()
        }
        server = await startServer(env, server.dataDir)
        const res = await owner.get('/api/canvases/' + canvasId)
        expect(res.status).toBe(200)
        const loaded = (await res.json()) as Canvas
        const frame = loaded.frames.find((f) => f.id === row.id)
        expect(frame).toBeDefined()
        return frame!.html
      }
      const original = await reopen('seed')
      const first = await reopen('apply')
      const second = await reopen('check')
      const restored = await reopen('restore')
      const browser = await openBrowser()
      try {
        const render = async (html: string, width: number) => {
          const page = await browser.newPage()
          try {
            await page.setViewport({ width, height: 240 })
            await page.setContent(html)
            const dom = await page.evaluate(() => ({
              body: document.body.innerHTML,
              label: document.querySelector('a span')!.textContent,
              color: getComputedStyle(document.querySelector('a span')!).backgroundColor,
              target: document.querySelector(document.querySelector('a')!.hash)!.textContent,
            }))
            return {
              ...dom,
              pixels: createHash('sha256')
                .update(await page.screenshot())
                .digest('hex'),
            }
          } finally {
            await page.close()
          }
        }
        for (const width of [390, 1024]) {
          const before = await render(original, width)
          expect(before).toMatchObject({
            label: 'Crème 🦀',
            color: width === 390 ? 'rgb(204, 221, 255)' : 'rgb(255, 221, 0)',
            target: 'Authored & linked',
          })
          expect(before.body).toContain('data-doop-id="abc123"')
          for (const html of [first, second, restored]) expect(await render(html, width)).toEqual(before)
        }
      } finally {
        await browser.close()
      }
    } finally {
      await server.stop()
    }
  },
  60000,
)
