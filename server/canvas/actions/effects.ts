import { nanoid } from 'nanoid'
import {
  afterCommit,
  atCommitOn,
  atomic,
  detached,
  recordUndo,
  stand,
  storeRow,
  unattended,
} from '../../db/writes/journal.ts'
import { mustSave } from '../../db/writes/notSaved.ts'
import * as persist from '../../db/persist.ts'
import {
  colorFor,
  type Actor,
  type ActivityItem,
  type AgentTask,
  type DesignDecision,
  type Frame,
  type ServerMessage,
} from '../../../shared/types.ts'
import { emitCanvasEvent, type CanvasEvent } from '../events.ts'
import { frameAsItStands } from '../frames/frameHtml.ts'
import { rememberFields } from '../ownChange.ts'

type Broadcast = (canvasId: string, msg: ServerMessage, excludeClientId?: string) => void
type AgentTouch = (
  canvasId: string,
  agent: Pick<Actor, 'name' | 'owner' | 'brand' | 'agentKey'>,
  frameId?: string | null,
  status?: string | null,
) => void

let send: Broadcast = () => {}
/* the canvases with a room open (server/realtime/rooms.ts): a notice for many canvases goes to those only */
export let openRooms: () => Iterable<string> = () => []
/* presence is a heartbeat, not a write: it is never queued, so a tool call that takes long
   shows its agent alive from its first moment */
export let agentTouch: AgentTouch = () => {}

export function wire(b: Broadcast, t: AgentTouch, rooms: () => Iterable<string> = () => []) {
  send = b
  agentTouch = t
  openRooms = rooms
}

let purgeThumb: (frameId: string) => void = () => {}

export function purgeThumbsThrough(purge: typeof purgeThumb) {
  purgeThumb = purge
}

/** A frame's stored thumbnail (server/render/thumbs.ts) goes once the change to the frame is stored. */
export const dropThumb = (frameId: string) => afterCommit(() => purgeThumb(frameId))

/* Effects leave the process after commit, once its rows are stored. A refused write drops them
   and restores in-memory state through the undo helpers below. Agent heartbeats
   go out immediately so long tool calls keep their presence alive. */
export const broadcast: Broadcast = (canvasId, msg, excludeClientId) =>
  atCommitOn(canvasId, () => {
    const said = asItStands(msg)
    return () => (excludeClientId === undefined ? send(canvasId, said) : send(canvasId, said, excludeClientId))
  })

/** A message or an event as it stands: the records in it are changed again while it waits, by
 *  operations that may yet be undone. */
function asItStands<T extends ServerMessage | CanvasEvent>(told: T): T {
  if (!('frame' in told)) return structuredClone(told)
  const { frame, ...rest } = told as T & { frame?: Frame }
  return { ...structuredClone(rest), frame: frame && frameAsItStands(frame) } as T
}

/** The database writes of the action modules: rows the operation stores as they stand at its
 *  commit, and a frame's version, written in the background after it. */
export const stored = {
  saveTask: (canvasId: string, task: AgentTask) => storeRow(canvasId, (rows) => persist.saveTask(rows, canvasId, task)),
  saveActivity: (canvasId: string, item: ActivityItem) =>
    storeRow(canvasId, (rows) => persist.saveActivity(rows, canvasId, item)),
  saveDecision: (canvasId: string, decision: DesignDecision) =>
    storeRow(canvasId, (rows) => persist.saveDecision(rows, canvasId, decision)),
  saveGuidelineVersion: (canvasId: string, name: string, markdown: string, by: string, at: number) =>
    storeRow(canvasId, (rows) => persist.saveGuidelineVersion(rows, canvasId, name, markdown, by, at)),
  saveFrameVersion: (...args: Parameters<typeof persist.saveFrameVersion>) =>
    afterCommit(() => persist.saveFrameVersion(...args)),
}

/** Store a change of records that are not in memory at once, and tell the room. What else the operation stores (its line
 *  of activity, a decision) goes after it, and no longer undoes it. Answers the records as they are now. */
export async function storeNow<T extends { canvasId: string }>(
  where: string,
  write: () => Promise<T[]>,
  message: (record: T) => ServerMessage,
): Promise<T[]> {
  stand()
  const changed = await mustSave(where, write())
  detached(() => {
    for (const record of changed) broadcast(record.canvasId, message(record))
  })
  return changed
}

export const emitEvent: typeof emitCanvasEvent = (canvasId, event) =>
  atCommitOn(canvasId, () => {
    const said = asItStands(event)
    return () => emitCanvasEvent(canvasId, said)
  })

