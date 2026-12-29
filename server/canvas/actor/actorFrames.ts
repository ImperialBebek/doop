import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { actors, type SocketGrant } from './actorClient.ts'
import { env } from '../../env.ts'
import { storedCopy, type StoredCopies } from '../frames/frameCopies.ts'
import { frameMeta, unloadHtml } from '../frames/frameHtml.ts'
import { CANVAS_ACTORS, featureFlags } from '../../accounts/featureFlags.ts'
import { chunksBySize } from '../../lib/chunks.ts'
import type {
  CommittedWrite,
  ActorFrame,
  ActorSeed,
  FrameEntry,
  FramesEvent,
  FramesIndex,
  SeedResult,
  SocketMetadata,
} from '../../../actors/actor.ts'
import type { Actor, Canvas, Frame } from '../../../shared/types.ts'
import type { CanvasRole } from '../../../shared/canvasRole.ts'
import { readActorRevocations, revokeActorVisits } from '../../workspaces/accessReads.ts'
import { confirmActorRevocation } from '../../db/writes/canvasRow.ts'
import { seedContent } from './actorContent.ts'
import { actorCanvasIds, isActorCanvas, setActorCanvas } from './actorCanvasRegistry.ts'
import { appliedRevision, noteAppliedBaseline } from './actorWriters.ts'

/**
 * Canvases on canvas actors: the ones made by an owner with the canvas-actors feature
 * flag. Everything here runs for those canvases only; every other canvas never reaches this file.
 *
 * Such a canvas is written by its actor alone, a new one once its actor is seeded
 * (server/canvas/actor/actorCanvases.ts). The server keeps a copy of its loaded pages in
 * memory like any other canvas, read from the actor (`openActorCanvas`, `readActorFrames`) and
 * kept current by what the actor committed, which this file's socket hands to the feeder
 * (server/canvas/actor/actorHost.ts). Pages, history, activity and the room stay in Postgres and the server.
 * This file also hands out the sockets browsers write to the actor with, revokes them when
 * access changes, seeds a copy's actor and destroys a deleted canvas's actor.
 */

export { isActorCanvas, setActorCanvas }

/** The canvas of a frame kept on an actor, or undefined for any other frame. */
export function actorCanvasOf(frameId: string): string | undefined {
  return frameCanvas.get(frameId)
}

/** canvas-actors: the feeder of an actor canvas made a frame there (or took one away): its
 *  writes and deletions route to that canvas's actor like any other frame's. */
export function noteActorFrame(frameId: string, canvasId: string | null) {
  if (canvasId) frameCanvas.set(frameId, canvasId)
  else frameCanvas.delete(frameId)
}

/** A frame of a canvas on an actor (deletions name only the frame). */
export function isActorFrame(frameId: string): boolean {
  return frameCanvas.has(frameId)
}

/** Decide, at creation, whether a new canvas keeps its frames on an actor;
 *  marks it and returns true if so. The caller follows it (`followActorCanvas`)
 *  once the canvas is there to stay. */
export function placeCanvas(canvas: Canvas): boolean {
  if (!env.DURABLE_ACTORS_CONTROL_PLANE_URL || !featureFlags.has(canvas.ownerId, CANVAS_ACTORS)) return false
  canvas.frameStore = 'actor'
  return true
}

/** Start keeping a placed canvas's frames on its actor, and follow it: a new
 *  canvas is loaded from the start. */
export function followActorCanvas(canvasId: string) {
  setActorCanvas(canvasId, true)
  follow(canvasId)
}

/** As canvases are read into memory, before the store takes them: note which keep
 *  their frames on actors, and their frames (from the Postgres rows, without HTML) as
 *  the actors'. No actor is asked anything: a canvas's actor is read and followed
 *  only while the canvas is loaded (`openActorCanvas`). */
