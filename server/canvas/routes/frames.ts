import { requestedStatus, isSignOff } from '../../../shared/frameStatuses.ts'
import { AGENT_WORK_FRESH_MS, deletedAgentWork, signalsEnabled, userReaction } from '../../agents/glassray.ts'
import { validated } from '../../http/validated.ts'
import { frameCreateSchema, framePatchSchema } from '../frames/frameSchemas.ts'
import { MAX_STACK_WRITES, type StackWrite } from '../../../shared/frameStack.ts'
import { normalizeRotation } from '../../../shared/frameRotation.ts'
import type express from 'express'
import { store } from '../store.ts'
import * as actions from '../actions.ts'
import { captureFeature } from '../../ops/featureEvents.ts'
import { canApproveCanvas } from '../../workspaces/access.ts'
import * as persist from '../../db/persist.ts'
import { ActorUnavailableError, RETRY_AFTER_S, recoverPropertyVersion } from '../actor/actorBrowserEdits.ts'
import { FRAME_CHANGED, retriedBrowserEdit, runCanvasWrite } from '../canvasWrites.ts'
import { carriesHtml, frameMeta, loadedHtmlLength } from '../frames/frameHtml.ts'
import { receivedDocument } from '../frames/framePatch.ts'
import { versionAsShown } from '../frames/frameRestore.ts'
import { SEND_WHOLE, htmlEdit } from '../../../shared/compactSave.ts'
import { userActor, requireCanvas, requireFrame, versionCheck } from '../../http/middleware/canvasAccess.ts'
import { loadNewFramePage, loadStackFrames } from '../../http/middleware/canvasLoading.ts'

