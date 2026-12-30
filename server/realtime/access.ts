import { onAccessChanged } from '../canvas/canvasSharing.ts'
import { store } from '../canvas/store.ts'
import * as actions from '../canvas/actions.ts'
import { connectionsAccess } from '../workspaces/access.ts'
import { forgetPeopleAccess, readActorRevocations } from '../workspaces/accessReads.ts'
import { detached } from '../db/writes/journal.ts'
import { roleAllows } from '../../shared/canvasRole.ts'
import * as workspaces from '../workspaces/workspaces.ts'
import { tellMembers } from '../workspaces/workspaceMembers.ts'
import * as folders from '../workspaces/folders.ts'
import {
  actorTicketHolders,
  resumeActorRevocations,
  revokeActorAccess,
  revokeAllActorAccess,
} from '../canvas/actor/actorFrames.ts'
import { openRooms, connectionFor, connections } from './rooms.ts'
import { release, holdMessages, messagesHeld, discardMessages, send } from './delivery.ts'
import { broadcast } from './broadcast.ts'

/* After an access change (a share link, an invite, a workspace or folder): every connection in
   these rooms is decided again from one read of the canvases and one of the people, learns its
   new role (the editor goes read-only, or back), and anyone left with no access at all is
   disconnected rather than kept on the live feed. */
/* how many access changes each room was handed, and how many workspace-wide ones there were: a
   join that read across one reads again (`joinMark`) */
const accessChanges = new Map<string, number>()
let workspaceAccessChanges = 0

export function joinMark(canvasId: string): string {
  return `${accessChanges.get(canvasId) ?? 0}/${workspaceAccessChanges}`
}

function refreshRoomRoles(...canvasIds: string[]): Promise<void> {
  const ids = new Set(canvasIds)
  for (const id of ids) accessChanges.set(id, (accessChanges.get(id) ?? 0) + 1)
  /* until each connection is decided again it is sent nothing: what the room sends meanwhile
     waits, and goes to it only if it may still see it */
  /* numbered now, before anything awaits: an older re-check still on its way leaves these
     connections to this one */
  const seq = ++rechecks
  for (const conn of connections())
    if (ids.has(conn.canvasId)) {
      conn.recheck = seq
      holdMessages(conn.ws)
    }
  return recheckConnections(canvasIds, seq).catch((error: unknown) => {
    /* a role must not outlive a change it could not read: the connections rejoin, and their join
       reads their access again */
    console.error('[access] room re-check failed; its connections rejoin', error)
    for (const conn of connections()) if (ids.has(conn.canvasId)) conn.ws.close(1011, 'access re-check failed')
  })
}

/* A change made in the database itself has nobody to announce it: every 30 s every open room and
   every actor ticket is decided again from one read of their canvases and one of their people.
   A connection hears only a role that changed; an actor canvas where anyone's role changed closes
   its sockets, which reconnect with their new role. */
const ACCESS_RECHECK_MS = 30_000

export async function recheckOpenAccess() {
  /* what this finds is what every request reads from now on: the people's cached access goes too,
     so a reconnect or a ticket asked for after a socket is closed reads the database */
  forgetPeopleAccess()
  const seq = ++rechecks
  for (const conn of connections()) conn.recheck = seq
  try {
    await recheckConnections([...openRooms()], seq, { quiet: true })
  } catch (error) {
    /* a connection an access change paused (`refreshRoomRoles`) is this check's to let through
       since it took its number: one it could not decide rejoins, and its join reads its access,
       rather than waiting, unheard, for a later check */
    for (const conn of connections())
      if (conn.recheck === seq && messagesHeld(conn.ws)) conn.ws.close(1011, 'access re-check failed')
    throw error
  }
  revokeActorAccess(...(await changedActorRoles()))
}

/* A ticket outlives its room. Compare every role issued, without opening any canvas. */
async function changedActorRoles() {
  const tickets = actorTicketHolders()
  const decided = await connectionsAccess(tickets)
  return new Set(tickets.filter((ticket, i) => decided[i]!.role !== ticket.role).map((t) => t.canvasId))
}

/* each re-check numbered as it starts: one that finishes after a newer one began for the same
   connection read an older state, and leaves the connection to the newer one */
let rechecks = 0

