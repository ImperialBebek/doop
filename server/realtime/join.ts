import { viewMode } from '../../shared/frameViews.ts'
import { landingPageOf } from '../canvas/components/componentLibrary.ts'
import { canvasPages } from '../../shared/pages.ts'
import type http from 'node:http'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fromNodeHeaders } from 'better-auth/node'
import { WebSocket } from 'ws'
import { NO_PAGES, store } from '../canvas/store.ts'
import * as actions from '../canvas/actions.ts'
import * as persist from '../db/persist.ts'
import { avatarUrl } from '../../shared/avatar.ts'
import { canvasAccessFor, canvasRole, guestCanvasRole } from '../workspaces/access.ts'
import { auth } from '../accounts/auth.ts'
import * as demo from '../canvas/demo.ts'
import { teamOfCanvas } from '../workspaces/customAgents.ts'
import { colorFor, type Canvas, type ClientMessage, type ElementComment, type Presence } from '../../shared/types.ts'
import { isActorCanvas } from '../canvas/actor/actorFrames.ts'
import { pendingSeed } from '../canvas/actor/actorCanvases.ts'
import { rememberTokens, type SentFrames } from '../canvas/frames/legacyFrames.ts'
import { room, connectionFor, joinConnection, type Conn } from './rooms.ts'
import { limitMessages, send } from './delivery.ts'
import { joinMark } from './access.ts'
import { guestPresence, broadcast, canvasForInit, hearWhileReading, readyFrames } from './broadcast.ts'
import { joinPage } from './pages.ts'
import { agentsInRoom } from './presence.ts'

/* Identifies the client bundle this process serves. Hashing dist/index.html
   works because Vite writes hashed asset names into it — any frontend change
   changes the hash, while server-only deploys and plain restarts do not.
   Clients compare it across reconnects to know their loaded bundle is stale. */
const BUILD_ID = (() => {
  try {
    return createHash('sha1')
      .update(readFileSync(path.join(process.cwd(), 'dist', 'index.html')))
      .digest('hex')
      .slice(0, 12)
  } catch {
    return 'dev'
  }
})()

/** sockets whose join is still on its way */
const joining = new WeakSet<WebSocket>()

/** Load a canvas for a join and answer the page it opens on; undefined (and the
 *  socket closed) when it cannot be read. The browser retries on any close it
 *  does not know, so a canvas whose storage is briefly away opens once it
 *  answers, instead of the socket staying open with no `init` and the person
 *  looking at an empty canvas. */
async function loadForJoin(
  ws: WebSocket,
  canvas: Canvas,
  msg: { pageId?: unknown; frameId?: unknown },
  onDemand: boolean,
  /** a member's join: the canvas's comments are shown as it opens, read beside its page */
  withComments: boolean,
  metadataOnly = false,
): Promise<{ pageId: string; comments: ElementComment[] } | undefined> {
  try {
    /* the page a library canvas opens on is told by its components (landingPageOf) */
    await store.loadContent(canvas.id)
    const pageId = joinPage(canvas, msg)
    const [, comments] = await Promise.all([
      metadataOnly
        ? store.loadPages(canvas.id, [])
        : onDemand
          ? store.loadPages(canvas.id, [pageId])
          : store.load(canvas.id),
      withComments ? actions.comments(canvas.id) : [],
    ])
    return { pageId, comments }
  } catch (error) {
    console.error('[room] could not load canvas for a join', canvas.id, error)
    if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'canvas could not be loaded')
    return undefined
  }
}

/* A signed-out visitor on a link-shared canvas watches it as a guest
   (guestCanvasRole): view only, silent like a view-as session (no presence,
   no cursor, nothing it sends is relayed) and without the team's
   conversation (GUEST_HIDDEN). Anything else — a private canvas, a missing
   one — is the same 4401, so the sign-in screen does not reveal which. */