export function noteActorCanvases(canvases: readonly Canvas[]) {
  for (const canvas of canvases) {
    if (canvas.frameStore !== 'actor') continue
    setActorCanvas(canvas.id, true)
    for (const frame of canvas.frames) frameCanvas.set(frame.id, canvas.id)
  }
}

/** What opening an actor canvas read: the frames read (unloaded for a metadata join), and the ids of
 *  every frame the actor holds (read or not). */
export type ActorOpen = { frames: Frame[]; held: string[] }

/** The first page load of a canvas on an actor (store.loadPages): which
 *  frames the actor holds, the ones `wants` asks for whole (HTML included), and the actor
 *  followed from now on for what it commits, until `closeActorCanvas`. Read as an index, then the wanted frames in
 *  batches of bounded size: one answer carrying every frame whole stopped
 *  coming back once a canvas held tens of megabytes. Rejects when the actor
 *  does not answer, so a caller gets an error rather than an empty canvas. */
export async function openActorCanvas(
  canvasId: string,
  wants: (entry: FrameEntry) => boolean,
  metadataOnly = false,
): Promise<ActorOpen> {
  const opened = !followed.has(canvasId)
  const state = followed.get(canvasId) ?? track(canvasId)
  let read: CanvasRead
  try {
    read = await readCanvas(canvasId, state, wants, metadataOnly)
  } catch (error) {
    if (opened) stop(state)
    throw error
  }
  if (state.stopped) throw new Error(`canvas ${canvasId} was closed while it loaded`)
  /* a frame read after the index may be newer than its revision: the feeder skips what memory has */
  state.revision = Math.max(state.revision, read.revision)
  /* its memory now holds what the actor held at this revision */
  if (opened) noteAppliedBaseline(canvasId, read.revision)
  for (const id of read.held) frameCanvas.set(id, canvasId)
  if (!state.socket && !state.retry) void connect(state)
  return { frames: read.frames.map(toFrame), held: read.held }
}

/** A later page load of a canvas whose actor is open: these frames whole, in bounded batches.
 *  Rejects unless every one was read (a frame the actor no longer holds is left out of the
 *  answer). A commit made while the read was on its way is the feeder's (server/canvas/actor/actorHost.ts). */
export async function readActorFrames(canvasId: string, ids: readonly string[]): Promise<Frame[]> {
  const state = followed.get(canvasId)
  if (!state) throw new Error(`canvas ${canvasId} is not open`)
  const entries = ids.map((id) => ({ id, updatedAt: 0, htmlLength: htmlLengths.get(id) ?? UNKNOWN_LENGTH }))
  const read = await readInBatches(
    entries,
    (batch) => readFrames(state, batch),
    () => state.stopped,
  )
  if (read.failed.length) throw read.error ?? new Error(`canvas ${canvasId} was closed while it loaded`)
  return read.frames.map((frame) => {
    htmlLengths.set(frame.id, frame.html.length)
    frameCanvas.set(frame.id, canvasId)
    return toFrame(frame)
  })
}

/** These frames whole from the actor, in one `frames` call. */
function readFrames(state: Followed, ids: string[]): Promise<ActorFrame[]> {
  return withTimeout(stub(state.canvasId).frames(ids), LOAD_TIMEOUT_MS)
}

/** The canvas has no page in memory any more: stop following its actor. Its frames are still known as
 *  the actor's, and the next `openActorCanvas` reads them again. */
export function closeActorCanvas(canvasId: string) {
  const state = followed.get(canvasId)
  if (state) stop(state)
}

function stop(state: Followed) {
  state.stopped = true
  clearTimeout(state.retry)
  state.retry = undefined
  state.socket?.close()
  if (followed.get(state.canvasId) === state) followed.delete(state.canvasId)
}

/** A copied canvas into its fresh actor: its frames, components, tokens and themes, in parts
 *  small enough for the actor's request limit (`CanvasActor.seed`), the last part committing
 *  revision 1. Refused when the actor already holds something, and then nothing was
 *  written; a later part refused (the actor written meanwhile) rejects. `stored` is the text of
 *  the frames memory does not hold. */
