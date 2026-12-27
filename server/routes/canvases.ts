import { compactBrowserPage } from '../browserSource.ts'
import { sendCanvas } from '../canvasJson.ts'
import { reportViewResults } from '../componentRenderReports.ts'
import { parse as parseQuery } from 'node:querystring'
import { frameForViewers, healPartialHtml } from '../actions/playback.ts'
import { htmlLoaded } from '../frameHtml.ts'
import { viewMode } from '../../shared/frameViews.ts'
import { firstPage, sentWhole, frameView, viewPage, viewQuery } from '../frameViews.ts'
import { resourcesOf } from '../frameCompose.ts'
import { writtenFrames } from '../writeOut.ts'
import { answeredCopies } from '../frameCopies.ts'
import { copyHome, moveCanvasWorkspace, newCanvasHome } from '../canvasPlacement.ts'
import { landingPageOf } from '../componentLibrary.ts'
import { withWireComponents } from '../../shared/components.ts'
import type express from 'express'
import { inArray } from 'drizzle-orm'
import { store } from '../store.ts'
import * as actions from '../actions.ts'
import { avatarUrl } from '../../shared/avatar.ts'
import { fontsForCanvas } from '../fonts.ts'
import {
  canManageCanvas,
  canvasAccessFor,
  canvasesAllowing,
  actorTicketAccess,
  canvasNamesFor,
  listedCanvasesFor,
  mayFileIn,
  ownsCanvas,
} from '../access.ts'
import { isLinkAccess, roleAllows, type CanvasRole } from '../../shared/canvasRole.ts'
import { parseListing, publishableFrames } from '../community.ts'
import * as workspaces from '../workspaces.ts'
import * as folders from '../folders.ts'
import { afterCommit } from '../journal.ts'
import { db } from '../db/index.ts'
import * as authSchema from '../db/auth-schema.ts'
import * as persist from '../db/persist.ts'
import { reportError } from '../errorReports.ts'
import { teamOfCanvas } from '../customAgents.ts'
import { skillsForCanvas } from '../skills.ts'
import type { AgentScope } from '../../shared/customAgents.ts'
import type { CanvasSkills } from '../../shared/skills.ts'
import { activeAgentTasks } from '../../shared/agentActivity.ts'
import { ACTIVITY_SHOWN, colorFor, type Frame } from '../../shared/types.ts'
import { recordActorVisitor } from '../accessReads.ts'
import { actorFrameGrant, isActorCanvas, noteActorTicket } from '../actorFrames.ts'
import { actorCanvasReady } from '../actorLoad.ts'
import { backendNamed } from '../canvasBackend.ts'
import * as userEvents from '../userEvents.ts'
import { userActor, requireCanvas, ROLE_DENIED } from '../middleware/canvasAccess.ts'
import { agentsInRoom } from '../realtime/presence.ts'
import { joinMark } from '../realtime/access.ts'
import { loadActorTicket, loadCanvas, loadCanvasContent } from '../middleware/canvasLoading.ts'

export function mountCanvasResourceRoutes(app: express.Express): void {
  /* the custom agents a canvas's team has: its workspace's, or its owner's (the
     automation editor asks for a step's canvas) */
  app.get('/api/canvases/:id/agents', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (canvas) res.json(teamOfCanvas(canvas))
  })

  /* the font library a canvas designs with: its workspace's, or its owner's */
  app.get('/api/canvases/:id/fonts', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (canvas) res.json(fontsForCanvas(canvas))
  })
  /* the skills a request on this canvas can name, for the /handle menu. Only
     an editor can ask an agent for work (refuseAgentMention turns a commenter's
     @mention away), so the route needs edit; it sends handles and descriptions,
     never bodies.
     `addIn` is the scope this viewer may add a skill to (a member's workspace,
     an owner's own), else null. */
  app.get('/api/canvases/:id/skills', loadCanvas, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'edit')
    if (!canvas) return
    const userId = req.user?.id
    const addIn: AgentScope | null = !userId
      ? null
      : canvas.workspaceId
        ? workspaces.isWorkspaceMember(canvas.workspaceId, userId)
          ? { workspaceId: canvas.workspaceId }
          : null
        : canvas.ownerId === userId
          ? { personal: true }
          : null
    res.json({
      skills: skillsForCanvas(canvas).map(({ handle, description }) => ({ handle, description })),
      addIn,
    } satisfies CanvasSkills)
  })
}