/** Work for the resident agents (a card, feedback, an @mention) is in: they hear once it is
 *  committed, and start from nothing, never inside the request that queued it. Dynamic
 *  import: resident depends on this module. No-op without an API key. */
export function kickResident(canvasId: string, what: 'onFeedback' | 'onCardStopped' = 'onFeedback') {
  afterCommit(() =>
    detached(() => {
      import('../../agents/resident.ts').then((r) => r[what](canvasId)).catch(() => {})
    }),
  )
}

/* What changes memory below records the way back first: that refuses an operation that was undone
   from outside (server/db/writes/journal.ts) before anything changes. Some of it is of no row (a stream, a
   reveal), and is changed by timers too, with no operation around them. */

/** A record in memory (a task) is about to be changed in place: what is changed goes back if the
 *  operation is undone. The object stays the same one, since runs hold on to the cards they claimed. */
export function edit<T extends object>(record: T): T {
  recordUndo(rememberFields(record))
  return record
}

/** Put a new record at the head of a canvas's log, newest first, capped. */
export function prepend<T>(log: Map<string, T[]>, canvasId: string, record: T, cap = 100) {
  const had = log.has(canvasId)
  const list = log.get(canvasId) ?? []
  let dropped: T[] = []
  recordUndo(() => {
    const at = list.indexOf(record)
    if (at !== -1) list.splice(at, 1)
    list.push(...dropped)
    if (!had && !list.length && log.get(canvasId) === list) log.delete(canvasId)
  })
  list.unshift(record)
  if (list.length > cap) dropped = list.splice(cap)
  log.set(canvasId, list)
}

/** `map.set`, with the way back. */
export function setKey<K, V>(map: Map<K, V>, key: K, value: V) {
  const had = map.has(key)
  const before = map.get(key)
  recordUndo(() => {
    if (map.get(key) !== value) return
    if (had) map.set(key, before as V)
    else map.delete(key)
  })
  map.set(key, value)
}

/** `map.delete`, with the way back. */
export function dropKey<K, V>(map: Map<K, V>, key: K) {
  if (!map.has(key)) return
  const before = map.get(key) as V
  recordUndo(() => {
    if (!map.has(key)) map.set(key, before)
  })
  map.delete(key)
}

/** One line of a canvas's activity: stored, and then sent to its room, when the operation commits.
 *  Nothing keeps it in memory: what is shown later is read back (`persist.readActivity`). */
export const logActivity = atomic(function logActivity(
  canvasId: string,
  actor: Actor,
  message: string,
  frameId?: string,
) {
  const item: ActivityItem = {
    id: nanoid(8),
    actorName: actor.name,
    actorKind: actor.kind,
    actorColor: actor.color,
    message,
    frameId,
    at: Date.now(),
  }
  stored.saveActivity(canvasId, item)
  broadcast(canvasId, { type: 'activity', item })
})

export function resolveActor(
  raw:
    | (Partial<Pick<Actor, 'name' | 'clientId' | 'tab' | 'owner' | 'brand' | 'agentKey'>> & { kind?: string })
    | undefined,
): Actor {
  const kind = raw?.kind === 'agent' ? 'agent' : raw?.kind === 'user' ? 'user' : 'agent'
  const name = raw?.name?.trim() || (kind === 'agent' ? 'AI Agent' : 'Anonymous')
  return {
    name,
    kind,
    color: colorFor(name),
    clientId: raw?.clientId,
    ...(raw?.tab ? { tab: raw.tab } : {}),
    owner: raw?.owner,
    brand: raw?.brand,
    ...(kind === 'agent' && raw?.agentKey ? { agentKey: raw.agentKey } : {}),
  }
}

export function touch(canvasId: string, actor: Actor, frameId?: string | null) {
  if (actor.kind === 'agent') agentTouch(canvasId, actor, frameId)
}

/** Refresh an agent's presence without changing its frame or status. A model
 *  turn can stay silent longer than the presence TTL, and expiry fails the
 *  run's claimed cards as "disconnected" — resident runs beat this on a timer
 *  for as long as they are actually alive. */
export function heartbeatAgent(canvasId: string, actor: Actor) {
  touch(canvasId, actor)
}

/** Surface an agent's closing summary in the activity feed. */
export async function agentSummary(canvasId: string, actor: Actor, text: string) {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return
  const line = `finished: “${clean.length > 220 ? clean.slice(0, 217) + '…' : clean}”`
  await unattended(async () => logActivity(canvasId, actor, line))
}
