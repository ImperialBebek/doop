import type express from 'express'
import { requireCanvas, requireFrame, userActor } from './canvasAccess.ts'
import { loadCanvas, loadCanvasContent } from './canvasLoading.ts'
import { hasDurableCanvasAccess } from '../../workspaces/access.ts'
import { provided, refuse } from '../apiRoute.ts'
import { canUseScope } from '../../assets/fonts.ts'
import { store } from '../../canvas/store.ts'
import type { CanvasRole } from '../../../shared/canvasRole.ts'

/* Who may use a canvas route (server/http/apiRoute.ts): the canvas or frame it names in its path, for
   a caller whose role there allows `need`. Each also gives the handler the caller, as `user` and
   as the `actor` of a write. */

/** The canvas with this id, for a gate that finds it through something else the path names. */
export async function admitTo(req: express.Request, res: express.Response, canvasId: string, need: CanvasRole) {
  const canvas = await requireCanvas(req, res, canvasId, need)
  return canvas && { canvas, user: req.user!, actor: userActor(req) }
}

type CanvasParams = { id: string; canvasId?: string }

/** The canvas in the path, `:canvasId` where the route also names something else by `:id`.
 *  `load` says what the route reads of it (canvasLoading.ts). */
export const canvas = <Load extends express.RequestHandler<CanvasParams>>(need: CanvasRole, load?: Load) => ({
  load,
  admit: (req: express.Request<CanvasParams>, res: express.Response) =>
    admitTo(req, res, req.params.canvasId ?? req.params.id, need),
})

/** The canvas in the path, for its owner and invited members alone: what keeps working after the
 *  share link is off (a design sync key, a connected repository) is not for a visitor who came by
 *  that link, whatever it lets them do. */
const durable = (load: typeof loadCanvas) =>
  provided(
    canvas('view', load),
    async ({ canvas, user }) =>
      !(await hasDurableCanvasAccess(user.id, canvas)) &&
      refuse(403, 'sync keys are managed by the owner and invited members'),
  )
export const durableCanvas = durable(loadCanvas)

/** The same for a route that reads no frame's HTML, or loads what it reads itself. */
export const durableCanvasContent = durable(loadCanvasContent)

/** The frame in the path, and its canvas. `atVersion`: only while it is at the version the body
 *  says was edited (`expectedUpdatedAt`); once it has moved on the answer is a 409 with the frame
 *  as it stands. */
export const frame = (need: CanvasRole, { atVersion = false } = {}) => ({
  admit: async (req: express.Request<{ id: string }>, res: express.Response) => {
    const version: unknown = atVersion ? req.body?.expectedUpdatedAt : undefined
    const found = await requireFrame(req, res, req.params.id, need, version)
    return found && { frame: found, canvas: store.getCanvas(found.canvasId)!, user: req.user!, actor: userActor(req) }
  },
})

/** A library of fonts, agents or skills: the one of the workspace `?workspace=` names, for its
 *  members, or the caller's own without it. */
export const library = {
  admit: async ({ query, user }: express.Request) => {
    const { workspace } = query
    const scope = typeof workspace === 'string' && workspace ? { workspaceId: workspace } : { personal: true as const }
    return (await canUseScope(scope, user!.id))
      ? { scope, user: user! }
      : refuse(403, 'you are not a member of this workspace')
  },
}
