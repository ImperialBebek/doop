import { recordOf } from '../../../shared/isRecord.ts'
import { env } from '../../env.ts'
import { mailSentTo } from '../mailer.ts'
import express from 'express'
import { sql } from 'drizzle-orm'
import { store } from '../../canvas/store.ts'
import * as actions from '../../canvas/actions.ts'
import { db } from '../../db/index.ts'
import * as persist from '../../db/persist.ts'
import { recheckOpenAccess } from '../../realtime/access.ts'
import { expireAgentPresence } from '../../realtime/presence.ts'

export function mountHealthRoutes(app: express.Express): void {
  /* The headless renderer's counters, for an uptime check that alerts when
     renders stop (kills climbing, a queue that never drains). Lazy, so a boot
     never pays for puppeteer-core just to answer it. */
  app.get('/healthz/renderer', async (_req, res) => {
    const { rendererStatus } = await import('../../render/screenshot.ts')
    res.json(rendererStatus())
  })

  /* how many canvases have their frame HTML in memory (store.load / evictIdle), and the database
     writes that failed since boot, by table (persist.writeFailureCounts) */
  app.get('/healthz/store', (_req, res) => {
    res.json({
      ...store.stats(),
      writeFailures: persist.writeFailureCounts(),
    })
  })

  /* for tests only (tests/harness.ts sets DOOP_TEST_HOOKS): answers once the database writes the
     server has waiting have landed, so a test restarts on stored state instead of guessing how long
     the frame debounce and the writes behind it take (persist.settleWrites) */
  if (env.DOOP_TEST_HOOKS) {
    app.post('/test/settle-writes', async (_req, res) => {
      await persist.settleWrites((id) => store.getFrame(id))
      res.json({ ok: true })
    })
    /* what CANVAS_IDLE_MS with nobody doing anything leads to, now, so a test reads stored state
       without a restart: agents' presence and the design history's bursts end, and the idle sweep
       drops what nobody is using from memory, its writes stored first. Answers whether the canvas
       named (every canvas, when none is) has left memory. */
    app.post('/test/drop-idle', async (req, res) => {
      expireAgentPresence(Date.now() + env.CANVAS_IDLE_MS)
      await persist.settleWrites((id) => store.getFrame(id))
      store.evictIdle(0)
      actions.endBursts()
      const { canvasId } = req.query
      res.json({
        dropped: typeof canvasId === 'string' ? !store.canvasIfLoaded(canvasId) : store.stats().canvases === 0,
      })
    })
    /* the 30 s access re-check, now, so a test need not wait for it */
    app.post('/test/recheck-access', async (_req, res) => {
      await recheckOpenAccess()
      res.json({ ok: true })
    })
    /* the mail sent to one address, oldest first, so a test can open the links in it. Never in
       production: reset and verification links are in it, so it would hand out any account */
    if (!env.isProduction)
      app.get('/test/mail', (req, res) => {
        res.json(mailSentTo(typeof req.query.to === 'string' ? req.query.to : ''))
      })
    /* one SQL statement on the server's own database, answered with its rows: a test stands in for
       someone changing the database by hand (an embedded PGlite has one writer, the server) */
    if (!env.isProduction)
      app.post('/test/sql', express.json(), async (req, res) => {
        const statement = recordOf(req.body).sql
        if (typeof statement !== 'string') return res.status(400).json({ error: 'Expected a SQL string' })
        const result = await db.execute(sql.raw(statement))
        res.json({ rows: result.rows })
      })
  }
}