async function joinAsGuest(
  ws: WebSocket,
  { canvasId, clientId }: Pick<Extract<ClientMessage, { type: 'join' }>, 'canvasId' | 'clientId'>,
  canvas: Canvas | undefined,
  pageId: string | undefined,
  { onDemand, composes, frameViews }: Pick<Conn, 'onDemand' | 'composes' | 'frameViews'>,
) {
  const changes = joinMark(canvasId)
  const role = canvas && (await guestCanvasRole(canvas))
  if (!canvas || !role || !pageId || ws.readyState !== WebSocket.OPEN) {
    ws.close(4401, 'unauthorized')
    return
  }
  /* the last wait before `init`: nothing changes between it and the frames `init` gathers */
  const opens = frameViews ? 'none' : onDemand ? pageId : 'all'
  const ready = await readyFrames(canvas.id, opens, composes, () => ws.readyState !== WebSocket.OPEN)
  if (ws.readyState !== WebSocket.OPEN) return
  canvas = store.getCanvas(canvasId)
  if (!canvas) {
    ws.close(4401, 'unauthorized')
    return
  }
  /* an access change committed while this read was on its way: it joins again, and reads again */
  if (joinMark(canvasId) !== changes) {
    ws.close(1011, 'access changed while joining')
    return
  }
  const presence: Presence = { clientId, name: '', color: colorFor(clientId), kind: 'user', activeFrameId: null }
  const sent: SentFrames = new Map()
  const opened = canvasForInit(canvas, opens, { composes, sent, canvasId: canvas.id, frameViews }, ready)
  const { guidelines: _guidelines, memberIds: _memberIds, memberRoles: _memberRoles, ...shown } = opened.canvas
  const initSent = send(ws, {
    type: 'init',
    canvas: {
      ...shown,
      role,
      landingPageId: landingPageOf(canvas),
      team: teamOfCanvas(canvas),
      frameStatuses: actions.frameStatusesFor(canvas.id),
    },
    loadedPageIds: opened.loadedPageIds,
    ...(frameViews ? { frameViews: { mode: frameViews, version: 1 as const } } : {}),
    presences: [
      ...[...room(canvasId)].filter((c) => c.ws !== ws && !c.silent).map((c) => guestPresence(c.presence)),
      ...agentsInRoom(canvasId).map(guestPresence),
    ],
    activity: [],
    tasks: [],
    feedback: [],
    comments: [],
    decisions: [],
    proposals: [],
    selfColor: presence.color,
    serverBuild: BUILD_ID,
  })
  if (!initSent) return
  if (!composes && !frameViews) rememberTokens(canvas)
  joinConnection({
    ws,
    canvasId,
    role,
    approver: false,
    presence,
    silent: true,
    pages: new Set(opened.loadedPageIds),
    joinedPages: new Set(canvasPages(canvas).map((page) => page.id)),
    shown: new Set([pageId]),
    onDemand,
    composes,
    /* a guest gets no ticket for the actor: it reads frame views, or the room sends it frames' HTML */
    actorReads: false,
    frameViews,
    sent,
  })
}

export function roomSession(upgradeReq: http.IncomingMessage) {
  return auth.api.getSession({ headers: fromNodeHeaders(upgradeReq.headers) }).catch(() => null)
}