export function mountCanvasRoutes(app: express.Express): void {
  /* Background desktop tabs need only the same working signal as the
     presence pill. Never load canvas content or return agents' statuses. */
  app.post('/api/desktop/working-canvases', async (req, res) => {
    const ids: unknown = req.body?.canvasIds
    if (!Array.isArray(ids) || ids.length > 100 || !ids.every((id) => typeof id === 'string')) {
      res.status(400).json({ error: 'Expected up to 100 canvas IDs' })
      return
    }
    const visible = await canvasesAllowing(req.user!.id, ids)
    res.json([...visible].filter((id) => agentsInRoom(id).some((agent) => agent.status)))
  })

  app.get('/api/canvases', async (req, res) => {
    const list = await listedCanvasesFor(req.user!.id)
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
    res.json(
      list.map(({ meta: c, people }) => {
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
      }),
    )
  })

  app.post('/api/canvases', async (req, res) => {
    const name = String(req.body?.name || 'Untitled canvas')
    const folderId = typeof req.body?.folderId === 'string' ? req.body.folderId : undefined
    const folder = folderId ? await folders.getFolder(folderId) : undefined
    if (folderId && !folder) return res.status(404).json({ error: 'folder not found' })
    const named = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : folder?.workspaceId
    const place = newCanvasHome(req.user!.id, named)
    if ('status' in place) {
      const { status, ...body } = place
      return res.status(status).json(body)
    }
    const { workspaceId } = place
    if (
      folder &&
      (folder.workspaceId !== workspaceId || !(await mayFileIn(req.user!.id, folder.workspaceId, folder.id)))
    )
      return res.status(403).json({ error: 'you cannot add canvases to that folder' })
    res.json(withWireComponents(await store.createStoredCanvas(name, req.user!.id, workspaceId, folder?.id)))
  })

  app.post('/api/canvases/:id/duplicate', loadCanvas, async (req, res) => {
    const source = store.getCanvas(req.params.id)
    if (!source) return res.status(404).json({ error: 'not found' })
    const place = await copyHome(req.user!.id, source)
    if ('status' in place) {
      const { status, ...body } = place
      return res.status(status).json(body)
    }
    try {
      const copy = await store.duplicateCanvas(source.id, req.user!.id, req.user!.name, place)
      res.json(copy && { ...withWireComponents(copy), frames: answeredCopies(copy.frames) })
    } catch (error) {
      reportError(error, { where: 'canvas.duplicate', req })
      res.status(500).json({ error: 'could not duplicate canvas' })
    }
  })

  app.get('/api/canvases/:id', loadCanvas, async (req, res) => {
    const found = store.getCanvas(req.params.id)
    if (!found) return res.status(404).json({ error: 'not found' })
    /* the caller's own role rides along, so the editor knows to go read-only: one read for both */
    const { role, approver } = await canvasAccessFor(req.user!.id, found)
    if (!role) return res.status(403).json({ error: ROLE_DENIED.view })
    const c = store.getCanvas(req.params.id)
    if (!c) return res.status(404).json({ error: 'not found' })
    await sendCanvas(res, {
      ...withWireComponents(c),
      role,
      approver,
      landingPageId: landingPageOf(c),
      team: teamOfCanvas(c),
      frameStatuses: workspaces.frameStatusesOf(c.workspaceId),
    })
  })

  // The client already has the canvas metadata. Load only the named
  // frames, in viewport order, without waking the rest of their pages.
  app.get('/api/canvases/:id/frame-views', async (req, res) => {
    // The app-wide extended parser turns repeated keys into objects
    // after 20 items. This endpoint has a flat query with up to 32 IDs.
    // Read all keys so duplicates at the end cannot escape validation.
    const query = req.url.slice(req.url.indexOf('?') + 1)
    const parsed = viewQuery.safeParse(parseQuery(query, undefined, undefined, { maxKeys: 0 }))
    if (!parsed.success)
      return res.status(400).json({ error: 'Supply up to 32 distinct frameId values and a valid mode and version.' })
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas || res.closed) return
    const { frameId: ids } = parsed.data
    const { renderer } = parsed.data
    const mode = viewMode(parsed.data)
    const goesWhole = (frame: Frame, streaming: boolean) =>
      sentWhole(frame, resourcesOf(canvas), mode, streaming, renderer)
    const { read, reached, revision } = await store.frameViewReader(
      canvas,
      ids,
      (frames) => firstPage(frames.filter((frame) => goesWhole(frame, actions.isFrameStreaming(frame.id)))).full,
    )
    // A restart loses the in-process playback map. Only the actor knows
    // whether these documents are complete. Never promote a partial
    // document to editable HTML when the two reads straddle a write.
    const durable = await backendNamed(canvas.frameStore).readStreams(canvas.id, ids)
    const isStreaming = (id: string) => actions.isFrameStreaming(id) || !!durable?.streaming.includes(id)
    const { whole, ready } = await writtenFrames(
      canvas.id,
      () => {
        const frames = ids.flatMap((id) => read(id) ?? [])
        return firstPage(frames.filter((frame) => goesWhole(frame, isStreaming(frame.id)))).frames
      },
      () => res.closed,
    )
    // Membership can change while a cold page or actor is opening.
    if (res.closed || !(await requireCanvas(req, res, canvas.id, 'view'))) return
    if (store.getCanvas(canvas.id) !== canvas) return res.status(404).json({ error: 'not found' })
    const resources = resourcesOf(canvas)
    const page = viewPage(ids, (frameId) => {
      if (durable && durable.revision !== revision()) return { frameId, kind: 'unavailable' }
      // The page ends where what was read and written out for it does, and
      // the caller goes on from there. It always answers the first frame.
      const first = frameId === ids[0]
      if (!first && !reached(frameId)) return undefined
      const frame = read(frameId)
      if (!frame) return { frameId, kind: 'missing' }
      if (!first && goesWhole(frame, isStreaming(frameId)) && !ready(frame)) return undefined
      // Keep the stream repairs and the current playback prefix that a
      // room with inline HTML would show, including a partial script.
      const streaming = isStreaming(frameId)
      if (!streaming || !htmlLoaded(frame))
        return frameView(frame, resources, mode, streaming, renderer, () => whole(frame).html)
      const written = whole(frame)
      const visible = actions.isFrameStreaming(frameId)
        ? frameForViewers(written)
        : { ...written, html: healPartialHtml(written.html) }
      return frameView(visible, resources, mode, streaming, renderer)
    })
    if (mode === 'source' && renderer === 'worker' && canvas.components?.length) {
      await compactBrowserPage(canvas.id, page.views, canvas.components)
      if (res.closed || !(await requireCanvas(req, res, canvas.id, 'view'))) return
      if (store.getCanvas(canvas.id) !== canvas) return res.status(404).json({ error: 'not found' })
      if (durable && durable.revision !== revision())
        page.views = page.views.map(({ frameId }) => ({ frameId, kind: 'unavailable' }))
    }
    const retry = renderer === 'server' && mode === 'source' ? req.get('X-Doop-Render-Fallback') : undefined
    if (!durable || durable.revision === revision()) reportViewResults(canvas.id, page.views, retry)
    res.set('Cache-Control', 'private, no-store').json(page)
  })

  app.get('/api/canvases/:id/frame-statuses', loadCanvasContent, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'view')
    if (c) res.json({ statuses: workspaces.frameStatusesOf(c.workspaceId) })
  })

  /* canvas-actors: a short-lived ticket for the canvas's actor socket, where the
     browser sends its frame edits (server/actorFrames.ts) and, on a canvas its actor
     writes, reads its frames (`read=1`, src/lib/actorReads.ts). Read only unless the
     person may edit: a view or comment visitor reads and cannot write. Only canvases
     on actors have one. */
  app.get('/api/canvases/:id/actor', loadActorTicket, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    if (!isActorCanvas(canvas.id)) return res.status(404).json({ error: 'this canvas has no actor' })
    /* a browser writes to the actor once a new canvas's seed is in, and its edit settings were sent */
    try {
      await actorCanvasReady(canvas.id)
    } catch (error) {
      console.error('[canvas actors] could not ready the canvas for a ticket', canvas.id, error)
      return res.status(503).set('Retry-After', '5').json({ error: 'canvas actor unavailable' })
    }
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 64) : undefined
    const user = req.user!
    let role: CanvasRole | null = null
    /* read after the actor's access version, so a revocation in between voids the ticket */
    actorFrameGrant(canvas.id, async () => {
      let visitor = false
      /* an access change that lands while this reads (the canvas's, or any workspace's: the
         database may file it elsewhere than the server's copy) is read again, uncached */
      for (let attempt = 0; ; attempt++) {
        const mark = joinMark(canvas.id)
        const access = await actorTicketAccess(user.id, canvas)
        role = access.role
        visitor = access.visitor
        if (joinMark(canvas.id) === mark) break
        if (attempt >= 2) return undefined
      }
      if (!role || !store.getCanvas(canvas.id)) return undefined
      if (visitor && !(await recordActorVisitor(user.id, canvas.id))) return undefined
      noteActorTicket(user.id, canvas.id, role)
      return {
        by: { name: user.name, kind: 'user', color: colorFor(user.name), ...(clientId ? { clientId } : {}) },
        readOnly: !!req.impersonatedBy || !roleAllows(role, 'edit'),
      }
    }).then(
      (grant) =>
        grant
          ? res.set('Cache-Control', 'no-store').json({
              ...grant,
              /* what the ticket lets this person do: any role reads, only `edit` writes */
              role: req.impersonatedBy ? 'view' : role,
            })
          : res.status(403).json({ error: 'this canvas is private — ask the owner for access' }),
      (error: unknown) => {
        console.error('[canvas actors] grant failed', canvas.id, error)
        res.status(503).json({ error: 'canvas actor unavailable' })
      },
    )
  })

  /* A workspace's admins can keep its canvases to the team (Workspace → General →
     Link sharing): no share link for anyone, no Community listing. */
  const LINK_SHARING_OFF = 'this workspace’s admins have turned off sharing outside the workspace'

  /* Community gallery listing — the owner's call alone, like link access.
     PUT both lists and re-describes; DELETE takes it down. */

  app.put('/api/canvases/:id/publish', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    if (!(await ownsCanvas(req.user!.id, c)))
      return res.status(403).json({ error: 'only the owner can publish a canvas' })
    if (!workspaces.linkSharingAllowed(c.workspaceId))
      return res.status(403).json({ error: LINK_SHARING_OFF, code: 'link_sharing_off' })
    if (!publishableFrames(c).length) return res.status(400).json({ error: 'add a frame before publishing' })
    const listing = parseListing(req.body)
    if (typeof listing === 'string') return res.status(400).json({ error: listing })
    /* stored before it answers: the gallery lists from the rows */
    const published = await store.listCanvas(c.id, listing)
    if (!published) return res.status(404).json({ error: 'canvas not found' })
    res.json({ publishedAt: published.publishedAt, description: published.description, category: published.category })
  })

  app.delete('/api/canvases/:id/publish', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    if (!(await ownsCanvas(req.user!.id, c)))
      return res.status(403).json({ error: 'only the owner can unpublish a canvas' })
    if (!(await store.listCanvas(c.id, null))) return res.status(404).json({ error: 'canvas not found' })
    res.json({ ok: true })
  })

  /* Move a canvas into a workspace (its owner, who must be a member, while it
     may grow) or back out to its owner's personal space (the owner, or a
     workspace admin). Moving is an access change, not an edit: every member
     of the target workspace can open it from now on. */
  app.put('/api/canvases/:id/workspace', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    const target = req.body?.workspaceId
    if (target !== null && typeof target !== 'string')
      return res.status(400).json({ error: 'workspaceId must be a workspace id or null' })
    const result = await moveCanvasWorkspace(req.user!.id, c, target)
    if ('status' in result) {
      const { status, ...body } = result
      return res.status(status).json(body)
    }
    res.json({ ok: true })
  })

  /* File a canvas in a folder of its workspace, or (null) on its top level.
     Who sees it follows the folder, so it takes the canvas's owner or a workspace
     admin, and the right to add canvases where it goes. */
  app.put('/api/canvases/:id/folder', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    const target: unknown = req.body?.folderId
    if (target !== null && typeof target !== 'string')
      return res.status(400).json({ error: 'folderId must be a folder id or null' })
    if (!c.workspaceId) return res.status(400).json({ error: 'only a workspace canvas goes in a folder' })
    if ((target ?? undefined) === c.folderId) return res.json({ ok: true })
    if (!(await canManageCanvas(req.user!.id, c)))
      return res.status(403).json({ error: 'only the canvas owner or a workspace admin can move it' })
    if (!(await mayFileIn(req.user!.id, c.workspaceId, target ?? undefined)))
      return res.status(403).json({ error: 'you cannot add canvases to that folder' })
    await store.setFolder(c.id, target ?? undefined)
    afterCommit(() => {
      userEvents.notifyUsers(workspaces.workspaceMemberIds(c.workspaceId!), { type: 'canvases' })
    })
    res.json({ ok: true })
  })

  app.post('/api/canvases/:id/claim', loadCanvas, async (req, res) => {
    const c = await store.claimCanvas(req.params.id, req.user!.id)
    if (!c) return res.status(409).json({ error: 'not found or already owned' })
    /* its new team is announced once the room is decided again (store.onAccessChanged) */
    res.json({ ok: true })
  })

  /* recent activity across all of the user's canvases, for the home dashboard */
  app.get('/api/home/activity', async (req, res) => {
    const names = await canvasNamesFor(req.user!.id)
    const items = await persist.readRecentActivity([...names.keys()], 14)
    res.json(items.map((item) => ({ ...item, canvasName: names.get(item.canvasId) ?? '' })))
  })

  /* a canvas's newest activity lines, for its Activity tab: read from the table when shown, the
     lines that follow reach the room as they happen */
  app.get('/api/canvases/:id/activity', loadCanvasContent, async (req, res) => {
    const canvas = await requireCanvas(req, res, req.params.id, 'view')
    if (!canvas) return
    res.json(await persist.readActivity(canvas.id, ACTIVITY_SHOWN))
  })

  app.delete('/api/canvases/:id', loadCanvas, async (req, res) => {
    const c = store.getCanvas(req.params.id)
    if (!c) return res.status(404).json({ error: 'not found' })
    /* only the owner (or an admin of its workspace) may delete; unclaimed
       (legacy) canvases are reachable only by direct link and must be claimed
       before they can be destroyed */
    if (!c.ownerId) return res.status(403).json({ error: 'claim it first' })
    if (!(await canManageCanvas(req.user!.id, c))) return res.status(403).json({ error: 'not yours' })
    await actions.deleteCanvas(c.id)
    res.json({ ok: true })
  })

  app.patch('/api/canvases/:id', loadCanvas, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    const { name, linkAccess } = req.body ?? {}
    /* the link policy is the owner's alone — collaborators can rename, not lock */
    if (linkAccess !== undefined) {
      if (!(await ownsCanvas(req.user!.id, c)))
        return res.status(403).json({ error: 'only the owner can change link access' })
      if (!isLinkAccess(linkAccess))
        return res.status(400).json({ error: 'linkAccess must be "none", "view", "comment" or "edit"' })
      if (linkAccess !== 'none' && !workspaces.linkSharingAllowed(c.workspaceId))
        return res.status(403).json({ error: LINK_SHARING_OFF, code: 'link_sharing_off' })
      await store.setLinkAccess(c.id, linkAccess)
    }
    if (typeof name === 'string' && name.trim()) {
      const actor = userActor(req)
      actions.renameCanvas(c.id, name.trim(), actor)
    }
    res.json({ ok: true })
  })

  /* "Set as thumbnail": the frame dashboards preview the canvas by; null resets
     it to automatic selection (shared/canvasPreview.ts). */
  app.put('/api/canvases/:id/thumbnail', loadCanvasContent, async (req, res) => {
    const c = await requireCanvas(req, res, req.params.id, 'edit')
    if (!c) return
    const frameId: unknown = req.body?.frameId
    if (frameId !== null && typeof frameId !== 'string')
      return res.status(400).json({ error: 'frameId must be a frame id or null' })
    const saved = actions.setCanvasThumbnail(c.id, frameId, userActor(req))
    if (!saved) return res.status(404).json({ error: 'no such frame on this canvas' })
    res.json({ thumbnailFrameId: saved.thumbnailFrameId ?? null })
  })
}
