import type { ActorEditPatch, EditAnswer, EditError, EditedFrame, FrameCommand, FramesEvent } from '../../actors/actor'
import { ACTOR_EDIT_FIELDS, onlyFields } from '../../shared/actorEdits'
import type { RouteAnswer } from '../../shared/api'
import type { CanvasRole } from '../../shared/canvasRole'
import type { Frame } from '../../shared/types'
import { urlOf } from './apiUrl'
import { getIdentity, tabId } from './identity'

/**
 * canvas-actors: on a canvas whose frames live in its actor (one made by
 * an owner with the canvas-actors flag), frame edits go straight to the actor.
 * Nothing here runs on any other canvas.
 *
 * The actor writes the canvas: it runs the edit as the command the app API's save
 * runs and answers this browser with the frame as it committed it; the server
 * files it after the commit, and the room carries it to everyone. A
 * version-checked save goes to the actor too, and one the frame has moved past is
 * refused as the app API refuses it (`EditConflict`).
 *
 * Every edit carries one request id from first try to last. An edit whose answer
 * did not come (a timeout, a closed socket) may have been committed: it is sent
 * again under the same id, on a fresh socket, and then through the app API with
 * that id, again after `Retry-After` while the server answers 503 (src/lib/api.ts
 * `sendUnderRequestId`). The actor keeps the edits it committed by id, so a retry of
 * one is answered as committed and never written twice.
 */

/** Whether an edit can go to the actor: any of the fields it runs an edit with, version-checked
 *  or not; page moves and sign-off never. */
export function actorTakes(patch: Partial<Frame>): patch is Partial<Frame> & ActorEditPatch {
  return onlyFields(patch, ACTOR_EDIT_FIELDS)
}

/** The actor refused a version-checked edit: the frame moved past the version it was made
 *  against. `frame` is the frame as it now stands, as the app API's 409 carries it. */
export class EditConflict extends Error {
  readonly frame: EditedFrame | undefined

  constructor(frame: EditedFrame | undefined) {
    super('The frame changed while you were editing. Please try again.')
    this.frame = frame

    this.name = 'EditConflict'
  }
}

/** The edit's answer never came: the actor may or may not have committed it. */
class EditUnanswered extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EditUnanswered'
  }
}

/** Send one frame's edit to the canvas's actor. Resolves with the frame once
 *  the actor has committed it; one frame's edits go one at a time, in order.
 *  Unanswered, it is sent again under its request id on a fresh socket; when
 *  the actor cannot take it, or still does not answer, `fallback` saves it (the
 *  app API) with that request id, in the same turn, so a later edit can never
 *  land before it and be overwritten. A conflict is no failure to fall back
 *  from: it rejects with `EditConflict`. The frame resolved with lacks its HTML
 *  only when the actor could not read it back.
 *
 *  `against` says which version of the frame it is only made on, if any. It is
 *  asked as the edit goes out, which can be long after it was made, and once:
 *  under its id it has to stay the same edit. */
export function editOnActor(
  canvasId: string,
  frameId: string,
  patch: ActorEditPatch,
  fallback: (error: unknown, requestId: string, ifUpdatedAt?: number) => Promise<Frame>,
  against: () => number | undefined,
): Promise<Edited> {
  const requestId = crypto.randomUUID()
  noteOwnRequest(requestId)
  let sent: { ifUpdatedAt?: number } | undefined
  const version = () => (sent ??= { ifUpdatedAt: against() }).ifUpdatedAt
  const attempt = () => send(canvasId, frameId, patch, requestId, version)
  const previous = queues.get(frameId) ?? Promise.resolve()
  const edit = previous
    .catch(() => {})
    .then(attempt)
    /* unanswered: once more, under the same id, on a fresh socket (the actor keeps edits by id) */
    .catch((error: unknown) => (error instanceof EditUnanswered ? attempt() : Promise.reject(error)))
    .catch((error: unknown) =>
      error instanceof EditConflict ? Promise.reject(error) : fallback(error, requestId, version()),
    )
  queues.set(frameId, edit)
  void edit
    .finally(() => {
      if (queues.get(frameId) === edit) queues.delete(frameId)
    })
    .catch(() => {})
  return edit
}

/** The request ids of this tab's own edits, newest last and bounded: the actor's event for one
 *  is this tab's (src/lib/actorReads.ts), whatever tab of the same browser shares its clientId. */
const ownRequests = new Set<string>()
const OWN_REQUESTS_KEPT = 1000

function noteOwnRequest(requestId: string) {
  ownRequests.add(requestId)
  if (ownRequests.size > OWN_REQUESTS_KEPT) ownRequests.delete(ownRequests.values().next().value!)
}

/** Whether a committed edit is one this tab sent, by its request id. */
export function isOwnEdit(requestId: string): boolean {
  return ownRequests.has(requestId)
}

/** A socket on this canvas's actor from a fresh ticket (`purpose` steers what the server loads:
 *  the frame an edit is about to change, or nothing for a socket that only reads), with the role the
 *  ticket was given; shared by the edits here and the reads (src/lib/actorReads.ts). */