export async function seedActorCanvas(
  canvas: Canvas,
  stored: StoredCopies = new Map(),
  limit = BATCH_BYTES,
): Promise<SeedResult> {
  const { components, revisions, tokens, settings } = seedContent(canvas)
  /* each thing its own piece, sized as it is sent: only one thing larger than the limit goes over it, alone */
  type Piece = Omit<ActorSeed, 'settings'>
  const none: Piece = { frames: [], components: [], revisions: [], tokens: [] }
  const pieces: Piece[] = [
    ...canvas.frames.map((frame) => ({
      ...none,
      frames: [toActorFrame({ ...frameMeta(frame), html: storedCopy(frame, stored).html })],
    })),
    ...components.map((component) => ({ ...none, components: [component] })),
    ...revisions.map((revision) => ({ ...none, revisions: [revision] })),
    ...tokens.map((token) => ({ ...none, tokens: [token] })),
  ]
  const chunked = chunksBySize(pieces, (piece) => piece.frames[0]?.html.length ?? JSON.stringify(piece).length, limit)
  /* an empty canvas is one empty part */
  const parts = chunked.length ? chunked : [[]]
  const seedId = randomUUID()
  let seeded: SeedResult | undefined
  for (const [at, part] of parts.entries()) {
    const done = at === parts.length - 1
    const seed: ActorSeed = {
      frames: part.flatMap((piece) => piece.frames),
      components: part.flatMap((piece) => piece.components),
      revisions: part.flatMap((piece) => piece.revisions),
      tokens: part.flatMap((piece) => piece.tokens),
      /* the token themes: a few names, with the last part */
      settings: done ? settings : {},
    }
    seeded = await stub(canvas.id).seed(seed, { seedId, done })
    if (seeded.refused && at > 0) throw new Error(`canvas ${canvas.id}'s actor refused a part of its seed`)
    if (seeded.refused) return seeded
  }
  for (const frame of canvas.frames) frameCanvas.set(frame.id, canvas.id)
  return seeded!
}

/** The canvas was deleted: its actor drops every frame and closes its sockets. Retried until the actor confirms, then
 *  `confirmed` runs; the caller keeps a durable note until then, so a restart retries too
 *  (`resumeActorCleanups`). Returns the IDs of the frames it held. */
export function destroyActorCanvas(canvasId: string, confirmed: () => void = () => {}): string[] {
  const state = followed.get(canvasId)
  if (state) stop(state)
  setActorCanvas(canvasId, false)
  /* a revocation still retrying stops: the actor is going */
  revocations.delete(canvasId)
  const frameIds: string[] = []
  for (const [frameId, owner] of frameCanvas) {
    if (owner !== canvasId) continue
    frameIds.push(frameId)
    frameCanvas.delete(frameId)
  }
  destroy(canvasId, confirmed, 0)
  return frameIds
}

/** Deletions a restart interrupted (the durable notes `destroyActorCanvas`'s callers keep). */
export function resumeActorCleanups(canvasIds: readonly string[], confirmed: (canvasId: string) => void) {
  for (const canvasId of canvasIds) destroy(canvasId, () => confirmed(canvasId), 0)
}

function destroy(canvasId: string, confirmed: () => void, attempts: number) {
  stub(canvasId)
    .destroy()
    .then(confirmed, (error: unknown) => {
      console.error('[canvas actors] destroy failed; retrying', canvasId, error)
      setTimeout(() => destroy(canvasId, confirmed, attempts + 1), Math.min(MAX_RETRY_MS, 500 * 2 ** (attempts + 1)))
    })
}

