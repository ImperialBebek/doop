import { sendCanvas } from '../canvasJson.ts'
import { answeredCopies } from '../frames/frameCopies.ts'
import { copyHome, moveCanvasWorkspace, newCanvasHome, type PlaceRefusal } from '../canvasPlacement.ts'
import { landingPageOf } from '../components/componentLibrary.ts'
import { withWireComponents } from '../../../shared/components.ts'
import type express from 'express'
import { inArray } from 'drizzle-orm'
import { store } from '../store.ts'
import * as actions from '../actions.ts'
import { avatarUrl } from '../../../shared/avatar.ts'
import { fontsForCanvas } from '../../assets/fonts.ts'
import {
  canManageCanvas,
  canvasAccessFor,
  canvasesAllowing,
  actorTicketAccess,
  canvasNamesFor,
  listedCanvasesFor,
  mayFileIn,
  ownsCanvas,
} from '../../workspaces/access.ts'
import { roleAllows, type CanvasRole } from '../../../shared/canvasRole.ts'
import { publishableFrames } from './community.ts'
import * as workspaces from '../../workspaces/workspaces.ts'
import * as folders from '../../workspaces/folders.ts'
import { afterCommit } from '../../db/writes/journal.ts'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/authSchema.ts'
import * as persist from '../../db/persist.ts'
import { teamOfCanvas } from '../../workspaces/customAgents.ts'
import { skillsForCanvas } from '../../workspaces/skills.ts'
import type { AgentScope } from '../../../shared/customAgents.ts'
import { activeAgentTasks } from '../../../shared/agentActivity.ts'
import { ACTIVITY_SHOWN, colorFor, type Canvas } from '../../../shared/types.ts'
import { recordActorVisitor } from '../../workspaces/accessReads.ts'
import { actorFrameGrant, isActorCanvas, noteActorTicket } from '../actor/actorFrames.ts'
import { actorCanvasReady } from '../actor/actorLoad.ts'
import * as userEvents from '../../http/userEvents.ts'
import { clientToken, ROLE_DENIED } from '../../http/middleware/canvasAccess.ts'
import { canvas } from '../../http/middleware/gates.ts'
import { provided, refuse, routesOn, SENT, signedIn } from '../../http/apiRoute.ts'
import { agentsInRoom } from '../../realtime/presence.ts'
import { joinMark } from '../../realtime/access.ts'
import { loadActorTicket, loadCanvas, loadCanvasContent } from '../../http/middleware/canvasLoading.ts'

/** The canvas in the path, for anyone who names it: the handler checks what they may do. */
const anyCanvas = {
  load: loadCanvas,
  admit: ({ params, user }: express.Request<{ id: string }>) => {
    const found = store.getCanvas(params.id)
    return found ? { canvas: found, user: user! } : refuse(404, 'not found')
  },
}

export function mountCanvasResourceRoutes(app: express.Express): void {
  const on = routesOn(app)

  on('GET /api/canvases/:id/agents', canvas('view', loadCanvasContent), ({ canvas }) => teamOfCanvas(canvas))
  on('GET /api/canvases/:id/fonts', canvas('view', loadCanvasContent), ({ canvas }) => fontsForCanvas(canvas))

  /* For the /handle menu. Only an editor can ask an agent for work (a commenter's @mention is
     turned away, routes/comments.ts), so it takes edit. */
  on('GET /api/canvases/:id/skills', canvas('edit', loadCanvas), ({ canvas, user }) => {
    const { workspaceId, ownerId } = canvas
    const mine = workspaceId ? workspaces.isWorkspaceMember(workspaceId, user.id) : ownerId === user.id
    const scope: AgentScope = workspaceId ? { workspaceId } : { personal: true }
    return {
      skills: skillsForCanvas(canvas).map(({ handle, description }) => ({ handle, description })),
      addIn: mine ? scope : null,
    }
  })
}

/* A workspace's admins can keep its canvases to the team (Workspace → General → Link sharing): no
   share link for anyone, no Community listing. */