async function recheckConnections(canvasIds: readonly string[], seq: number, { quiet = false } = {}) {
  /* the change's own writes are queued by the time this reads */
  await new Promise((resolve) => setImmediate(resolve))
  const ids = new Set(canvasIds)
  /* a connection that joined meanwhile read its access after the change (its join checks) */
  const open = [...connections()].filter((conn) => ids.has(conn.canvasId) && conn.recheck === seq)
  const checked = open.flatMap((conn) => {
    const canvas = store.getCanvas(conn.canvasId)
    if (!canvas) discardMessages(conn.ws)
    return canvas ? [{ conn, canvasId: canvas.id, userId: conn.userId }] : []
  })
  const decided = await connectionsAccess(checked)
  checked.forEach(({ conn }, i) => {
    const { role, approver } = decided[i]!
    if (connectionFor(conn.ws) !== conn || conn.recheck !== seq) return
    if (!role) {
      /* held until the socket is gone (its close handler lets go), so nothing reaches it meanwhile */
      conn.ws.close(4403, 'no access')
      return
    }
    const unchanged = conn.role === role && conn.approver === (approver && !conn.silent)
    conn.role = role
    conn.approver = approver && !conn.silent
    release(conn.ws)
    if (quiet && unchanged) return
    send(conn.ws, { type: 'role', role, approver: conn.approver })
    /* the room now drops this visitor's editing messages, including the ones that would clear
       their badge and close their text field, so clear both for them */
    if (roleAllows(role, 'edit')) return
    conn.typing = undefined
    if (conn.presence.activeFrameId) {
      conn.presence.activeFrameId = null
      broadcast(
        conn.canvasId,
        { type: 'editing', clientId: conn.presence.clientId, frameId: null },
        conn.presence.clientId,
      )
    }
  })
}

/* A canvas went private because its workspace keeps canvases to the team:
   open tabs drop the link level and the gallery listing they show, and link
   visitors lose the room. */
export function sharingClosed(canvasId: string): Promise<void> {
  broadcast(canvasId, { type: 'canvas:sharing-closed' })
  return refreshRoomRoles(canvasId)
}

/** Connects the rooms to the changes that decide what they show. Its listeners hear of a change once
 *  it is stored, and tell it at once, `detached` from the operation that stored it: a message sent as
 *  part of that one is dropped when it fails later. */
export function startAccessChecks(): void {
  resumeActorRevocations()
  /* a canvas's owner, link, workspace, folder or invites changed (server/canvas/canvasSharing.ts): its room is
     decided again, and only then hears its new team, so a connection that lost access never does */
  onAccessChanged((canvasId, teamChanged) => {
    detached(() =>
      refreshRoomRoles(canvasId).then(() => (teamChanged ? actions.announceTeam(canvasId) : undefined)),
    ).catch((error: unknown) => console.error('[access] a room could not be told its new team', canvasId, error))
  })

  setInterval(
    () => void recheckOpenAccess().catch((error: unknown) => console.error('[access] re-check failed', error)),
    ACCESS_RECHECK_MS,
  ).unref()

  workspaces.onCanvasSharingClosed(sharingClosed)
  workspaces.onFrameStatusesChanged((workspaceId) => {
    detached(() => actions.broadcastFrameStatuses(workspaceId)).catch((error: unknown) =>
      console.error('[access] open canvases could not be told', workspaceId, error),
    )
  })

  /* Who may see what inside a workspace changed (a folder's sharing, a group, a
     member's role or departure, its approval setting): every open room hears each
     connection's role (all of them, in one read: the database may have moved a canvas
     into the workspace that the server's copy still files elsewhere), the workspace's
     actor sockets reconnect with theirs, and the members' dashboards refetch. */
  folders.onAccessChanged((workspaceId) => {
    /* a join still reading its access may be into a canvas of this workspace: it reads again */
    workspaceAccessChanges++
    void refreshRoomRoles(...openRooms())
    /* The rows cover sockets from before boot. Checking tickets also catches a canvas moved
       out of the workspace behind our back, without waking unrelated actors. */
    Promise.all([readActorRevocations({ workspaceId }), changedActorRoles()]).then(
      ([rows, changed]) => {
        for (const { id } of rows) changed.delete(id)
        revokeActorAccess(...rows, ...changed)
      },
      /* not knowing which canvases the workspace holds, every actor canvas's sockets close */
      (error: unknown) => {
        console.error('[access] could not determine which actor sockets to close', workspaceId, error)
        revokeAllActorAccess()
      },
    )
    void tellMembers(workspaceId)
  })
}