/** A ticket for this canvas's actor went to this person, at this role (GET /api/canvases/:id/actor). */
export function noteActorTicket(userId: string, canvasId: string, role: CanvasRole) {
  let canvases = ticketsBy.get(userId)
  if (!canvases) ticketsBy.set(userId, (canvases = new Map()))
  /* every role a ticket was given since the canvas's sockets last closed: an older socket may
     still hold one a newer ticket no longer gives */
  let roles = canvases.get(canvasId)
  if (!roles) canvases.set(canvasId, (roles = new Set()))
  roles.add(role)
}

/** Who holds a ticket (and so may hold a socket) on which actor canvas, at each role one was
 *  given: what the access re-check compares with the database. */
export function actorTicketHolders(): { userId: string; canvasId: string; role: CanvasRole }[] {
  return [...ticketsBy].flatMap(([userId, canvases]) =>
    [...canvases].flatMap(([canvasId, roles]) => [...roles].map((role) => ({ userId, canvasId, role }))),
  )
}

/** A socket can survive the app server that issued its ticket. */
export function resumeActorRevocations() {
  if (env.DURABLE_ACTORS_CONTROL_PLANE_URL) revokeFromRows('pending', 0)
}

/** An account was banned or deleted. Its durable memberships, recorded link
 *  visits and in-memory tickets can each cover different actor canvases. */
export async function revokeUserActorAccess(userId: string, reachable: readonly string[]) {
  const known = new Set([...reachable, ...(ticketsBy.get(userId)?.keys() ?? [])])
  const visits = await revokeActorVisits(userId).catch((error: unknown) => {
    console.error('[canvas actors] could not read visitor grants, retrying', error)
    setTimeout(() => void revokeUserActorAccess(userId, []), MAX_RETRY_MS).unref()
    return []
  })
  for (const { id } of visits) known.delete(id)
  revokeActorAccess(...known, ...visits)
}

export async function readActorStreams(canvasId: string, ids: readonly string[]) {
  return withTimeout(stub(canvasId).frameStreams([...ids]), LOAD_TIMEOUT_MS)
}

/** A bounded standalone view read. Use the actor's own sizes and
 * metadata, without starting the feeder or reconciling unrelated rows. */
export async function readActorViews(canvasId: string, ids: readonly string[]) {
  const actor = stub(canvasId)
  const wanted = new Set(ids)
  const index = await withTimeout(actor.index(), LOAD_TIMEOUT_MS)
  const read = await readInBatches(
    index.frames.filter((entry) => wanted.has(entry.id)),
    (batch) => withTimeout(actor.frames(batch), LOAD_TIMEOUT_MS),
  )
  if (read.failed.length) throw read.error ?? new Error('Frame views unavailable')
  return { revision: index.revision, rows: read.frames.map(toFrame) }
}

/** One frame's HTML from its actor, for a render of a frame whose canvas is not loaded. */
export async function loadActorFrameOneHtml(canvasId: string, frameId: string): Promise<string | undefined> {
  return (await stub(canvasId).frame(frameId))?.html
}

/** A socket to the canvas's actor, or undefined when `access` finds none.
 *  `access` is asked only after the actor's access version is read: rights
 *  that change in between are either seen here or void the ticket. */
export async function actorFrameGrant(
  canvasId: string,
  access: () => Promise<Omit<SocketMetadata, 'accessVersion'> | undefined>,
): Promise<SocketGrant | undefined> {
  const accessVersion = await stub(canvasId).accessVersion()
  const metadata = await access()
  if (!metadata) return undefined
  return actors.CanvasActor.prepareWebsocket({ actorId: canvasId, metadata: { ...metadata, accessVersion } })
}

/** Someone's access to these canvases changed: the actor of each one that keeps its frames on
 *  an actor closes open sockets and voids older tickets. Retried until the actor confirms, since
 *  only it can. Use the token returned by the access write or workspace read when available. */
