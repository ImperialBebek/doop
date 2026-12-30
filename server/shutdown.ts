import { recordOf } from '../shared/isRecord.ts'
import { flushSignals } from './agents/glassray.ts'
import { env } from './env.ts'
import type http from 'node:http'
import type express from 'express'
import type { WebSocketServer } from 'ws'
import { store } from './canvas/store.ts'
import { closeDb } from './db/index.ts'
import * as persist from './db/persist.ts'

export function installShutdown() {
  /* Shutdown (a deploy's SIGTERM): stop taking connections and requests, let the requests already
     running finish, write everything the server has waiting, and close the embedded database.
     SHUTDOWN_LIMIT_MS bounds the wait. The [shutdown] line reports pending writes, errors or timeouts. */
  let shuttingDown = false
  /* closes the doors once the HTTP and WebSocket servers exist (set where they are made) */
  let stopIntake = () => {}
  /* the requests being answered (the first middleware adds them), for a shutdown to wait for */
  const requestsInFlight = new Set<http.ServerResponse>()
  /* A GET event stream lasts as long as its reader stays, so it is not waited for. A request that
     answers with one (an MCP tool call) is, as is any request still awaiting its own durable write
     (a canvas copy), which the write queues do not know about. */
  const openRequests = () =>
    [...requestsInFlight].filter(
      (res) => !(res.req.method === 'GET' && String(res.getHeader('content-type') ?? '').includes('text/event-stream')),
    )
  /* what each open request is, for the log line when the limit runs out: its method and the route it
     matched, as written (`/api/live-activities/push-to-start/:token`), never the path it was sent to,
     which can carry a token. One that matched no route yet is named by its first path segment. */
  const nameRequests = (open: http.ServerResponse[]) =>
    open
      .map((res) => {
        const req = res.req as express.Request
        const route: unknown = recordOf(req.route).path
        const where =
          typeof route === 'string'
            ? `${req.baseUrl ?? ''}${route}`
            : `/${(req.originalUrl ?? '').split(/[/?]/)[1] ?? ''}…`
        return `${req.method} ${where}`
      })
      .join(', ')
  const requestsFinished = () =>
    new Promise<void>((resolve) => {
      const check = () => (openRequests().length ? setTimeout(check, 50) : resolve())
      check()
    })
  const describeWrites = (w: ReturnType<typeof persist.pendingWrites>) =>
    `${w.frames} unsaved frames, ${w.framesBeingWritten} frames being written, ${w.components} components, ${w.background} background writes, ${w.awaited} awaited writes`
  function shutDown(): void {
    if (shuttingDown) return
    shuttingDown = true
    const started = Date.now()
    setTimeout(() => {
      const open = openRequests()
      console.log(
        `[shutdown] the ${env.SHUTDOWN_LIMIT_MS} ms limit ran out; ${open.length} requests open${open.length ? ` (${nameRequests(open)})` : ''}, not stored: ${describeWrites(persist.pendingWrites())}`,
      )
      process.exit(0)
    }, env.SHUTDOWN_LIMIT_MS)
    stopIntake()
    const getFrame = (id: string) => store.getFrame(id)
    Promise.all([persist.flush(getFrame), requestsFinished()])
      .then(async ([waiting]) => {
        // A request can still queue a reaction while shutdown is waiting for it.
        await Promise.all([persist.flush(getFrame), flushSignals()])
        await closeDb()
        /* a write that failed its last try is still not stored: a dirty frame, above all */
        console.log(
          `[shutdown] done in ${Date.now() - started} ms; had waiting: ${describeWrites(waiting)}; not stored: ${describeWrites(persist.pendingWrites())}`,
        )
      })
      .catch((err) => console.error('[shutdown] failed', err))
      .finally(() => process.exit(0))
  }
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, shutDown)
  /* for tests only (tests/harness.ts spawns the server with an IPC channel): a `shutdown` message
     stops the server the way SIGTERM does. On Windows a signal cannot be caught, so `kill()` ends
     the process without the flush and a test restarting on the same database lost its writes. A
     harness that goes away (its channel closes) takes the server with it, rather than leave it
     holding the port and the data directory. */
  if (env.DOOP_TEST_HOOKS && process.channel) {
    process.on('message', (message) => {
      if (message === 'shutdown') shutDown()
    })
    process.once('disconnect', shutDown)
  }
  /* a server shutting down takes no new request, not even a health check: a request on a
     connection kept alive is refused and the connection closed, so the client's retry reaches
     the server taking over */
  const trackRequests: express.RequestHandler = (_req, res, next) => {
    if (shuttingDown) {
      res.set('Connection', 'close').set('Retry-After', '1').status(503).json({ error: 'the server is restarting' })
      return
    }
    /* A request is done once its handler answers. A client that goes away mid-handler closes the
       response first while the handler is still at work, perhaps awaiting a write of its own: it
       stays counted until the handler answers (`res.end` still runs then), or a minute at most */
    requestsInFlight.add(res)
    const done = () => requestsInFlight.delete(res)
    const end = res.end.bind(res)
    res.end = ((...args: Parameters<typeof end>) => {
      done()
      return end(...args)
    }) as typeof res.end
    res.once('close', () => {
      if (res.writableEnded) done()
      else setTimeout(done, 60_000).unref()
    })
    next()
  }

  function attach(server: http.Server, wss: WebSocketServer) {
    /* On shutdown: no new connection, and every open socket closed as a restart (1012), so its
       browser stops sending edits here and reconnects to the server taking over */
    stopIntake = () => {
      server.close()
      server.closeIdleConnections()
      wss.close()
      for (const ws of wss.clients) ws.close(1012, 'server restarting')
    }
  }

  return { trackRequests, attach }
}