const linkSharingOff = () =>
  refuse(403, {
    error: 'this workspace’s admins have turned off sharing outside the workspace',
    code: 'link_sharing_off',
  })

/** Listing a canvas in the community gallery is its owner's call alone, like link access. */
const publisher = provided(canvas('edit', loadCanvas), async ({ canvas, user }) => {
  if (!(await ownsCanvas(user.id, canvas))) return refuse(403, 'only the owner can publish a canvas')
  if (!workspaces.linkSharingAllowed(canvas.workspaceId)) return linkSharingOff()
  return !publishableFrames(canvas).length && refuse(400, 'add a frame before publishing')
})

/** Anyone who edits a canvas can rename it. What its share link grants is the owner's alone to say. */
const canvasSettings = {
  load: loadCanvas,
  admit: async (req: express.Request<{ id: string }>, res: express.Response) => {
    const found = await canvas('edit').admit(req, res)
    if (!found || req.body?.linkAccess === undefined || (await ownsCanvas(found.user.id, found.canvas))) return found
    return refuse(403, 'only the owner can change link access')
  },
}

/** A canvas cannot go there, and why (server/canvas/canvasPlacement.ts). */
const notThere = ({ status, ...why }: PlaceRefusal) => refuse(status, why)

export function mountCanvasRoutes(app: express.Express): void {
  const on = routesOn(app)

  /* Background desktop tabs need only the same working signal as the
     presence pill. Never load canvas content or return agents' statuses. */
  on('POST /api/desktop/working-canvases', signedIn, async ({ user, body }) => {
    const visible = await canvasesAllowing(user.id, body.canvasIds)
    return [...visible].filter((id) => agentsInRoom(id).some((agent) => agent.status))
  })

  on('GET /api/canvases', signedIn, async ({ user }) => {
    const list = await listedCanvasesFor(user.id)
    /* the people on each canvas (owner first, then invited members) resolve
       to names in one query — the home tiles wear them as an avatar stack */
    const peopleIds = new Set(list.flatMap(({ people }) => people))
    const [rows, work] = await Promise.all([
      peopleIds.size
        ? db
            .select({ id: authSchema.user.id, name: authSchema.user.name, image: authSchema.user.image })
            .from(authSchema.user)
            .where(inArray(authSchema.user.id, [...peopleIds]))
        : [],
      actions.agentWorkOf(list.map(({ meta }) => meta.id)),
    ])
    const users = new Map<string, { name: string; image: string | null }>(rows.map((r) => [r.id, r]))
    return list.map(({ meta: c, people }) => {
      const { agents, active } = work.get(c.id) ?? { agents: [], active: [] }
      return {
        ...c,
        people: people.map((id) => ({
          id,
          name: users.get(id)?.name ?? 'Unknown',
          image: avatarUrl(users.get(id)?.image),
        })),
        agents: agents.slice(0, 8),
        activeTasks: activeAgentTasks(active),
      }
    })
  })

  on('POST /api/canvases', signedIn, async ({ user, body }) => {
    const folder = body.folderId ? await folders.getFolder(body.folderId) : undefined
    if (body.folderId && !folder) return refuse(404, 'folder not found')
    const place = await newCanvasHome(user.id, body.workspaceId ?? folder?.workspaceId)
    if ('status' in place) return notThere(place)
    const { workspaceId } = place
    if (folder && (folder.workspaceId !== workspaceId || !(await mayFileIn(user.id, folder.workspaceId, folder.id))))
      return refuse(403, 'you cannot add canvases to that folder')
    const name = body.name || 'Untitled canvas'
    return withWireComponents(await store.createStoredCanvas(name, user.id, workspaceId, folder?.id))
  })

  on('POST /api/canvases/:id/duplicate', anyCanvas, async ({ canvas, user }) => {
    const place = await copyHome(user.id, canvas)
    if ('status' in place) return notThere(place)
    const copy = await store.duplicateCanvas(canvas.id, user.id, user.name, place)
    if (!copy) return refuse(404, 'not found')
    return { ...withWireComponents(copy), frames: answeredCopies(copy.frames) }
  })

  on('GET /api/canvases/:id', anyCanvas, async ({ canvas, user, res }) => {
    /* the caller's own role rides along, so the editor knows to go read-only: one read for both */
    const { role, approver } = await canvasAccessFor(user.id, canvas)
    if (!role) return refuse(403, ROLE_DENIED.view)
    const c = store.getCanvas(canvas.id)
    if (!c) return refuse(404, 'not found')
    await sendCanvas(res, {
      ...withWireComponents(c),
      role,
      approver,
      landingPageId: landingPageOf(c),
      team: teamOfCanvas(c),
      frameStatuses: workspaces.frameStatusesOf(c.workspaceId),
    })
    return SENT
  })

  on('GET /api/canvases/:id/frame-statuses', canvas('view', loadCanvasContent), ({ canvas }) => ({
    statuses: workspaces.frameStatusesOf(canvas.workspaceId),
  }))

  /* canvas-actors: a short-lived ticket for the canvas's actor socket, where the
     browser sends its frame edits (server/canvas/actor/actorFrames.ts) and, on a canvas its actor
     writes, reads its frames (`read=1`, src/lib/actorReads.ts). Read only unless the
     person may edit: a view or comment visitor reads and cannot write. Only canvases
     on actors have one. */
  on('GET /api/canvases/:id/actor', canvas('view', loadActorTicket), async ({ canvas, user, query, req, res }) => {
    if (!isActorCanvas(canvas.id)) return refuse(404, 'this canvas has no actor')
    /* a browser writes to the actor once a new canvas's seed is in, and its edit settings were sent */
    try {
      await actorCanvasReady(canvas.id)
    } catch (error) {
      console.error('[canvas actors] could not ready the canvas for a ticket', canvas.id, error)
      return refuse(503, 'canvas actor unavailable', { 'Retry-After': '5' })
    }
    const [clientId, tab] = [clientToken(query.clientId), clientToken(query.tab)]
    let role: CanvasRole = 'view'
    try {
      /* read after the actor's access version, so a revocation in between voids the ticket */
      const grant = await actorFrameGrant(canvas.id, async () => {
        const access = await accessNow(user.id, canvas)
        if (!access?.role || !store.getCanvas(canvas.id)) return undefined
        if (access.visitor && !(await recordActorVisitor(user.id, canvas.id))) return undefined
        noteActorTicket(user.id, canvas.id, access.role)
        if (!req.impersonatedBy) role = access.role
        return {
          by: {
            name: user.name,
            kind: 'user',
            color: colorFor(user.name),
            ...(clientId ? { clientId } : {}),
            ...(tab ? { tab } : {}),
          },
          readOnly: !roleAllows(role, 'edit'),
        }
      })
      if (!grant) return refuse(403, ROLE_DENIED.view)
      res.set('Cache-Control', 'no-store')
      return { ...grant, role }
    } catch (error) {
      console.error('[canvas actors] grant failed', canvas.id, error)
      return refuse(503, 'canvas actor unavailable')
    }
  })

  on('PUT /api/canvases/:id/publish', publisher, async ({ canvas, body }) => {
    /* stored before it answers: the gallery lists from the rows */
    const listed = await store.listCanvas(canvas.id, body)
    if (!listed) return refuse(404, 'canvas not found')
    return { publishedAt: listed.publishedAt, description: listed.description, category: listed.category }
  })

  on('DELETE /api/canvases/:id/publish', canvas('edit', loadCanvas), async ({ canvas, user }) => {
    if (!(await ownsCanvas(user.id, canvas))) return refuse(403, 'only the owner can unpublish a canvas')
    return (await store.listCanvas(canvas.id, null)) ? { ok: true } : refuse(404, 'canvas not found')
  })

  /* Move a canvas into a workspace (its owner, who must be a member, while it
     may grow) or back out to its owner's personal space (the owner, or a
     workspace admin). Moving is an access change, not an edit: every member
     of the target workspace can open it from now on. */
  on('PUT /api/canvases/:id/workspace', canvas('edit', loadCanvas), async ({ canvas, user, body }) => {
    const moved = await moveCanvasWorkspace(user.id, canvas, body.workspaceId)
    return 'status' in moved ? notThere(moved) : { ok: true }
  })

  /* File a canvas in a folder of its workspace, or (null) on its top level.
     Who sees it follows the folder, so it takes the canvas's owner or a workspace
     admin, and the right to add canvases where it goes. */
  on('PUT /api/canvases/:id/folder', canvas('edit', loadCanvas), async ({ canvas, user, body }) => {
    const { workspaceId } = canvas
    const target = body.folderId ?? undefined
    if (!workspaceId) return refuse(400, 'only a workspace canvas goes in a folder')
    if (target === canvas.folderId) return { ok: true }
    if (!(await canManageCanvas(user.id, canvas)))
      return refuse(403, 'only the canvas owner or a workspace admin can move it')
    if (!(await mayFileIn(user.id, workspaceId, target))) return refuse(403, 'you cannot add canvases to that folder')
    await store.setFolder(canvas.id, target)
    afterCommit(() => {
      userEvents.notifyUsers(workspaces.workspaceMemberIds(workspaceId), { type: 'canvases' })
    })
    return { ok: true }
  })

  /* its new team is announced once the room is decided again (store.onAccessChanged) */
  on('POST /api/canvases/:id/claim', { ...signedIn, load: loadCanvas }, async ({ params, user }) =>
    (await store.claimCanvas(params.id, user.id)) ? { ok: true } : refuse(409, 'not found or already owned'),
  )

  on('GET /api/home/activity', signedIn, async ({ user }) => {
    const names = await canvasNamesFor(user.id)
    const items = await persist.readRecentActivity([...names.keys()], 14)
    return items.map((item) => ({ ...item, canvasName: names.get(item.canvasId) ?? '' }))
  })

  on('GET /api/canvases/:id/activity', canvas('view', loadCanvasContent), ({ canvas }) =>
    persist.readActivity(canvas.id, ACTIVITY_SHOWN),
  )

  /* unclaimed (legacy) canvases are reachable only by direct link and must be claimed before they
     can be destroyed */
  on('DELETE /api/canvases/:id', anyCanvas, async ({ canvas, user }) => {
    if (!canvas.ownerId) return refuse(403, 'claim it first')
    if (!(await canManageCanvas(user.id, canvas))) return refuse(403, 'not yours')
    await actions.deleteCanvas(canvas.id)
    return { ok: true }
  })

  on('PATCH /api/canvases/:id', canvasSettings, async ({ canvas, actor, body: { name, linkAccess } }) => {
    if (linkAccess) {
      if (linkAccess !== 'none' && !workspaces.linkSharingAllowed(canvas.workspaceId)) return linkSharingOff()
      await store.setLinkAccess(canvas.id, linkAccess)
    }
    if (name) actions.renameCanvas(canvas.id, name, actor)
    return { ok: true }
  })

  on('PUT /api/canvases/:id/thumbnail', canvas('edit', loadCanvasContent), ({ canvas, actor, body }) => {
    const saved = actions.setCanvasThumbnail(canvas.id, body.frameId, actor)
    return saved ? { thumbnailFrameId: saved.thumbnailFrameId ?? null } : refuse(404, 'no such frame on this canvas')
  })
}

/** What someone may do on a canvas right now. An access change that lands while it is read (the
 *  canvas's, or any workspace's: the database may file it elsewhere than the server's copy) is read
 *  again, uncached; nothing once they keep landing. */
async function accessNow(userId: string, canvas: Canvas) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const mark = joinMark(canvas.id)
    const access = await actorTicketAccess(userId, canvas)
    if (joinMark(canvas.id) === mark) return access
  }
  return undefined
}
