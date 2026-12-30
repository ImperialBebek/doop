import { recordOf } from '../../../shared/isRecord.ts'
import { requestedStatus, isSignOff } from '../../../shared/frameStatuses.ts'
import { AGENT_WORK_FRESH_MS, deletedAgentWork, signalsEnabled, userReaction } from '../../agents/glassray.ts'
import { normalizeRotation } from '../../../shared/frameRotation.ts'
import type { Canvas } from '../../../shared/types.ts'
import type express from 'express'
import * as actions from '../actions.ts'
import { SENT, provided, refuse, routesOn } from '../../http/apiRoute.ts'
import { captureFeature } from '../../ops/featureEvents.ts'
import { canApproveCanvas } from '../../workspaces/access.ts'
import * as persist from '../../db/persist.ts'
import { ActorUnavailableError, RETRY_AFTER_S, recoverPropertyVersion } from '../actor/actorBrowserEdits.ts'
import { FRAME_CHANGED, retriedBrowserEdit, runCanvasWrite } from '../canvasWrites.ts'
import { carriesHtml, frameMeta, loadedHtmlLength } from '../frames/frameHtml.ts'
import { receivedDocument } from '../frames/framePatch.ts'
import { versionAsShown } from '../frames/frameRestore.ts'
import { SEND_WHOLE, htmlEdit } from '../../../shared/compactSave.ts'
import { requireFrame, versionCheck } from '../../http/middleware/canvasAccess.ts'
import { loadNewFramePage, loadStackFrames } from '../../http/middleware/canvasLoading.ts'
import { canvas, frame } from '../../http/middleware/gates.ts'

const hasPage = (canvas: Canvas, pageId: string) => !!canvas.pages?.some((page) => page.id === pageId)

/** The frame an edit changes, at the version it was made against. One its canvas's actor is to be
 *  handed again comes with how (`retry`): its version is the actor's to check, so not the gate's
 *  (`retriedBrowserEdit`). */
const editedFrame = {
  admit: async (req: express.Request<{ id: string }>, res: express.Response) => {
    const requestId: unknown = recordOf(req.body).requestId
    const retry = requestId && typeof requestId === 'string' ? retriedBrowserEdit(req.params.id, requestId) : undefined
    const found = await frame('edit', { atVersion: !retry }).admit(req, res)
    return found && { ...found, retry }
  },
}

/** The frame at the version that was reviewed, for someone who may sign it off. */
const reviewedFrame = provided(
  frame('edit', { atVersion: true }),
  async ({ canvas, user }) =>
    !(await canApproveCanvas(user.id, canvas)) &&
    refuse(403, { error: 'not_approver', message: 'only approvers can approve frames here' }),
)

export function mountFrameEditRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('POST /api/canvases/:id/frames', canvas('edit', loadNewFramePage), async ({ canvas, body, actor, user }) => {
    const { actor: _tab, ...input } = body
    if (input.pageId !== undefined && !hasPage(canvas, input.pageId)) return refuse(400, 'page not found')
    const created = await runCanvasWrite(canvas.id, {
      type: 'create-frame',
      uploaderId: user.id,
      browser: true,
      input: { ...input, name: input.name || 'Frame', rotation: normalizeRotation(input.rotation) },
      actor,
    })
    return created ?? refuse(404, 'canvas not found')
  })

  on('PUT /api/canvases/:id/stack', canvas('edit', loadStackFrames), async ({ canvas, body, actor }) => {
    const frames = await runCanvasWrite(canvas.id, { type: 'restack-frames', frames: body.frames, actor })
    return frames ?? refuse(404, 'frame not found')
  })

  on('PATCH /api/frames/:id', editedFrame, async ({ frame, canvas, body, actor, user, params, req, res, retry }) => {
    if (retry) {
      let through: Awaited<ReturnType<typeof retry>>
      try {
        through = await retry(frame, body, actor)
      } catch (error) {
        if (!(error instanceof ActorUnavailableError)) throw error
        /* the browser tries again after `Retry-After` under the same id (src/lib/api.ts): a
           commit kept meanwhile is answered as committed */
        return refuse(503, 'canvas busy, try again', { 'Retry-After': String(RETRY_AFTER_S) })
      }
      if (through && 'frame' in through) return through.frame
      /* the frame as it stands, only whole (`editThroughActor` leaves out one without its HTML) */
      if (through)
        return refuse(409, { error: FRAME_CHANGED, ...(through.conflict ? { frame: through.conflict } : {}) })
    }
    const { actor: _tab, requestId: _id, expectedUpdatedAt, compact, rotation, ...patch } = body
    /* not the actor's to take after all: saved as any other edit, its version checked first */
    const current = retry ? await requireFrame(req, res, params.id, 'edit', expectedUpdatedAt) : frame
    if (!current) return SENT
    const document = compact && receivedDocument(current, { html: patch.html ?? '', compact })
    if (document !== undefined) patch.html = document
    else if (compact) return refuse(422, SEND_WHOLE)
    if (patch.pageId !== undefined && !hasPage(canvas, patch.pageId)) return refuse(400, 'page not found')
    const saved = await runCanvasWrite(current.canvasId, {
      type: 'write-frame',
      uploaderId: user.id,
      browser: true,
      frameId: params.id,
      /* a turn about the centre, stored in (-180, 180]; null or 0 straightens */
      patch: rotation === undefined ? patch : { ...patch, rotation: normalizeRotation(rotation) },
      actor,
      /* checked by the gate for a quick answer, and again by the host as it writes */
      ...versionCheck(expectedUpdatedAt),
    })
    if (!saved) return refuse(404, 'frame not found')
    if (document !== undefined && carriesHtml(saved))
      return { ...frameMeta(saved), htmlEdit: htmlEdit(document, saved.html) }
    return saved
  })
}