export async function joinRoom(
  ws: WebSocket,
  msg: Extract<ClientMessage, { type: 'join' }>,
  sessionPromise: ReturnType<typeof roomSession>,
): Promise<void> {
  /* one join per socket (the browser opens a new socket for another canvas): a second one
     would carry what the first room held into the next */
  if (connectionFor(ws) || joining.has(ws)) {
    ws.close(1008, 'one join per connection')
    return
  }
  joining.add(ws)
  if (msg.maxEventBytes !== undefined) limitMessages(ws, msg.maxEventBytes)
  /* the canvas stays in memory while the join reads; once joined, its room keeps it (store.setRoomOpen) */
  let release: (() => void) | undefined
  let reading: ReturnType<typeof hearWhileReading> | undefined
  try {
    const session = await sessionPromise
    let canvas = await store.open(msg.canvasId)
    if (canvas) release = store.hold(msg.canvasId, NO_PAGES)
    const frameViews = msg.frameViews && viewMode(msg.frameViews)
    const onDemand = !!frameViews || msg.pagesOnDemand === true
    const composes = frameViews ? frameViews === 'source' : msg.composesFrames === true
    if (!session) {
      /* only a canvas the guest may open is loaded for them, and no more of it than they are sent */
      let pageId: string | undefined
      if (canvas && (await guestCanvasRole(canvas))) {
        pageId = (await loadForJoin(ws, canvas, msg, onDemand, false, !!frameViews))?.pageId
        if (pageId === undefined) return
        canvas = store.getCanvas(msg.canvasId)
      }
      if (ws.readyState !== WebSocket.OPEN) return
      await joinAsGuest(ws, msg, canvas, pageId, { onDemand, composes, frameViews })
      return
    }
    if (!canvas) {
      /* a typo'd id or a canvas someone just deleted: say so and close,
         instead of leaving the socket open with nothing ever coming back.
         The client used to sit on a blank, unusable canvas UI forever
         waiting for an 'init' that would never arrive. */
      ws.close(4404, 'not found')
      return
    }
    /* checked before loading, so a denied join never loads the canvas */
    if (!(await canvasRole(session.user.id, canvas))) {
      ws.close(4403, 'no access')
      return
    }
    /* only the page the browser opens on is read; it asks for others as it opens them */
    const joined = await loadForJoin(ws, canvas, msg, onDemand, true, !!frameViews)
    if (!joined) return
    /* the canvas's comments as they are in memory: the list stays current until it is sent */
    const { pageId, comments } = joined
    /* a socket that closed while it waited must not join: its close
       already ran, so it would sit in the room and pin the canvas */
    if (ws.readyState !== WebSocket.OPEN) return
    canvas = store.getCanvas(msg.canvasId)
    if (!canvas) {
      ws.close(4404, 'not found')
      return
    }
    /* and again after: access removed while the canvas loaded must not
       still receive its designs and conversation */
    const changes = joinMark(msg.canvasId)
    /* Tasks and feedback stay current in memory while the canvas is held. Finish the reads
       before joining so a room broadcast cannot reach the socket ahead of init. */
    reading = hearWhileReading(msg.canvasId)
    const [{ role, approver }, tasks, feedback, decisions, proposals] = await Promise.all([
      canvasAccessFor(session.user.id, canvas),
      actions.tasks(msg.canvasId),
      actions.feedback(msg.canvasId),
      persist.readDecisions(msg.canvasId),
      persist.readProposals(msg.canvasId),
    ])
    if (ws.readyState !== WebSocket.OPEN) return
    /* an access change committed while this read was on its way, and its re-check may have
       missed this socket: it joins again, and reads again */
    if (joinMark(msg.canvasId) !== changes) {
      ws.close(1011, 'access changed while joining')
      return
    }
    canvas = store.getCanvas(msg.canvasId)
    if (!canvas) {
      ws.close(4404, 'not found')
      return
    }
    if (!role) {
      ws.close(4403, 'no access')
      return
    }
    /* a browser that reads frames from the actor, on a canvas its actor writes (step 7a): the
       actor is current by definition there, so the room sends it frames' metadata alone. A
       new canvas whose seed is still on its way keeps the room's HTML for this visit */
    const actorReads =
      !frameViews &&
      msg.actorReads === true &&
      onDemand &&
      composes &&
      isActorCanvas(canvas.id) &&
      !pendingSeed(canvas.id)
    const opens = frameViews || actorReads ? 'none' : onDemand ? pageId : 'all'
    /* the last wait before `init`, so `init` finds the frames it made ready current; the
       access and the canvas are checked again after it */
    const ready = await readyFrames(canvas.id, opens, composes, () => ws.readyState !== WebSocket.OPEN)
    if (ws.readyState !== WebSocket.OPEN) return
    if (joinMark(msg.canvasId) !== changes) {
      ws.close(1011, 'access changed while joining')
      return
    }
    canvas = store.getCanvas(msg.canvasId)
    if (!canvas) {
      ws.close(4404, 'not found')
      return
    }
    const presence: Presence = {
      clientId: msg.clientId,
      userId: session.user.id,
      name: session.user.name, // session identity, not whatever the client claims
      image: avatarUrl(session.user.image),
      color: colorFor(msg.clientId),
      kind: 'user',
      activeFrameId: null,
    }
    const silent = !!(session.session as { impersonatedBy?: string | null }).impersonatedBy
    const sent: SentFrames = new Map()
    const opened = canvasForInit(canvas, opens, { composes, sent, canvasId: canvas.id, frameViews }, ready)
    const others = [...room(msg.canvasId)].filter((c) => c.ws !== ws && !c.silent).map((c) => c.presence)
    const agents = agentsInRoom(msg.canvasId)
    const initSent = send(ws, {
      type: 'init',
      canvas: {
        ...opened.canvas,
        role,
        approver: approver && !silent,
        landingPageId: landingPageOf(canvas),
        team: teamOfCanvas(canvas),
        frameStatuses: actions.frameStatusesFor(canvas.id),
      },
      loadedPageIds: opened.loadedPageIds,
      ...(actorReads ? { actorReads: true as const } : {}),
      ...(frameViews ? { frameViews: { mode: frameViews, version: 1 as const } } : {}),
      presences: [...others, ...agents],
      /* read when the Activity tab opens (GET /api/canvases/:id/activity); empty for a browser
         from before that, which shows the lines from here on */
      activity: [],
      tasks,
      feedback,
      comments,
      decisions,
      proposals,
      selfColor: presence.color,
      serverBuild: BUILD_ID,
    })
    if (!initSent) return
    for (const missed of reading.heard) send(ws, missed)
    if (!composes && !frameViews) rememberTokens(canvas)
    joinConnection({
      ws,
      canvasId: msg.canvasId,
      userId: session.user.id,
      role,
      approver: approver && !silent,
      presence,
      silent,
      pages: new Set(opened.loadedPageIds),
      joinedPages: new Set(canvasPages(canvas).map((page) => page.id)),
      shown: new Set([pageId]),
      onDemand,
      composes,
      actorReads,
      frameViews,
      sent,
    })
    /* An admin looking at a canvas must not act on it. Announcing presence
       would impersonate the owner in the room; maybePlay would have the
       demo agent perform on an untouched signup canvas; the card kick would
       start the resident agent working. All three are things the owner's
       own visit is supposed to trigger, not a support session. */
    if (silent) return
    broadcast(msg.canvasId, { type: 'presence:join', presence }, presence.clientId)
    /* the demo and the card kick are the owner's team at work — a share
       link visitor without edit rights is only looking */
    if (role !== 'edit') return
    demo.maybePlay(msg.canvasId) // first visit to a fresh signup canvas: the demo agent performs
    /* Start never-attempted cards. Failed/interrupted cards are excluded. */
    if (tasks.some((t) => t.queuedBy && !t.agentName && !t.endedAt && !actions.isOutsideCard(t))) {
      import('../agents/resident.ts').then((r) => r.onFeedback(msg.canvasId)).catch(() => {})
    }
    return
  } catch (error) {
    joining.delete(ws)
    /* its access could not be read: it tries again, as after any dropped connection */
    console.error('[room] join failed', error)
    ws.close(1011, 'join failed')
  } finally {
    reading?.stop()
    release?.()
  }
}
