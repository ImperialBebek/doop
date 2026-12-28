import type express from 'express'
import { store } from '../../canvas/store.ts'
import { beginOperation, endOperation, withinOperation } from '../../canvas/workBudget.ts'
import { openTransaction } from '../../db/writes/journal.ts'

function canvasOfPath(path: string): string | undefined {
  const [, kind, id] = /^\/api\/(canvases|frames)\/([^/]+)/.exec(path) ?? []
  if (!id) return undefined
  return kind === 'canvases' ? id : store.getFrame(id)?.canvasId
}

/* every request is one operation: the component engine's work budget is counted against
   it, and the stall watchdog can name it while it runs (server/canvas/workBudget.ts). It is one
   write boundary too (server/db/writes/journal.ts): what its handler changed is committed as the
   response starts, which waits for the rows to be stored (so the room hears of a write just
   before its author is answered), and undone when the handler threw instead (`undoRequest`).
   One that is not stored is undone too, and answered like a refusal the handler threw. A
   handler still at work when its client goes away commits what it has done by then, and
   whatever it does afterwards commits as it goes. */
export const requestOperation: express.RequestHandler = (req, res, next) => {
  const operation = beginOperation(`${req.method} ${req.path}`, canvasOfPath(req.path))
  const writes = openTransaction()
  res.locals.writes = writes
  startWhenStored(res, () => writes.commit(), next)
  res.once('close', () => {
    writes.commit()?.catch(() => {})
    /* an event stream is open for as long as its reader is there: not a slow operation */
    operation.quiet = String(res.getHeader('content-type') ?? '').includes('text/event-stream')
    endOperation(operation)
  })
  withinOperation(operation, () => writes.run(next))
}

/** headers of the answer a handler gave that another answer must not carry */
const ANSWER_HEADERS = [
  'Content-Type',
  'Content-Length',
  'Content-Disposition',
  'Content-Encoding',
  'ETag',
  'Location',
  'Cache-Control',
]

/** Hold a response back while `store`, asked as it starts, is storing. What the handler sends
 *  meanwhile goes out after that, in order, and it sees a response that has started. When it was
 *  not stored none of it does, and `refuse` answers instead. */
function startWhenStored(
  res: express.Response,
  store: () => Promise<void> | undefined,
  refuse: (error: unknown) => void,
) {
  let held: { name: string; send: () => unknown }[] | undefined
  const release = () => {
    const calls = held ?? []
    held = undefined
    for (const { send } of calls) send()
  }
  const drop = (error: unknown) => {
    held = undefined
    for (const name of ANSWER_HEADERS) res.removeHeader(name)
    refuse(error)
  }
  for (const name of ['writeHead', 'flushHeaders', 'write', 'end'] as const) {
    const send = (res[name] as (...args: unknown[]) => unknown).bind(res)
    const answer = (...args: unknown[]) => {
      if (!held) {
        const storing = store()
        if (!storing) return send(...args)
        held = []
        storing.then(release, drop)
      }
      held.push({ name, send: () => send(...args) })
      return name === 'write' ? true : res
    }
    Object.assign(res, { [name]: answer })
  }
  /* read by whoever would answer a second time: an error thrown after the answer, above all */
  const real = (property: 'headersSent' | 'writableEnded') =>
    Reflect.get(Object.getPrototypeOf(res) as object, property, res) as boolean
  Object.defineProperty(res, 'headersSent', { get: () => held !== undefined || real('headersSent') })
  Object.defineProperty(res, 'writableEnded', {
    get: () => !!held?.some(({ name }) => name === 'end') || real('writableEnded'),
  })
}