export function mountFrameEditRoutes(app: express.Express): void {
  app.post('/api/canvases/:id/frames', loadNewFramePage, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    const body = validated(res, frameCreateSchema, req.body)
    if (!body) return
    const { name, pageId, x, y, width, height, html, hidden, locked, z, rotation } = body
    if (pageId !== undefined && !store.getCanvas(req.params.id)?.pages?.some((p) => p.id === pageId))
      return res.status(400).json({ error: 'page not found' })
    const actor = userActor(req)
    /* `hidden`, `locked` and `z` let undo bring a deleted frame back as it was */
    const frame = await runCanvasWrite(req.params.id, {
      type: 'create-frame',
      uploaderId: req.user!.id,
      browser: true,
      input: {
        name: String(name || 'Frame'),
        pageId,
        x,
        y,
        width,
        height,
        html,
        hidden: hidden === true,
        locked: locked === true,
        z,
        rotation: normalizeRotation(rotation),
      },
      actor,
    })
    if (!frame) return res.status(404).json({ error: 'canvas not found' })
    res.json(frame)
  })

  /* the Layers panel's stacking order for several frames at once: all of
     them or none */
  app.put('/api/canvases/:id/stack', loadStackFrames, async (req, res) => {
    if (!(await requireCanvas(req, res, req.params.id, 'edit'))) return
    const writes: unknown = req.body?.frames
    if (
      !Array.isArray(writes) ||
      writes.length === 0 ||
      writes.length > MAX_STACK_WRITES ||
      !writes.every((w) => typeof w?.id === 'string' && Number.isFinite(w?.z))
    )
      return res.status(400).json({ error: 'frames must be a list of { id, z }' })
    const frames = await runCanvasWrite(req.params.id, {
      type: 'restack-frames',
      frames: writes.map((w: StackWrite) => ({ id: w.id, z: w.z })),
      actor: userActor(req),
    })
    if (!frames) return res.status(404).json({ error: 'frame not found' })
    res.json(frames)
  })

  app.patch('/api/frames/:id', async (req, res) => {
    const requestId = typeof req.body?.requestId === 'string' ? req.body.requestId : undefined
    /* its version is the actor's to check, so not this route's (`retriedBrowserEdit`) */
    const retry = requestId ? retriedBrowserEdit(req.params.id, requestId) : undefined
    if (retry) {
      const target = await requireFrame(req, res, req.params.id, 'edit')
      if (!target) return
      const body = validated(res, framePatchSchema, req.body)
      if (!body) return
      let through: Awaited<ReturnType<typeof retry>>
      try {
        through = await retry(target, body, userActor(req))
      } catch (error) {
        if (!(error instanceof ActorUnavailableError)) throw error
        /* the browser tries again after `Retry-After` under the same id (src/lib/api.ts): a
           commit kept meanwhile is answered as committed */
        return res.status(503).set('Retry-After', String(RETRY_AFTER_S)).json({ error: 'canvas busy, try again' })
      }
      if (through && 'frame' in through) return res.json(through.frame)
      /* the frame as it stands, only whole (`editThroughActor` leaves out one without its HTML) */
      if (through)
        return res.status(409).json({ error: FRAME_CHANGED, ...(through.conflict ? { frame: through.conflict } : {}) })
    }
    const current = await requireFrame(req, res, req.params.id, 'edit', req.body?.expectedUpdatedAt)
    if (!current) return
    const body = validated(res, framePatchSchema, req.body)
    if (!body) return
    const { actor: _ignored, expectedUpdatedAt: _version, requestId: _request, compact, ...patch } = body
    const document = compact && receivedDocument(current, { html: patch.html ?? '', compact })
    if (document !== undefined) patch.html = document
    else if (compact) return res.status(422).json({ error: SEND_WHOLE })
    const actor = userActor(req)
    if (
      patch.pageId !== undefined &&
      !store.getCanvas(store.getFrame(req.params.id)!.canvasId)?.pages?.some((p) => p.id === patch.pageId)
    )
      return res.status(400).json({ error: 'page not found' })
    const allowed = ['name', 'pageId', 'x', 'y', 'width', 'height', 'html'] as const
    const clean: Record<string, unknown> = {}
    for (const k of allowed) if (patch[k] !== undefined) clean[k] = patch[k]
    /* the eye in the Layers panel: anything but a literal true shows the frame */
    if (patch.hidden !== undefined) clean.hidden = patch.hidden === true
    if (patch.locked !== undefined) clean.locked = !!patch.locked
    /* the stacking order the Layers panel sets */
    if (patch.z !== undefined) clean.z = patch.z
    /* a turn about the centre, stored in (-180, 180]; null or 0 straightens */
    if (patch.rotation !== undefined) clean.rotation = normalizeRotation(patch.rotation)
    const frame = await runCanvasWrite(current.canvasId, {
      type: 'write-frame',
      uploaderId: req.user!.id,
      browser: true,
      frameId: req.params.id,
      patch: clean,
      actor,
      /* checked above for a quick answer, and again by the host as it writes */
      ...versionCheck(body.expectedUpdatedAt),
    })
    if (!frame) return res.status(404).json({ error: 'frame not found' })
    if (document !== undefined && carriesHtml(frame))
      return res.json({ ...frameMeta(frame), htmlEdit: htmlEdit(document, frame.html) })
    res.json(frame)
  })
}

