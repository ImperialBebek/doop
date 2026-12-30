import type express from 'express'
import { storable } from '../../shared/storableText.ts'
import { reportError } from '../ops/errorReports.ts'

/* What every route shares at the HTTP edge. Express 5 passes a rejected promise from any handler
   or middleware on to the error handlers (a handler that catches its own errors answers as it
   always did), and `routeErrorAnswer`, mounted after every route, answers whatever is left. */

/** Express 4's body parsers left `{}` on a request they did not parse (no body, or another
 *  content type); Express 5's leave `undefined`. Mounted right after the app-wide JSON parser,
 *  this keeps `{}`, so a route that reads or validates the body sees what it always saw. A
 *  parser that runs later (a route's own `express.raw`) still reads the body: body-parser 2
 *  skips only a request whose body was already read. */
export const emptyBodyByDefault: express.RequestHandler = (req, _res, next) => {
  req.body ??= {}
  next()
}

/** Text of a JSON body as Postgres can hold it, before a route changes anything: what memory gets is
 *  then what is stored. Rows are cleaned once more as they are stored, whatever they come from. */
export const storableBody: express.RequestHandler = (req, _res, next) => {
  req.body = storable<unknown>(req.body)
  next()
}

export const INTERNAL_ERROR = 'Something went wrong on the server. Please try again.'

/** What a failure says of itself, or `fallback` for one that says nothing. */
export const messageOf = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback)

/** The 4xx the HTTP layer itself refuses a request with. Only its own errors choose one: those made
 *  by http-errors (a body that cannot be read, a file that is not there), which say whether their
 *  message may be shown (`expose`), and the router's for a malformed `%` in a path. A `status` on
 *  any other error is what someone else's server answered ours (Stripe, a model provider): nothing
 *  the caller asked for wrongly. */
function httpRefusal(error: unknown): { status: number; error: string } | undefined {
  if (!(error instanceof Error)) return undefined
  const { status, expose } = error as { status?: unknown; expose?: unknown }
  if (typeof expose !== 'boolean' && !(error instanceof URIError)) return undefined
  if (typeof status !== 'number' || status < 400 || status >= 500) return undefined
  return { status, error: expose ? error.message : 'Bad request' }
}

/** The last error handler, after every route, answers in JSON what nothing else did. A refusal of
 *  the HTTP layer keeps its 4xx; anything else is a failure of ours: logged, reported and answered
 *  500, with the text its route is defined to fail with (`failure`, shared/api/route.ts) or a
 *  general one, never the error's own (it can carry SQL, paths or tokens). A response already sent
 *  is left alone; one cut off midway is left to Express, which closes the connection. */
export const routeErrorAnswer: express.ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent && !res.writableEnded) return next(error)
  const refusal = httpRefusal(error)
  /* logged and reported with the route's pattern only: a query can carry secrets (an OAuth
     callback's code and state) */
  if (!refusal) {
    const report = res.locals.reportRouteError as ((cause: unknown) => void) | undefined
    if (report) report(error)
    else reportError(error, { where: 'route.unhandled', req })
  }
  if (res.writableEnded) return
  if (refusal) return res.status(refusal.status).json({ error: refusal.error })
  res.status(500).json({ error: (res.locals.failure as string | undefined) ?? INTERNAL_ERROR })
}
