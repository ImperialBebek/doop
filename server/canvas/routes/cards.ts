import type express from 'express'
import * as actions from '../actions.ts'
import * as persist from '../../db/persist.ts'
import * as allowance from '../../workspaces/allowance.ts'
import { Refusal, refuse, routesOn, type SessionUser } from '../../http/apiRoute.ts'
import { charged } from '../../workspaces/chargedWork.ts'
import { detached, restOn, stand, transaction } from '../../db/writes/journal.ts'
import { loadCanvas } from '../../http/middleware/canvasLoading.ts'
import { admitTo, canvas } from '../../http/middleware/gates.ts'

/** A new press gets a new id. Keep just the card ids for recent HTTP replays, including
 *  replays arriving after the work has already failed or finished. */
const recentSends = new Map<string, string>()
const MAX_RECENT_SENDS = 10_000
const pendingSends = new Map<string, ReturnType<typeof runSubmission>>()

async function submit(
  canvasId: string,
  user: SessionUser,
  requestId: string | undefined,
  input: actions.CardSubmission,
) {
  const key = requestId && JSON.stringify([canvasId, user.id, 'retry' in input ? input.retry : null, requestId])
  const replay = key && recentSends.get(key)
  if (replay) {
    const card = await actions.task(canvasId, replay)
    return card ? { ...card, submission: 'existing' as const } : refuse(409, 'This submission was already processed')
  }
  /* Join before either the task load or the allowance check can yield. A card
     can already be finished by the time a second allowance check returns. It is an operation of
     its own, so that whoever joins it or sends it again hears of a card that is stored. */
  stand()
  const pending = key ? pendingSends.get(key) : undefined
  const submission = pending ?? detached(() => transaction(() => runSubmission(canvasId, user, input)))
  if (key && !pending) pendingSends.set(key, submission)
  try {
    const result = await submission
    if (!result)
      return refuse(404, 'retry' in input ? 'card not found' : 'Canvas or selected targets no longer available')
    if (result instanceof Refusal) return result
    if (key && !pending) {
      recentSends.set(key, result.card.id)
      if (recentSends.size > MAX_RECENT_SENDS) recentSends.delete(recentSends.keys().next().value!)
    }
    return { ...result.card, submission: result.action }
  } finally {
    if (key && !pending) pendingSends.delete(key)
  }
}

async function runSubmission(canvasId: string, { id, name }: SessionUser, input: actions.CardSubmission) {
  restOn(canvasId)
  let plan = await actions.planSubmission(canvasId, name, input)
  if (!plan || plan.action === 'existing') return plan
  const gate = await allowance.consumeResidentTask(id)
  if (!gate.ok) {
    /* The other send may have spent the last task starting this very card. */
    plan = await actions.planSubmission(canvasId, name, input)
    return plan?.action === 'existing'
      ? plan
      : refuse(403, { error: 'resident_limit', used: gate.used, limit: gate.limit })
  }
  plan = await actions.startSubmission(canvasId, name, input, plan)
  if (!plan || plan.action === 'existing') await allowance.refundResidentTask(gate, id)
  return plan
}

/** The canvas of the task or reply in the path, while the canvas still shows it: checked before
 *  an answer to it is charged. */
const canvasOf = (
  what: 'task' | 'feedback',
  find: (id: string) => Promise<string | undefined>,
  shows: (canvasId: string, id: string) => Promise<boolean>,
) => ({
  admit: async (req: express.Request<{ id: string }>, res: express.Response) => {
    const { id } = req.params
    const canvasId = await find(id)
    if (!canvasId) return refuse(404, `${what} not found`)
    const found = await admitTo(req, res, canvasId, 'edit')
    return found && !(await shows(canvasId, id)) ? refuse(404, `${what} not found`) : found
  },
})

const taskCanvas = canvasOf(
  'task',
  (id) => persist.taskCanvasId(id),
  async (canvasId, id) => !!(await actions.task(canvasId, id)),
)
const feedbackCanvas = canvasOf(
  'feedback',
  (id) => persist.feedbackCanvasId(id),
  async (canvasId, id) => (await actions.feedback(canvasId)).some((feedback) => feedback.id === id),
)

export function mountCardRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('POST /api/canvases/:id/cards', canvas('edit', loadCanvas), ({ canvas, user, body: { requestId, ...card } }) =>
    submit(canvas.id, user, requestId, { ...card, userId: user.id }),
  )

  on('POST /api/canvases/:canvasId/cards/:id/retry', canvas('edit', loadCanvas), ({ canvas, user, params, body }) =>
    submit(canvas.id, user, body.requestId, { retry: params.id }),
  )

  on('POST /api/canvases/:canvasId/cards/:id/done', canvas('edit', loadCanvas), async ({ canvas, params }) => {
    return (await actions.completeCard(canvas.id, params.id)) ?? refuse(404, 'card not found')
  })

  on('POST /api/canvases/:canvasId/cards/:id/stop', canvas('edit', loadCanvas), async ({ canvas, params, user }) => {
    return (await actions.stopCard(canvas.id, params.id, user.name)) ?? refuse(404, 'card not found')
  })

  on('POST /api/tasks/:id/feedback', taskCanvas, async ({ canvas, params, user, body: { text } }) => {
    const reply = () => actions.addTaskFeedback(canvas.id, params.id, user.name, text, user.id)
    return (await charged(user.id, reply)) ?? refuse(404, 'task not found')
  })

  on('POST /api/feedback/:id/retry', feedbackCanvas, async ({ canvas, params, user }) => {
    const retry = () => actions.retryTaskFeedback(canvas.id, params.id, user.name)
    return (await charged(user.id, retry)) ?? refuse(404, 'feedback not found')
  })
}