export async function openActorSocket(
  canvasId: string,
  purpose: { frameId: string } | { read: '1' },
  signal: AbortSignal,
): Promise<{ socket: WebSocket; role: CanvasRole }> {
  const query = { clientId: getIdentity().clientId, tab: tabId, ...purpose }
  const response = await fetch(urlOf('GET /api/canvases/:id/actor', { id: canvasId, query }), { signal })
  if (!response.ok) throw new Error(`Canvas actor unavailable (${response.status})`)
  const { websocketUrl, role } = (await response.json()) as RouteAnswer<'GET /api/canvases/:id/actor'>
  signal.throwIfAborted()
  const socket = new WebSocket(websocketUrl)
  signal.addEventListener('abort', () => socket.close(), { once: true })
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
    socket.onerror = () => reject(new Error('Could not reach the canvas'))
    signal.addEventListener('abort', () => reject(new Error('The canvas connection closed')), { once: true })
  })
  return { socket, role }
}

/** A frame as an edit left it; its HTML missing only when the actor could not read it back. */
export type Edited = EditedFrame

/** Close the connection (tests). */
export function resetActorConnection() {
  if (connection) drop(connection, new EditUnanswered('The canvas connection closed'))
}

type Connection = {
  canvasId: string
  socket: Promise<WebSocket>
  /** edits sent on this connection: only its own failure fails them */
  pending: Map<string, Pending>
  /** stops the ticket request, the socket and the wait for it to open */
  abort: AbortController
}
type Pending = { resolve: (frame: Edited) => void; reject: (error: Error) => void }
type Received =
  | { type: 'state_update'; changes: { committed?: FramesEvent | null } }
  | EditError
  | EditAnswer
  | { type: string }

/** from asking for a ticket to the actor confirming the edit; after that it is sent again */
const DEADLINE_MS = 10_000
let connection: Connection | undefined
const queues = new Map<string, Promise<Edited>>()

function send(
  canvasId: string,
  frameId: string,
  patch: ActorEditPatch,
  requestId: string,
  version: () => number | undefined,
): Promise<Edited> {
  const current = connect(canvasId, frameId)
  return new Promise((resolve, reject) => {
    /* a connection that cannot confirm in time is dropped, so the next try opens a fresh one */
    const timer = setTimeout(
      () => drop(current, new EditUnanswered('The canvas did not confirm the edit in time')),
      DEADLINE_MS,
    )
    current.pending.set(requestId, {
      resolve: (frame) => {
        clearTimeout(timer)
        resolve(frame)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
    current.socket.then(
      (socket) => {
        if (!current.pending.has(requestId)) return
        const command: FrameCommand = { type: 'edit', frameId, patch, requestId, ifUpdatedAt: version() }
        socket.send(JSON.stringify(command))
      },
      /* never sent: nothing to retry on the actor, the app API saves it */
      (error: unknown) =>
        settle(current, requestId)?.reject(error instanceof Error ? error : new Error('Could not reach the canvas')),
    )
  })
}

/** The connection to this canvas's actor, opened on the first edit (its frame
 *  rides the ticket request, so the server reads that frame's page). */
function connect(canvasId: string, frameId: string): Connection {
  if (connection?.canvasId === canvasId) return connection
  if (connection) drop(connection, new EditUnanswered('The canvas changed'))
  const abort = new AbortController()
  const current: Connection = { canvasId, pending: new Map(), abort, socket: open(canvasId, frameId, abort.signal) }
  current.socket.then(
    (socket) => {
      socket.onmessage = ({ data }) => receive(current, JSON.parse(String(data)) as Received)
      socket.onclose = () => drop(current, new EditUnanswered('The canvas connection closed'))
    },
    () => drop(current, new Error('Could not reach the canvas')),
  )
  connection = current
  return current
}

async function open(canvasId: string, frameId: string, signal: AbortSignal): Promise<WebSocket> {
  const { socket } = await openActorSocket(canvasId, { frameId }, signal)
  return socket
}

/** Close a connection and fail the edits waiting on it: sent and unanswered (`EditUnanswered`),
 *  they are tried again under their ids; never sent, the app API saves them. */
function drop(current: Connection, error: Error) {
  if (connection === current) connection = undefined
  current.abort.abort()
  for (const requestId of [...current.pending.keys()]) settle(current, requestId)?.reject(error)
}

function receive(current: Connection, message: Received) {
  if (message.type === 'error') {
    const refused = message as EditError
    const error = refused.code === 'conflict' ? new EditConflict(refused.frame) : new Error(refused.message)
    settle(current, refused.requestId)?.reject(error)
    return
  }
  if (message.type === 'edited') {
    const { requestId, frame } = message as EditAnswer
    const request = settle(current, requestId)
    /* committed, but the frame is gone since: the app API answers that as it would */
    if (frame) request?.resolve(frame)
    else request?.reject(new Error('The edited frame is gone'))
    return
  }
}

function settle(current: Connection, requestId: string): Pending | undefined {
  const request = current.pending.get(requestId)
  current.pending.delete(requestId)
  return request
}