export function revokeActorAccess(...targets: (string | { id: string; token: string | null })[]) {
  if (!targets.length) return
  /* every socket on them closes: whoever reconnects is given a new ticket (and a canvas not on an
     actor never needed one) */
  const revoked = new Set(targets.map((target) => (typeof target === 'string' ? target : target.id)))
  for (const [userId, canvases] of ticketsBy) {
    for (const canvasId of canvases.keys()) if (revoked.has(canvasId)) canvases.delete(canvasId)
    if (!canvases.size) ticketsBy.delete(userId)
  }
  const unknown: string[] = []
  for (const target of targets) {
    if (typeof target !== 'string') startRevocation(target.id, target.token)
    else if (isActorCanvas(target)) startRevocation(target, null)
    else unknown.push(target)
  }
  if (unknown.length) revokeFromRows(unknown, 0)
}

/** Every actor canvas's sockets close, as the rows list them: what a workspace access change does
 *  when it cannot read which canvases it touches (server/realtime/access.ts). */
export function revokeAllActorAccess() {
  ticketsBy.clear()
  const started = actorCanvasIds()
  for (const id of started) startRevocation(id, null)
  revokeFromRows('all', 0, started)
}

function revokeFromRows(scope: readonly string[] | 'all' | 'pending', attempts: number, started = new Set<string>()) {
  readActorRevocations(scope).then(
    (rows) => {
      /* A token read after the fallback started may represent a newer change. */
      for (const { id, token } of rows) if (token || !started.has(id)) startRevocation(id, token)
    },
    (error: unknown) => {
      console.error('[canvas actors] could not read which canvases are on actors; retrying', error)
      const delay = Math.min(MAX_RETRY_MS, 500 * 2 ** (attempts + 1))
      setTimeout(() => revokeFromRows(scope, attempts + 1, started), delay)
    },
  )
}

function startRevocation(canvasId: string, token: string | null) {
  let revocation = revocations.get(canvasId)
  if (!revocation) revocations.set(canvasId, (revocation = { running: false, again: false, attempts: 0, token }))
  else revocation.token = token
  revocation.again = true
  revoke(canvasId, revocation)
}

type Followed = {
  canvasId: string
  socket?: WebSocket
  retry?: ReturnType<typeof setTimeout>
  attempts: number
  stopped: boolean
  revision: number
  /** the socket has answered with an index: it is followed, and can be asked for it again */
  indexed: boolean
}

type Revocation = {
  token: string | null
  running: boolean
  /** an access change came after the running call started, or the call failed */
  again: boolean
  attempts: number
}

/** person → the actor canvases that gave them a ticket since boot */
const ticketsBy = new Map<string, Map<string, Set<CanvasRole>>>()
/** canvases whose actors are followed: the loaded ones */
const followed = new Map<string, Followed>()
const frameCanvas = new Map<string, string>()
const revocations = new Map<string, Revocation>()
/** each frame's HTML size as its actor last said (bytes, from the index) or as last read, to size reads */
const htmlLengths = new Map<string, number>()

/** a canvas load waits this long for each of its actor's answers */
const LOAD_TIMEOUT_MS = 15_000
/** HTML read per `frames` call, by those sizes, and calls at once */
const READ_BATCH_LENGTH = 4_000_000
const READ_CONCURRENCY = 3
/** what a frame whose length the index never gave counts as when reads are sized */
const UNKNOWN_LENGTH = 200_000
const MAX_RETRY_MS = 30_000
const BATCH_BYTES = 4_000_000
const SERVER: Actor = { name: 'Doop', kind: 'user', color: '#9c9b99' }
function stub(canvasId: string) {
  return actors.CanvasActor.get(canvasId)
}

/* what runs when an actor canvas's index is ahead of what memory holds (server/canvas/actor/actorHost.ts
   `recover`, wired by server/canvas/canvasWrites.ts) */
let onBehind: ((canvasId: string, revision: number) => void) | undefined

/** Hand over what is done when an actor canvas's actor is found ahead of memory on (re)connect. */
export function whenBehind(run: (canvasId: string, revision: number) => void) {
  onBehind = run
}

