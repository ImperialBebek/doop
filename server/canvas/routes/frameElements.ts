import type express from 'express'
import { isElementId } from '../../../shared/elementId.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { refuse, routesOn } from '../../http/apiRoute.ts'
import { FRAME_CHANGED, FrameVersionConflict, runCanvasWrite } from '../canvasWrites.ts'
import { authorOf, hasSeen } from '../frames/contentVersion.ts'
import { frameMeta } from '../frames/frameHtml.ts'
import { writeAtVersion } from '../frames/frameRewrite.ts'
import { keep } from '../../db/writes/journal.ts'
import { frame } from '../../http/middleware/gates.ts'

/* A text someone types in a frame is saved as that one element, by its id (shared/elementEdit.ts), so that it never
   writes over what others change around it meanwhile. */

/** The frame in the path, for someone who may edit the canvas and names an element by an id. */
const namedElement = {
  admit: async (req: express.Request<{ id: string; elementId: string }>, res: express.Response) => {
    const found = await frame('edit').admit(req, res)
    if (!found || isElementId(req.params.elementId)) return found
    return refuse(400, 'elementId: must be six lowercase letters and digits')
  },
}

const changed = refuse(409, FRAME_CHANGED)

export function mountFrameElementRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('PATCH /api/frames/:id/elements/:elementId', namedElement, async ({ frame, params, body, actor }) => {
    const { elementId } = params
    const { html, was, at } = body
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
      if (!opened) return changed
      /* the id is all that was asked for, and it is stored */
      if (html === undefined) keep()
      saved = (await edit()) ?? { ok: true, frame: opened }
    }
    if (!saved || 'missing' in saved) return refuse(404, 'frame not found')
    if (saved.ok) return frameMeta(saved.frame)
    return saved.element === 'malformed' ? refuse(400, 'html: must be one whole element') : changed
  })
}

/** Give a text someone has opened the id their editor named it by. Undefined once the frame says something else than
 *  that editor shows, since nobody can then say which text it is, and when somebody else gave it another id first. */
async function giveId(
  frame: Frame,
  elementId: string,
  { selector, version }: { selector: string; version: number },
  typist: Actor,
) {
  /* what an editor has read from the canvas's actor can be newer than the frame here: the actor says then. So can what
     it read of a change that was then undone, and the frame is not at that any more */
  let ahead = version > frame.updatedAt ? version : undefined
  const mustHaveSeen = (now: Frame) => {
    if (ahead === undefined && !hasSeen(now, version, authorOf(typist))) throw new FrameVersionConflict(now)
  }
  const stamped = await writeAtVersion(frame, mustHaveSeen, (current) => {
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
