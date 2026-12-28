import type express from 'express'
import * as actions from '../actions.ts'
import * as persist from '../../db/persist.ts'
import * as allowance from '../../workspaces/allowance.ts'
import { exceedsCardTargetLimit, MAX_CARD_TARGETS } from '../../../shared/cardScope.ts'
import { detached, restOn, stand, transaction } from '../../db/writes/journal.ts'
import { requireCanvas } from '../../http/middleware/canvasAccess.ts'
import { loadCanvas } from '../../http/middleware/canvasLoading.ts'

/** A new press gets a new id. Keep just the card ids for recent HTTP replays, including
 *  replays arriving after the work has already failed or finished. */
const recentSends = new Map<string, string>()
const MAX_RECENT_SENDS = 10_000
const pendingSends = new Map<string, ReturnType<typeof runSubmission>>()

async function submit(req: express.Request, res: express.Response, canvasId: string, input: actions.CardSubmission) {
  const { id, name } = req.user!
  const requestId = req.body?.requestId
  const key =
    typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 100
      ? JSON.stringify([canvasId, id, 'retry' in input ? input.retry : null, requestId])
      : undefined
  const replay = key && recentSends.get(key)
  if (replay) {
    const card = await actions.task(canvasId, replay)
    if (!card) return res.status(409).json({ error: 'This submission was already processed' })
    return res.json({ ...card, submission: 'existing' })
  }
  /* Join before either the task load or the allowance check can yield. A card
     can already be finished by the time a second allowance check returns. It is an operation of
     its own, so that whoever joins it or sends it again hears of a card that is stored. */
  stand()
  const pending = key ? pendingSends.get(key) : undefined
  const submission = pending ?? detached(() => transaction(() => runSubmission(canvasId, name, id, input)))
  if (key && !pending) pendingSends.set(key, submission)
  try {
    const result = await submission
    if (!result)
      return res
        .status(404)
        .json({ error: 'retry' in input ? 'card not found' : 'Canvas or selected targets no longer available' })
    if ('error' in result) return res.status(403).json(result)
    if (key && !pending) {
      recentSends.set(key, result.card.id)
      if (recentSends.size > MAX_RECENT_SENDS) recentSends.delete(recentSends.keys().next().value!)
    }
    return res.json({ ...result.card, submission: result.action })
  } finally {
    if (key && !pending) pendingSends.delete(key)
  }
}

async function runSubmission(canvasId: string, name: string, id: string, input: actions.CardSubmission) {
  restOn(canvasId)
  let plan = await actions.planSubmission(canvasId, name, input)
  if (!plan || plan.action === 'existing') return plan
  const gate = await allowance.consumeResidentTask(id)
  if (!gate.ok) {
    /* The other send may have spent the last task starting this very card. */
    plan = await actions.planSubmission(canvasId, name, input)
    return plan?.action === 'existing' ? plan : { error: 'resident_limit', used: gate.used, limit: gate.limit }
  }
  plan = await actions.startSubmission(canvasId, name, input, plan)
  if (!plan || plan.action === 'existing') await allowance.refundResidentTask(gate, id)
  return plan
}

export function mountCardRoutes(app: express.Express): void {
  app.post('/api/canvases/:id/cards', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    const title = String(req.body?.title ?? '').trim()
    if (!title) return res.status(400).json({ error: 'empty title' })
    if (exceedsCardTargetLimit(req.body?.scope)) {
      return res.status(400).json({ error: `Select up to ${MAX_CARD_TARGETS} targets per prompt` })
    }
    return submit(req, res, req.params.id, {
      title,
      agents: req.body?.agents,
      attachments: req.body?.attachments,
      userId: req.user!.id,
      scope: req.body?.scope,
      runner: req.body?.runner,
    })
  })

  app.post('/api/canvases/:canvasId/cards/:id/done', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.canvasId, 'edit'))) return
    const card = await actions.completeCard(req.params.canvasId, req.params.id)
    if (!card) return res.status(404).json({ error: 'card not found' })
    res.json(card)
  })

  app.post('/api/canvases/:canvasId/cards/:id/retry', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.canvasId, 'edit'))) return
    return submit(req, res, req.params.canvasId, { retry: req.params.id })
  })

  app.post('/api/canvases/:canvasId/cards/:id/stop', loadCanvas, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.canvasId, 'edit'))) return
    const card = await actions.stopCard(req.params.canvasId, req.params.id, req.user!.name)
    if (!card) return res.status(404).json({ error: 'card not found' })
    res.json(card)
  })

  app.post('/api/tasks/:id/feedback', async (req, res) => {
    const canvasId = await persist.taskCanvasId(req.params.id)
    if (!canvasId) return res.status(404).json({ error: 'task not found' })
    if (!(await requireCanvas(req, res, canvasId, 'edit'))) return
    /* only a task the canvas still shows takes a reply: checked before the reply is charged */
    if (!(await actions.task(canvasId, req.params.id))) return res.status(404).json({ error: 'task not found' })
    const text = String(req.body?.text ?? '').trim()
    if (!text) return res.status(400).json({ error: 'empty text' })
    const gate = await allowance.consumeResidentTask(req.user!.id)
    if (!gate.ok) {
      return res.status(403).json({ error: 'resident_limit', used: gate.used, limit: gate.limit })
    }
    const fb = await actions.addTaskFeedback(canvasId, req.params.id, req.user!.name, text, req.user!.id)
    if (!fb) return res.status(404).json({ error: 'task not found or empty text' })
    res.json(fb)
  })

  app.post('/api/feedback/:id/retry', async (req, res) => {
    const canvasId = await persist.feedbackCanvasId(req.params.id)
    if (!canvasId) return res.status(404).json({ error: 'feedback not found' })
    if (!(await requireCanvas(req, res, canvasId, 'edit'))) return
    if (!(await actions.feedback(canvasId)).some((feedback) => feedback.id === req.params.id))
      return res.status(404).json({ error: 'feedback not found' })
    const gate = await allowance.consumeResidentTask(req.user!.id)
    if (!gate.ok) {
      return res.status(403).json({ error: 'resident_limit', used: gate.used, limit: gate.limit })
    }
    res.json(await actions.retryTaskFeedback(canvasId, req.params.id, req.user!.name))
  })
}