/* what takes a browser's committed write of an actor canvas (server/canvas/canvasWrites.ts connects it) */
let committedWrites: ((canvasId: string, event: CommittedWrite) => void) | undefined

/** Hand the committed writes of actor canvases' actors to `take` (the feeder). */
export function onCommittedWrites(take: (canvasId: string, event: CommittedWrite) => void) {
  committedWrites = take
}

function revoke(canvasId: string, revocation: Revocation) {
  /* already on its way, or the canvas was deleted meanwhile (`destroyActorCanvas`) */
  if (revocation.running || revocations.get(canvasId) !== revocation) return
  revocation.running = true
  revocation.again = false
  const { token } = revocation
  stub(canvasId)
    .revokeAccess()
    .then(
      () => {
        revocation.attempts = 0
        if (token)
          confirmActorRevocation(canvasId, token).catch((error: unknown) =>
            console.error('[canvas actors] could not clear confirmed revocation', canvasId, error),
          )
      },
      (error: unknown) => {
        console.error('[canvas actors] revoke failed; retrying', canvasId, error)
        revocation.again = true
        revocation.attempts++
      },
    )
    .finally(() => {
      revocation.running = false
      if (revocations.get(canvasId) !== revocation) return
      if (!revocation.again) return void revocations.delete(canvasId)
      if (!revocation.attempts) return revoke(canvasId, revocation)
      setTimeout(() => revoke(canvasId, revocation), Math.min(MAX_RETRY_MS, 500 * 2 ** revocation.attempts))
    })
}

/** Follow a canvas's actor for what it commits. */
function follow(canvasId: string): Followed {
  let state = followed.get(canvasId)
  if (state) return state
  state = track(canvasId)
  void connect(state)
  return state
}

function track(canvasId: string): Followed {
  const state: Followed = {
    canvasId,
    attempts: 0,
    stopped: false,
    revision: -1,
    indexed: false,
  }
  followed.set(canvasId, state)
  return state
}

async function connect(state: Followed) {
  try {
    const grant = await actorFrameGrant(state.canvasId, async () => ({ by: SERVER, readOnly: true }))
    if (state.stopped || !grant) return
    const socket = new WebSocket(grant.websocketUrl)
    state.socket = socket
    socket.on('open', () => (state.attempts = 0))
    socket.on('message', (data) => {
      if (state.socket === socket) receive(state, JSON.parse(String(data)) as Received)
    })
    socket.on('error', () => socket.close())
    // An access change closes actor sockets; reconnecting takes a fresh grant.
    socket.on('close', () => {
      if (state.socket === socket) reconnect(state)
    })
  } catch (error) {
    console.error('[canvas actors] follow failed', state.canvasId, error)
    reconnect(state)
  }
}

function reconnect(state: Followed) {
  if (state.stopped || state.retry) return
  state.attempts++
  state.retry = setTimeout(
    () => {
      state.retry = undefined
      void connect(state)
    },
    Math.min(MAX_RETRY_MS, 500 * 2 ** state.attempts),
  )
}

type Received = FramesIndex | { type: 'state_update'; changes: { committed?: FramesEvent | null } } | { type: string }

function receive(state: Followed, message: Received) {
  if (message.type === 'frames-index') return reconcile(state, message as FramesIndex)
  if (message.type !== 'state_update') return
  const event = (message as { changes: { committed?: FramesEvent | null } }).changes.committed
  if (!event || event.revision <= state.revision) return
  if (event.revision > state.revision + 1) {
    state.socket?.send(JSON.stringify({ type: 'index' }))
    return
  }
  state.revision = event.revision
  /* what the actor committed is applied by the feeder (server/canvas/actor/actorHost.ts) */
  if (event.type === 'committed-write') committedWrites?.(state.canvasId, event)
}

/** The index (on connect, or after a missed change): a commit made while this socket was down
 *  came as no event, so memory is read again from the actor when it is behind the index. */
