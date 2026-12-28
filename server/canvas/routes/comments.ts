import { newElementId } from '../../../shared/elementId.ts'
import { canvasPages } from '../../../shared/pages.ts'
import { canEditComment, type CommentAnchorInput } from '../../../shared/comments.ts'
import type express from 'express'
import { store } from '../store.ts'
import * as actions from '../actions.ts'
import { readCommentPeople, resolveCommentMentions, threadAuthorIds } from '../canvasPeople.ts'
import { refundUnlessDone } from '../../workspaces/chargedWork.ts'
import * as allowance from '../../workspaces/allowance.ts'
import { mentionedRole } from '../../../shared/agents.ts'
import { runCanvasWrite } from '../canvasWrites.ts'
import { keep } from '../../db/writes/journal.ts'
import { requireCanvas, refuseAgentMention, requireFrame } from '../../http/middleware/canvasAccess.ts'
import { loadCanvasContent } from '../../http/middleware/canvasLoading.ts'

export function mountCommentRoutes(app: express.Express): void {
  /* An element comment stamps the element’s id. If the stamp fails, the request rolls back. */
  app.post('/api/frames/:id/comments', async (req, res) => {
    const frame = await requireFrame(req, res, req.params.id, 'comment')
    if (!frame) return
    const { selector, elementId, snippet, x, y, elementOrigin } = req.body ?? {}
    const text = String(req.body?.text ?? '').trim()
    const canvas = store.getCanvas(frame.canvasId)
    const mentions = canvas
      ? await resolveCommentMentions(canvas, text, { picked: req.body?.mentions })
      : { ids: [], roleText: text }
    if (await refuseAgentMention(req, res, frame.canvasId, mentions.roleText)) return
    /* a comment that @mentions a resident agent is a new command to the team,
       so it's metered like a card; plain comments and replies stay free */
    let gate: Awaited<ReturnType<typeof allowance.consumeResidentTask>> | undefined
    if (mentionedRole(mentions.roleText, actions.canvasRoster(frame.canvasId))) {
      gate = await allowance.consumeResidentTask(req.user!.id)
      if (!gate.ok) {
        return res.status(403).json({ error: 'resident_limit', used: gate.used, limit: gate.limit })
      }
    }
    /* the element's stamp can be refused: a comment that is not posted gives the task back */
    const userId = req.user!.id
    const comment = await refundUnlessDone(
      gate,
      (charged) => allowance.refundResidentTask(charged, userId),
      () =>
        actions.addElementComment(
          req.params.id,
          { selector, elementId, snippet, text, x, y, elementOrigin, mentions },
          req.user!.name,
          userId,
        ),
      userId,
    )
    if (!comment) return res.status(404).json({ error: 'frame not found or empty text' })
    res.json(comment)
  })

  /* the stable id of an element inside a frame — stamped as data-doop-id into
     the frame HTML if it has none yet — for a link that outlives edits around
     it. Anyone who may comment may stamp: the write is an annotation, not a
     design change, so it leaves sign-off alone. */
  app.post('/api/frames/:id/element-id', async (req, res) => {
    const frame = await requireFrame(req, res, req.params.id, 'comment')
    if (!frame) return
    const selector = typeof req.body?.selector === 'string' ? req.body.selector.trim() : ''
    if (!selector || selector.length > actions.MAX_ELEMENT_SELECTOR_CHARS) {
      return res.status(400).json({ error: 'selector required' })
    }
    const snippet = typeof req.body?.snippet === 'string' ? req.body.snippet.slice(0, 400) : undefined
    const stamped = await runCanvasWrite(frame.canvasId, {
      type: 'stamp-element-id',
      frameId: frame.id,
      selector,
      by: req.user!.name,
      ...(snippet ? { like: snippet } : {}),
      elementId: newElementId(),
    })
    if (!stamped) return res.status(409).json({ error: 'the element could not be found in the frame right now' })
    /* the id is all that was asked for, and it is stored */
    keep()
    res.json({ elementId: stamped.id, frameUpdatedAt: stamped.frame.updatedAt })
  })

  /* a comment pinned to a point on the canvas (world coordinates on one of its
     pages) rather than to an element — metered exactly like an element comment */
  app.post('/api/canvases/:id/comments', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'comment')
    if (!canvas) return
    const { pageId, x, y, text } = req.body ?? {}
    if (typeof pageId !== 'string' || !canvasPages(canvas).some((page) => page.id === pageId)) {
      return res.status(400).json({ error: 'page not found' })
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) return res.status(400).json({ error: 'x and y must be numbers' })
    const body = String(text ?? '').trim()
    if (!body) return res.status(400).json({ error: 'empty text' })
    const mentions = await resolveCommentMentions(canvas, body, { picked: req.body?.mentions })
    if (await refuseAgentMention(req, res, canvas.id, mentions.roleText)) return
    let gate: Awaited<ReturnType<typeof allowance.consumeResidentTask>> | undefined
    if (mentionedRole(mentions.roleText, actions.canvasRoster(canvas.id))) {
      gate = await allowance.consumeResidentTask(req.user!.id)
      if (!gate.ok) {
        return res.status(403).json({ error: 'resident_limit', used: gate.used, limit: gate.limit })
      }
    }
    const comment = await actions.addCanvasComment(
      canvas.id,
      { pageId, x: Number(x), y: Number(y), text: body, mentions },
      req.user!.name,
      req.user!.id,
    )
    if (!comment) {
      /* the page went away while the meter was being written: give the task
         back — a failed refund is logged, never turned into a 500 */
      if (gate) {
        await allowance.refundResidentTask(gate, req.user!.id).catch((err) => {
          console.error(`[comments] could not refund a resident task for ${req.user!.id}:`, err)
        })
      }
      return res.status(409).json({ error: 'page removed meanwhile' })
    }
    res.json(comment)
  })

  app.post('/api/comments/:id/replies', async (req, res) => {
    const found = await actions.comment(req.params.id)
    if (!found) return res.status(404).json({ error: 'comment not found' })
    if (!(await requireCanvas(req, res, found.canvasId, 'comment'))) return
    const text = String(req.body?.text ?? '').trim()
    const canvas = store.getCanvas(found.canvasId)
    if (!text || !canvas || !(await actions.openThread(req.params.id))) {
      return res.status(404).json({ error: 'thread resolved or empty text' })
    }
    const mentions = await resolveCommentMentions(canvas, text, {
      authorIds: threadAuthorIds(found),
      picked: req.body?.mentions,
    })
    if (await refuseAgentMention(req, res, found.canvasId, mentions.roleText)) return
    /* same rule as a fresh comment: only an @mention costs a resident task */
    let gate: Awaited<ReturnType<typeof allowance.consumeResidentTask>> | undefined
    if (mentionedRole(mentions.roleText, actions.canvasRoster(found.canvasId))) {
      gate = await allowance.consumeResidentTask(req.user!.id)
      if (!gate.ok) {
        return res.status(403).json({ error: 'resident_limit', used: gate.used, limit: gate.limit })
      }
    }
    const reply = await actions.replyToComment(req.params.id, text, req.user!.name, req.user!.id, 'user', mentions)
    if (!reply) {
      /* the thread closed while the meter was being written: give the task
         back — a failed refund is logged, never turned into a 500 */
      if (gate) {
        await allowance.refundResidentTask(gate, req.user!.id).catch((err) => {
          console.error(`[comments] could not refund a resident task for ${req.user!.id}:`, err)
        })
      }
      return res.status(409).json({ error: 'thread resolved meanwhile' })
    }
    res.json(reply)
  })

  app.patch('/api/comments/:id', async (req, res) => {
    const found = await actions.comment(req.params.id)
    if (!found) return res.status(404).json({ error: 'comment not found' })
    const canvas = await requireCanvas(req, res, found.canvasId, 'comment')
    if (!canvas) return
    const userId = req.user!.id
    if (!canEditComment(found, userId)) return res.status(403).json({ error: 'cannot edit comment' })
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : ''
    if (!text) return res.status(400).json({ error: 'empty text' })
    const people =
      found.text.includes('@') || text.includes('@') ? await readCommentPeople(canvas, threadAuthorIds(found)) : []
    const result = actions.editComment(found, userId, text, req.body.editedAt, people)
    if (typeof result === 'string') return res.status(409).json({ error: result })
    res.json(result)
  })

  app.post('/api/comments/:id/resolve', async (req, res) => {
    const found = await actions.comment(req.params.id)
    if (!found) return res.status(404).json({ error: 'comment not found' })
    if (!(await requireCanvas(req, res, found.canvasId, 'comment'))) return
    res.json(await actions.resolveComment(req.params.id, req.user!.name))
  })

  /* drag a thread's pin somewhere else: onto an element, a frame as a whole
     or the canvas. The whole thread moves, and anyone who may comment may move it. */
  app.patch('/api/comments/:id/anchor', async (req, res) => {
    const found = await actions.comment(req.params.id)
    if (!found) return res.status(404).json({ error: 'comment not found' })
    if (!(await requireCanvas(req, res, found.canvasId, 'comment'))) return
    const { frameId, selector, elementId, snippet, pageId, x, y, elementOrigin } = req.body ?? {}
    let anchor: CommentAnchorInput
    if (typeof frameId === 'string') {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return res.status(400).json({ error: 'x and y must be numbers' })
      anchor = {
        frameId,
        ...(typeof selector === 'string' ? { selector } : {}),
        ...(typeof elementId === 'string' ? { elementId } : {}),
        elementOrigin,
        snippet: String(snippet ?? ''),
        x: Number(x),
        y: Number(y),
      }
    } else if (typeof pageId === 'string') {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return res.status(400).json({ error: 'x and y must be numbers' })
      anchor = { pageId, x: Number(x), y: Number(y) }
    } else return res.status(400).json({ error: 'frameId or pageId required' })
    const moved = await actions.moveComment(req.params.id, anchor, req.user!.name)
    if (!moved) return res.status(404).json({ error: 'frame or page not found' })
    res.json(moved)
  })

  app.post('/api/comments/:id/retry', async (req, res) => {
    const found = await actions.comment(req.params.id)
    if (!found) return res.status(404).json({ error: 'comment not found' })
    if (!(await requireCanvas(req, res, found.canvasId, 'edit'))) return
    const gate = await allowance.consumeResidentTask(req.user!.id)
    if (!gate.ok) {
      return res.status(403).json({ error: 'resident_limit', used: gate.used, limit: gate.limit })
    }
    res.json(await actions.retryComment(req.params.id, req.user!.name))
  })
}