export function mountFrameHistoryRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('PUT /api/frames/:id/approval', reviewedFrame, async ({ frame, body, user }) => {
    const target = requestedStatus(actions.frameStatusesFor(frame.canvasId), body)
    if (!target) return refuse(400, 'statusId must be one of this canvas’s frame statuses')
    if (isSignOff(target.category) && actions.isFrameStreaming(frame.id))
      return refuse(409, 'Wait for the design to finish before signing it off.')
    const approved = await runCanvasWrite(frame.canvasId, {
      type: 'set-approval',
      frameId: frame.id,
      status: target,
      user: { id: user.id, name: user.name },
      ...versionCheck(body.expectedUpdatedAt),
    })
    return approved ?? refuse(404, 'frame not found')
  })

  on('POST /api/frames/:id/append', frame('edit'), async ({ frame, body, actor }) => {
    const { html_chunk: chunk, start, done } = body
    const appended = await runCanvasWrite(frame.canvasId, {
      type: 'append-frame-html',
      ...{ frameId: frame.id, chunk, actor, start, done },
    })
    if (!appended.ok) return refuse(404, 'frame not found')
    return { ok: true, htmlBytes: loadedHtmlLength(appended.frame) }
  })

  on('DELETE /api/frames/:id', frame('edit', { atVersion: true }), async ({ frame, body, actor, user }) => {
    /* asked before the delete: it forgets who last wrote the frame */
    const agentMade = signalsEnabled() && actions.agentWroteFrame(frame.id, AGENT_WORK_FRESH_MS)
    const deleted = await runCanvasWrite(frame.canvasId, {
      type: 'delete-frame',
      frameId: frame.id,
      actor,
      ...versionCheck(body.expectedUpdatedAt),
    })
    if (!deleted) return refuse(404, 'frame not found')
    /* a demo frame is product content: clearing the welcome show away says
       nothing about an agent's work. A multi-select delete arrives as one
       request a frame, so the deletes are gathered into one signal */
    if (agentMade && !deleted.demo)
      deletedAgentWork({
        canvasId: deleted.canvasId,
        userId: user.id,
        frame: { id: deleted.id, name: deleted.name },
      })
    return { ok: true }
  })

  /* design history: restoring takes the same permission as editing */
  on('GET /api/frames/:id/versions', frame('view'), async ({ frame }) => {
    await recoverPropertyVersion(frame)
    return persist.listFrameVersions(frame.id)
  })

  on('GET /api/frames/:id/versions/:versionId', frame('view'), async ({ frame, params }) => {
    const version = await persist.getFrameVersion(frame.id, params.versionId)
    if (!version) return refuse(404, 'version not found')
    return { ...version, html: await versionAsShown(frame, version.html) }
  })

  on('POST /api/frames/:id/versions/:versionId/restore', frame('edit'), async ({ frame, params, actor, user }) => {
    const restored = await runCanvasWrite(frame.canvasId, {
      type: 'restore-version',
      frameId: frame.id,
      versionId: params.versionId,
      actor,
    })
    if (restored === null) return refuse(404, 'version not found')
    if (!restored) return refuse(404, 'frame not found')
    captureFeature(user.id, 'frame_version_restored', 'ui', { canvas_id: restored.frame.canvasId })
    /* choosing to throw away exactly what the agent did is a reaction however
       long after, so this one has no freshness window; a restore onto the
       design already there replaced nothing and is not one. Who wrote the
       design it replaced is the restore's own answer, taken beside it */
    if (restored.replacedByAgent && restored.replaced.html !== restored.frame.html)
      userReaction('revert', {
        canvasId: restored.frame.canvasId,
        userId: user.id,
        context: { frame: restored.frame.id, name: restored.frame.name, version: params.versionId },
      })
    return restored
  })
}
