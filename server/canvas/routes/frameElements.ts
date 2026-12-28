import type express from 'express'
import { z } from 'zod'
import { isElementId } from '../../../shared/elementId.ts'
import { MAX_ELEMENT_SELECTOR_CHARS } from '../../../shared/elementIds.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { FRAME_CHANGED, FrameVersionConflict, runCanvasWrite } from '../canvasWrites.ts'
import { authorOf, hasSeen } from '../frames/contentVersion.ts'
import { frameMeta } from '../frames/frameHtml.ts'
import { writeAtVersion } from '../frames/frameRewrite.ts'
import { keep } from '../../db/writes/journal.ts'
import { requireFrame, userActor } from '../../http/middleware/canvasAccess.ts'
import { validated } from '../../http/validated.ts'

/* A text someone types in a frame is saved as that one element, by its id (shared/elementEdit.ts), so that it never
   writes over what others change around it meanwhile. */

/** Where a text without an id is in the frame's HTML, which this editor read at `version` and has only itself changed
 *  since. */
const openedTextSchema = z.object({
  selector: z.string().min(1).max(MAX_ELEMENT_SELECTOR_CHARS),
  version: z.number().int().nonnegative(),
})
type OpenedText = z.infer<typeof openedTextSchema>

const elementSchema = z
  .object({
    /** what the element says now, its own tag included */
    html: z.string().min(1).optional(),
    /** what it said before, as far as the editor knows; nothing is written over anything else */
    was: z.string().optional(),
    /** where to give the element its id, if nothing carries it yet */
    at: openedTextSchema.optional(),
  })
  .refine(({ html, at }) => html !== undefined || !!at, { path: ['html'], error: 'required' })

export function mountFrameElementRoutes(app: express.Express): void {
  app.patch('/api/frames/:id/elements/:elementId', async (req, res) => {
    const named = await requireElement(req, res)
    const body = named && validated(res, elementSchema, req.body)
    if (!body) return
    const { frame, elementId } = named
    const { html, was, at } = body
    const actor = userActor(req)
    const edit = () =>
      html === undefined
        ? undefined
        : runCanvasWrite(frame.canvasId, {
            type: 'edit-element',
            frameId: frame.id,
            element: elementId,
            html,
            was,
            actor,
          })

    /* by its id first: the request that gives it one may have been sent before this one, and answered since */
    let saved = await edit()
    if (at && (!saved || ('element' in saved && saved.element === 'gone'))) {
      const opened = await giveId(frame, elementId, at, actor)
      if (!opened) return res.status(409).json({ error: FRAME_CHANGED })
      /* the id is all that was asked for, and it is stored */
      if (html === undefined) keep()
      saved = (await edit()) ?? { ok: true, frame: opened }
    }
    if (!saved || 'missing' in saved) return res.status(404).json({ error: 'frame not found' })
    if (saved.ok) return res.json(frameMeta(saved.frame))
    if (saved.element === 'malformed') return res.status(400).json({ error: 'html: must be one whole element' })
    res.status(409).json({ error: FRAME_CHANGED })
  })
}

/** Give a text someone has opened the id their editor named it by. Undefined once the frame says something else than
 *  that editor shows, since nobody can then say which text it is, and when somebody else gave it another id first. */
async function giveId(frame: Frame, elementId: string, { selector, version }: OpenedText, typist: Actor) {
  /* what an editor has read from the canvas's actor can be newer than the frame here: the actor says then. So can what
     it read of a change that was then undone, and the frame is not at that any more */
  let ahead = version > frame.updatedAt ? version : undefined
  const refuse = (now: Frame) => {
    if (ahead === undefined && !hasSeen(now, version, authorOf(typist))) throw new FrameVersionConflict(now)
  }
  const stamped = await writeAtVersion(frame, refuse, (current) => {
    const ifUpdatedAt = ahead ?? current
    ahead = undefined
    return runCanvasWrite(frame.canvasId, {
      type: 'stamp-element-id',
      frameId: frame.id,
      selector,
      by: typist.name,
      typist,
      elementId,
      ifUpdatedAt,
    })
  }).catch((error: unknown) => {
    if (!(error instanceof FrameVersionConflict)) throw error
  })
  return stamped?.id === elementId ? stamped.frame : undefined
}

/** The frame and the id of an element in it, for someone who may edit the canvas; otherwise null, once answered. */
async function requireElement(req: express.Request<{ id: string; elementId: string }>, res: express.Response) {
  const { id, elementId } = req.params
  const frame = await requireFrame(req, res, id, 'edit')
  if (!frame) return null
  if (isElementId(elementId)) return { frame, elementId }
  res.status(400).json({ error: 'elementId: must be six lowercase letters and digits' })
  return null
}
