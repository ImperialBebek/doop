import type express from 'express'
import { NO_PAGES, store } from '../../canvas/store.ts'
import * as actions from '../../canvas/actions.ts'
import { canEditCanvas, canvasRole, guestCanvasRole, hasDurableCanvasAccess } from '../../workspaces/access.ts'
import { roleAllows, type CanvasRole } from '../../../shared/canvasRole.ts'
import { mentionedRole } from '../../../shared/agents.ts'
import { rosterFor } from '../../workspaces/customAgents.ts'
import { FRAME_CHANGED } from '../../canvas/canvasWrites.ts'
import { restOn } from '../../db/writes/journal.ts'
import type { Canvas } from '../../../shared/types.ts'
import { holdForResponse } from './canvasLoading.ts'

/* Canvas access on the REST surface: resolve the canvas (or the frame's
   canvas) and check the caller's role against what the route needs before
   touching anything — 'view' for reads, 'comment' for comment threads,
   'edit' for every other write. `need` is required on purpose: a route
   that forgets it does not compile, rather than defaulting open.
   Both helpers write the error response themselves and return null. */
/** The signed-in person as the actor of a REST write. The name is the
 *  account's, never the body's; the body's `actor.clientId` is kept, since it
 *  is only the browser's presence token, which lets the room tell that
 *  browser's own writes from everyone else's (the remote-edit flash), and so is
 *  `actor.tab`, which tells the pages open in it apart (server/canvas/frames/contentVersion.ts). */
export function userActor(req: express.Request) {
  const { clientId, tab } = req.body?.actor ?? {}
  return actions.resolveActor({
    name: req.user!.name,
    kind: 'user',
    clientId: clientToken(clientId),
    tab: clientToken(tab),
  })
}

/** A random token a browser names itself by. */
export const clientToken = (value: unknown) => (typeof value === 'string' ? value.slice(0, 64) : undefined)

/** The canvas, once the caller's role on it (read from the database) allows `need`; otherwise
 *  null, with the refusal answered. Opened, and held until the response is done (a route outside
 *  the load middleware's paths may await something slow after it). */
export async function requireCanvas(req: express.Request, res: express.Response, canvasId: string, need: CanvasRole) {
  const c = await openForResponse(res, canvasId)
  if (!c) {
    res.status(404).json({ error: 'not found' })
    return null
  }
  if (!(await checkRole(req, res, c, need))) return null
  /* the canvas as it is now: one deleted while its access was read is gone */
  const current = store.getCanvas(canvasId)
  if (!current) res.status(404).json({ error: 'not found' })
  return current ?? null
}

/** `requireCanvas` for a read that a signed-out visitor may make too (`optionalSession`): they see what a share
 *  link shows them, decided before the canvas is opened. A private canvas and a missing one are the same 401. */
export async function requireReader(req: express.Request, res: express.Response, canvasId: string) {
  if (req.user) return requireCanvas(req, res, canvasId, 'view')
  const canvas = (await guestCanvasRole({ id: canvasId })) && (await openForResponse(res, canvasId))
  if (canvas) return canvas
  res.status(401).json({ error: 'unauthorized' })
  return null
}

/** The canvas opened (store.open) and kept in memory until the response is done. */
async function openForResponse(res: express.Response, canvasId: string): Promise<Canvas | undefined> {
  const canvas = await store.open(canvasId)
  if (canvas) holdForResponse(res, canvasId, NO_PAGES)
  return canvas
}

async function checkRole(req: express.Request, res: express.Response, canvas: Canvas, need: CanvasRole) {
  const role = await canvasRole(req.user!.id, canvas)
  if (!role) {
    res.status(403).json({ error: 'this canvas is private — ask the owner for access' })
    return false
  }
  if (!roleAllows(role, need)) {
    res.status(403).json({ error: ROLE_DENIED[need], role })
    return false
  }
  /* a write answers how the canvas is, "already done" and "gone" included: once that is stored */
  if (need !== 'view') restOn(canvas.id)
  return true
}

export const ROLE_DENIED: Record<CanvasRole, string> = {
  view: 'this canvas is private — ask the owner for access',
  comment: 'you can view this canvas but not comment — ask the owner for access',
  edit: 'you can view this canvas but not edit it — ask the owner for edit access',
}

/* An @mention hands the resident agent a command that changes frames, so a
   comment-only visitor may comment but not mention an agent: otherwise the
   agent would make the edits the link withholds. Answers the 403 itself. */
export async function refuseAgentMention(req: express.Request, res: express.Response, canvasId: string, text: string) {
  const canvas = store.getCanvas(canvasId)
  if (!mentionedRole(text, rosterFor(canvas)) || (canvas && (await canEditCanvas(req.user!.id, canvas)))) return false
  res.status(403).json({ error: 'asking an agent to change the canvas needs edit access' })
  return true
}

export async function requireFrame(
  req: express.Request,
  res: express.Response,
  frameId: string,
  need: CanvasRole,
  expectedUpdatedAt?: unknown,
) {
  const found = await store.openFrame(frameId)
  const c = found && (await openForResponse(res, found.canvasId))
  if (!found) {
    res.status(404).json({ error: 'frame not found' })
    return null
  }
  if (!c) {
    res.status(403).json({ error: 'this canvas is private — ask the owner for access' })
    return null
  }
  if (!(await checkRole(req, res, c, need))) return null
  /* the frame as it is once its access was read */
  const frame = store.getFrame(frameId)
  if (!frame) {
    res.status(404).json({ error: 'frame not found' })
    return null
  }
  if (expectedUpdatedAt !== undefined) {
    if (typeof expectedUpdatedAt !== 'number' || !Number.isSafeInteger(expectedUpdatedAt) || expectedUpdatedAt < 0) {
      res.status(400).json({ error: 'expectedUpdatedAt must be a nonnegative integer' })
      return null
    }
    /* a quick answer: the write checks the version again as it lands */
    if (frame.updatedAt !== expectedUpdatedAt) {
      res.status(409).json({ error: FRAME_CHANGED, frame })
      return null
    }
  }
  return frame
}

/* ---- design-sync keys: mint/list/revoke the write-only snippet creds.
   Owner and invited members only — NOT link-edit visitors. A key is a
   durable bearer credential, so someone whose access is only the share
   link must not be able to mint one (or read an existing secret) and
   keep writing frames after the owner turns the link off. */

export async function requireDurableCanvas(req: express.Request, res: express.Response, canvasId: string) {
  const c = await requireCanvas(req, res, canvasId, 'view')
  if (!c) return null
  if (!(await hasDurableCanvasAccess(req.user!.id, c))) {
    res.status(403).json({ error: 'sync keys are managed by the owner and invited members' })
    return null
  }
  return c
}

/** The version a request said it edited (`expectedUpdatedAt`, which `requireFrame` has checked
 *  is a nonnegative integer), as the command's `ifUpdatedAt`: the host checks it again as it
 *  writes, which is the check that counts. */
export function versionCheck(expectedUpdatedAt: unknown): { ifUpdatedAt?: number } {
  return typeof expectedUpdatedAt === 'number' ? { ifUpdatedAt: expectedUpdatedAt } : {}
}