export function mountFrameHistoryRoutes(app: express.Express): void {
  app.put('/api/frames/:id/approval', async (req, res) => {
    const current = await requireFrame(req, res, req.params.id, 'edit', req.body?.expectedUpdatedAt)
    if (!current) return
    const canvas = store.getCanvas(current.canvasId)
    if (!canvas || !(await canApproveCanvas(req.user!.id, canvas)))
      return res.status(403).json({ error: 'not_approver', message: 'only approvers can approve frames here' })
    const { status, statusId, expectedUpdatedAt } = req.body ?? {}
    if (expectedUpdatedAt === undefined)
      return res.status(400).json({ error: 'expectedUpdatedAt is required to set the reviewed version’s status' })
    const target = requestedStatus(actions.frameStatusesFor(current.canvasId), { statusId, status })
    if (!target) return res.status(400).json({ error: 'statusId must be one of this canvas’s frame statuses' })
    if (isSignOff(target.category) && actions.isFrameStreaming(current.id))
      return res.status(409).json({ error: 'Wait for the design to finish before signing it off.' })
    res.json(
      await runCanvasWrite(current.canvasId, {
        type: 'set-approval',
        frameId: current.id,
        status: target,
        user: { id: req.user!.id, name: req.user!.name },
        ...versionCheck(expectedUpdatedAt),
      }),
    )
  })

  app.post('/api/frames/:id/append', async (req, res) => {
    const current = await requireFrame(req, res, req.params.id, 'edit')
    if (!current) return
    const { html_chunk, start, done } = req.body ?? {}
    const actor = userActor(req)
    const appended = await runCanvasWrite(current.canvasId, {
      type: 'append-frame-html',
      frameId: req.params.id,
      chunk: String(html_chunk ?? ''),
      actor,
      start: !!start,
      done: !!done,
    })
    if (!appended.ok) return res.status(404).json({ error: 'frame not found' })
    res.json({ ok: true, htmlBytes: loadedHtmlLength(appended.frame) })
  })

  app.delete('/api/frames/:id', async (req, res) => {
    const current = await requireFrame(req, res, req.params.id, 'edit', req.body?.expectedUpdatedAt)
    if (!current) return
    const actor = userActor(req)
    /* asked before the delete: it forgets who last wrote the frame */
    const agentMade = signalsEnabled() && actions.agentWroteFrame(req.params.id, AGENT_WORK_FRESH_MS)
    const frame = await runCanvasWrite(current.canvasId, {
      type: 'delete-frame',
      frameId: req.params.id,
      actor,
      ...versionCheck(req.body?.expectedUpdatedAt),
    })
    if (!frame) return res.status(404).json({ error: 'frame not found' })
    /* a demo frame is product content: clearing the welcome show away says
       nothing about an agent's work. A multi-select delete arrives as one
       request a frame, so the deletes are gathered into one signal */
    if (agentMade && !frame.demo)
      deletedAgentWork({ canvasId: frame.canvasId, userId: req.user!.id, frame: { id: frame.id, name: frame.name } })
    res.json({ ok: true })
  })

  /* design history: the states a frame had before later edits replaced them,
     newest first and without HTML; one version in full; restore (same
     permission model as editing — anyone with access to the canvas) */
  app.get('/api/frames/:id/versions', async (req, res) => {
    const frame = await requireFrame(req, res, req.params.id, 'view')
    if (!frame) return
    await recoverPropertyVersion(frame)
    res.json(await persist.listFrameVersions(req.params.id))
  })

  app.get('/api/frames/:id/versions/:versionId', async (req, res) => {
    const frame = await requireFrame(req, res, req.params.id, 'view')
    if (!frame) return
    const version = await persist.getFrameVersion(req.params.id, req.params.versionId)
    if (!version) return res.status(404).json({ error: 'version not found' })
    res.json({ ...version, html: await versionAsShown(frame, version.html) })
  })

  app.post('/api/frames/:id/versions/:versionId/restore', async (req, res) => {
    const current = await requireFrame(req, res, req.params.id, 'edit')
    if (!current) return
    const actor = userActor(req)
    const restored = await runCanvasWrite(current.canvasId, {
      type: 'restore-version',
      frameId: req.params.id,
      versionId: req.params.versionId,
      actor,
    })
    if (restored === null) return res.status(404).json({ error: 'version not found' })
    if (!restored) return res.status(404).json({ error: 'frame not found' })
    captureFeature(req.user!.id, 'frame_version_restored', 'ui', { canvas_id: restored.frame.canvasId })
    /* choosing to throw away exactly what the agent did is a reaction however
       long after, so this one has no freshness window; a restore onto the
       design already there replaced nothing and is not one. Who wrote the
       design it replaced is the restore's own answer, taken beside it */
    if (restored.replacedByAgent && restored.replaced.html !== restored.frame.html)
      userReaction('revert', {
        canvasId: restored.frame.canvasId,
        userId: req.user!.id,
        context: { frame: restored.frame.id, name: restored.frame.name, version: req.params.versionId },
      })
    res.json(restored)
  })
}
