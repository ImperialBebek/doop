import type express from 'express'
import { AccessNotSaved } from '../../workspaces/accessReads.ts'
import { PropertyCommitPending } from '../../canvas/frames/propertyCommit.ts'
import { NotSaved } from '../../db/writes/notSaved.ts'
import { WorkBudgetError } from '../../canvas/workBudget.ts'
import type { OpenTransaction } from '../../db/writes/journal.ts'
import { refuse } from '../apiRoute.ts'
import { messageOf } from '../http.ts'
import { RendererBusyError } from '../../render/renderBrowser.ts'
import { reportError } from '../../ops/errorReports.ts'
import { CanvasMismatchError, FRAME_CHANGED, FrameVersionConflict } from '../../canvas/canvasWrites.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'

/** A load or a save that could not catch up with edits, or a refused canvas write. */
export const canvasRefusal: express.ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  if (error instanceof RetryLaterError) return res.set('Retry-After', '1').status(503).json({ error: error.message })
  if (error instanceof WriteRefusedError) return res.status(422).json({ error: error.message })
  if (error instanceof FrameVersionConflict) return res.status(409).json({ error: FRAME_CHANGED, frame: error.frame })
  if (error instanceof PropertyCommitPending) return res.status(409).json({ error: error.message })
  if (error instanceof CanvasMismatchError) return res.status(409).json({ error: error.message })
  next(error)
}

const writesOf = (res: express.Response) => res.locals.writes as OpenTransaction | undefined

/** Undo what the request has changed so far (nothing once its response has started). */
export function undoRequestWrites(res: express.Response) {
  writesOf(res)?.rollback()
}

/** A handler threw: what the request had changed is undone before anything answers it. What it threw
 *  may be about a change that was not stored either, and that is the answer then. */
export const undoRequest: express.ErrorRequestHandler = async (error, _req, res, next) => {
  undoRequestWrites(res)
  const notStored = await writesOf(res)
    ?.commit()
    ?.catch((failure: unknown) => failure)
  next(notStored ?? error)
}

/** Undo a failed import before answering 400. Budget, load and storage errors go
 *  on to the shared rollback and refusal handlers. */
export function refuseImport(res: express.Response, error: unknown, fallback: string) {
  if (error instanceof WorkBudgetError || error instanceof RetryLaterError) throw error
  undoRequestWrites(res)
  return refuse(400, messageOf(error, fallback))
}

/** `refuseImport` as the error handler of a route registered by hand.
 *  @public for the add-ons' import routes */
export const importRefusal =
  (fallback: string): express.ErrorRequestHandler =>
  (error, _req, res, next) => {
    if (res.headersSent) return next(error)
    const { status, body } = refuseImport(res, error, fallback)
    res.status(status).json(body)
  }

/** A change Postgres did not store (server/db/writes/notSaved.ts): nothing changed, and the person is told
 *  to try again. With a `Retry-After` the editor first sends a design write again by itself, so only
 *  a change that may be (`resend`) has one. That a change to who may do what was not stored, a route
 *  says in its own words where it has some (its definition's `failure`). */
export const notSaved: express.ErrorRequestHandler = (error, _req, res, next) => {
  if (!(error instanceof NotSaved) || res.headersSent) return next(error)
  if (error instanceof AccessNotSaved && res.locals.failure)
    return res.status(500).json({ error: res.locals.failure as string })
  if (error.resend) res.set('Retry-After', '1')
  res.status(503).json({ error: error.message, code: error.code })
}

/** A request the component engine refused for costing too much: nothing was written. */
export const workBudgetRefusal: express.ErrorRequestHandler = (error, _req, res, next) => {
  if (!(error instanceof WorkBudgetError) || res.headersSent) return next(error)
  res.status(422).json({ error: error.message, code: 'work_budget_exceeded' })
}

/** A full render queue is a 503 with Retry-After, not a 500: the renderer is
 *  healthy, only busy, and the client should come back in a few seconds. */
export function sendRenderFailure(res: express.Response, error: unknown, fallback = 'render failed') {
  if (error instanceof RendererBusyError) {
    res.set('Retry-After', '10')
    return res.status(503).json({ error: error.message })
  }
  reportError(error, { where: 'render', req: res.req })
  return res.status(500).json({ error: messageOf(error, fallback) })
}