function reconcile(state: Followed, index: FramesIndex) {
  state.indexed = true
  for (const entry of index.frames) htmlLengths.set(entry.id, entry.htmlLength)
  if (index.revision < state.revision) return
  state.revision = index.revision
  const held = appliedRevision(state.canvasId)
  if (held === undefined || index.revision > held) onBehind?.(state.canvasId, index.revision)
}

/** The actor's frame type is shared/types.ts `Frame` field for field. */
function toFrame(frame: ActorFrame): Frame {
  return frame
}

function toActorFrame(frame: Frame): ActorFrame {
  return frame
}

type CanvasRead = { revision: number; frames: ActorFrame[]; held: string[] }

/** The frames `wants` asks for whole, every id the actor holds, and the
 *  revision they are at: the index, then those frames in bounded batches.
 *  Rejects unless every wanted frame was read. */
async function readCanvas(
  canvasId: string,
  state: Followed,
  wants: (entry: FrameEntry) => boolean,
  metadataOnly: boolean,
): Promise<CanvasRead> {
  const index = await withTimeout(stub(canvasId).index(), LOAD_TIMEOUT_MS)
  for (const entry of index.frames) htmlLengths.set(entry.id, entry.htmlLength)
  const changed = index.frames.filter(wants)
  // Frame fields travel in bounded groups regardless of the stored HTML size.
  const read = metadataOnly
    ? await readInBatches(
        changed.map((entry) => ({ ...entry, htmlLength: 1 })),
        async (ids) => {
          const fields = await withTimeout(stub(canvasId).frameMetadata(ids), LOAD_TIMEOUT_MS)
          return fields.map((row) => {
            const frame = { ...row, html: '' }
            unloadHtml(frame)
            return frame
          })
        },
        () => state.stopped,
        128,
      )
    : await readInBatches(
        changed,
        (ids) => readFrames(state, ids),
        () => state.stopped,
      )
  if (read.failed.length) throw read.error ?? new Error(`canvas ${canvasId} was closed while it loaded`)
  return { revision: index.revision, frames: read.frames, held: index.frames.map((entry) => entry.id) }
}

/** What `readInBatches` read, and the ids it did not (a batch failed, or it was stopped first). */
export type BatchRead = { frames: ActorFrame[]; failed: string[]; error?: unknown }

/** Read these frames through `read` in batches (`readBatches`), READ_CONCURRENCY
 *  at a time. The first failure, or `stop()`, ends the handing out of batches,
 *  and the ones in flight are waited out, so a retry never overlaps them. Never
 *  rejects: what was not read comes back in `failed`. */
export async function readInBatches(
  entries: readonly FrameEntry[],
  read: (ids: string[]) => Promise<ActorFrame[]>,
  stop: () => boolean = () => false,
  limit = READ_BATCH_LENGTH,
): Promise<BatchRead> {
  const groups = readBatches(entries, limit)
  const result: BatchRead = { frames: [], failed: [] }
  let broken = false
  let next = 0
  const worker = async () => {
    while (next < groups.length && !broken && !stop()) {
      const ids = groups[next++]!
      try {
        result.frames.push(...(await read(ids)))
      } catch (error) {
        if (!broken) result.error = error
        broken = true
        result.failed.push(...ids)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, groups.length) }, worker))
  for (const ids of groups.slice(next)) result.failed.push(...ids)
  return result
}

/** Frame ids grouped for `frames` calls, each group's HTML under READ_BATCH_LENGTH. */
export function readBatches(entries: readonly FrameEntry[], limit = READ_BATCH_LENGTH): string[][] {
  const out: string[][] = []
  let size = Infinity
  for (const entry of entries) {
    if (size + entry.htmlLength > limit) {
      out.push([])
      size = 0
    }
    out.at(-1)!.push(entry.id)
    size += entry.htmlLength
  }
  return out
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms}ms`)), ms).unref()),
  ])
}
