import { socketText } from '../lib/socketText.ts'
import type http from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import { store } from '../canvas/store.ts'
import { roomMessageNeeds } from '../workspaces/access.ts'
import { roleAllows } from '../../shared/canvasRole.ts'
import { beginOperation, endOperation } from '../canvas/workBudget.ts'
import { clientMessageSchema } from '../../shared/roomSchemas.ts'
import type { ClientMessage } from '../../shared/types.ts'
import { forgetTokens } from '../canvas/frames/legacyFrames.ts'
import { room, connRole, connectionFor, leaveConnection } from './rooms.ts'
import { send, messagesHeld, discardMessages } from './delivery.ts'
import { broadcast } from './broadcast.ts'
import { shownPages, sendPage } from './pages.ts'
import { readSession } from '../accounts/sessions.ts'
import { joinRoom } from './join.ts'

/** sockets already logged for a malformed message: one line per visit, however many follow.
 *  Node prints `console.debug` like `console.log`, and a client with a bad cursor sends one
 *  every frame. Keyed by the socket itself because a malformed `join` arrives before it has a
 *  `conns` entry; weak, so a closed socket leaves nothing behind to clean up. */
const loggedMalformed = new WeakSet<WebSocket>()

/** A room message as `clientMessageSchema` (shared/roomSchemas.ts) takes it, or `undefined`
 *  for one that is not JSON or does not match: dropped, never acted on or relayed to peers. */
function clientMessage(ws: WebSocket, raw: WebSocket.RawData): ClientMessage | undefined {
  let data: unknown
  try {
    data = JSON.parse(socketText(raw))
  } catch {
    return undefined
  }
  const parsed = clientMessageSchema.safeParse(data)
  if (parsed.success) return parsed.data
  if (parsed.error.issues.some((issue) => issue.path[0] === 'maxEventBytes')) ws.close(1008, 'invalid maxEventBytes')
  if (!loggedMalformed.has(ws)) {
    loggedMalformed.add(ws)
    const issue = parsed.error.issues[0]
    const type: unknown = (data as { type?: unknown } | null)?.type
    const what = typeof type === 'string' ? type.slice(0, 40) : 'untyped'
    console.debug(`[room] dropped a malformed ${what} message: ${issue?.path.join('.')} ${issue?.message}`)
  }
  return undefined
}

/** What the slow-operation ledger and a stall line call a join. It is named only, not run
 *  inside the operation (`withinOperation`): a join's parsing stays unscoped work, which is
 *  logged when it goes over its budget, where a refusal would throw with nothing to catch it. */
function joinLabel(msg: Extract<ClientMessage, { type: 'join' }>): string {
  if (msg.pagesOnDemand === true) return 'room join'
  /* never `getCanvas`: it throws for a canvas the join has yet to read back into memory */
  const canvas = store.canvasIfLoaded(msg.canvasId)
  return canvas ? `room join, whole canvas of ${canvas.frames.length} frame(s)` : 'room join, whole canvas'
}

export function attachRealtime(server: http.Server): WebSocketServer {
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    perMessageDeflate: {
      /* Compress canvas HTML and send small cursor and presence messages directly. */
      threshold: 1024,
      zlibDeflateOptions: { level: 3 },
      serverNoContextTakeover: true,
      clientNoContextTakeover: true,
    },
  })
  wss.on('headers', (headers) => headers.push('Doop-Room-Limits: 1'))
  wss.on('connection', (ws, upgradeReq) => {
    /* the session cookie rides the upgrade request; resolve it once */
    const sessionPromise = readSession(upgradeReq)
    /* the join answers a failed lookup, and may come after it failed */
    sessionPromise.catch(() => {})

    ws.on('message', async (raw) => {
      /* a socket on its way out (its access gone) is not listened to */
      if (ws.readyState !== WebSocket.OPEN) return
      const msg = clientMessage(ws, raw)
      if (!msg) return
      const tracked = msg.type === 'join' ? beginOperation(joinLabel(msg), msg.canvasId) : undefined
      try {
        await onRoomMessage(msg)
      } finally {
        if (tracked) endOperation(tracked)
      }
    })

    const onRoomMessage = async (msg: ClientMessage) => {
      const conn = connectionFor(ws)

      if (msg.type === 'join') return joinRoom(ws, msg, sessionPromise)
      if (!conn) {
        if (msg.type === 'room:limits') send(ws, { type: 'room:limits', version: 1 })
        return
      }
      /* every visitor reads the pages it opens, view-as and guests included */
      if (msg.type === 'page:load') {
        if (conn.frameViews) send(ws, { type: 'page:failed', pageId: msg.pageId })
        else if (connRole(conn)) void sendPage(conn, msg.pageId)
        return
      }
      if (msg.type === 'pages:shown') {
        conn.shown = shownPages(conn.canvasId, msg.pageIds)
        return
      }
      if (conn.silent) return // view-as connections receive updates but never emit
      /* its access is being decided again: what it sends waits for nothing, it is dropped */
      if (messagesHeld(ws)) return
      const { canvasId, presence } = conn
      /* view and comment visitors share cursors and viewports; claiming a
         frame for editing or broadcasting a frame drag is editor-only */
      const role = connRole(conn)
      if (!role) {
        ws.close(4403, 'no access')
        return
      }
      if (!roleAllows(role, roomMessageNeeds(msg))) return

      switch (msg.type) {
        case 'room:limits':
          return
        case 'cursor':
          presence.cursor = { x: msg.x, y: msg.y }
          broadcast(canvasId, { type: 'cursor', clientId: presence.clientId, x: msg.x, y: msg.y }, presence.clientId)
          break
        case 'viewport':
          presence.viewport = msg.viewport
          broadcast(
            canvasId,
            { type: 'viewport', clientId: presence.clientId, viewport: msg.viewport },
            presence.clientId,
          )
          break
        case 'editing':
          presence.activeFrameId = msg.frameId
          broadcast(canvasId, { type: 'editing', clientId: presence.clientId, frameId: msg.frameId }, presence.clientId)
          break
        case 'typing':
          conn.typing = msg.frameId === null ? undefined : { frameId: msg.frameId, at: Date.now() }
          break
        case 'frame:drag':
          broadcast(
            canvasId,
            {
              type: 'frame:drag',
              clientId: presence.clientId,
              frameId: msg.frameId,
              x: msg.x,
              y: msg.y,
              width: msg.width,
              height: msg.height,
              ...(msg.rotation !== undefined ? { rotation: msg.rotation } : {}),
            },
            presence.clientId,
          )
          break
      }
    }

    ws.on('close', () => {
      discardMessages(ws)
      const conn = leaveConnection(ws)
      if (!conn) return
      if (!conn.composes && !conn.frameViews && ![...room(conn.canvasId)].some((c) => !c.composes && !c.frameViews))
        forgetTokens(conn.canvasId)
      if (conn.silent) return // never announced a join, so nothing to leave
      broadcast(conn.canvasId, { type: 'presence:leave', clientId: conn.presence.clientId })
    })
  })
  return wss
}
