import type { Canvas, Frame } from '../../../shared/types.ts'
import { noteEditSettings } from './actorEditSettings.ts'
import { closeActorCanvas, followActorCanvas, readActorViews } from './actorFrames.ts'
import { noteAppliedBaseline } from './actorWriters.ts'
import type { CanvasMemory } from '../canvasBackend.ts'
import { alignActorFrameRows, openActorFrames, readActorFrameHtml } from '../../db/writes/actorFrameRows.ts'
import { htmlLoaded, setHtml, unloadHtml } from '../frames/frameHtml.ts'
import { afterCommit, recordUndo, detached, stand, transaction } from '../../db/writes/journal.ts'
import { readSectionMove, sectionCursors } from './actorSections.ts'

/**
 * An actor canvas in memory: opened (its actor read and followed for what it commits), read a page at
 * a time, and closed again. The loading half of server/canvas/actor/actorBackend.ts, which the store asks for it;
 * server/canvas/actor/actorFrames.ts holds the calls and the socket to the actor.
 */

/** canvases whose actor is open -> are their frame rows in line with it? */
const opened = new Map<string, { aligned: boolean }>()
/** the opens in flight, so however many loads ask, an actor is opened once */
const opening = new Map<string, Promise<void>>()

/* what runs before an actor canvas's frames are read (a new one's seed waited for), and what seeds
   the actor of a new one: server/canvas/actor/actorCanvases.ts, wired by server/canvas/canvasWrites.ts */
const openedHooks: ((canvasId: string) => Promise<void>)[] = []
let seedMade: (canvasId: string) => Promise<void> = async () => {}

/** One more thing an actor canvas's opening waits for; hooks are chained, never replaced. */
export function onActorOpened(run: (canvasId: string) => Promise<void>) {
  openedHooks.push(run)
}

/** What seeds a new actor canvas's actor. */
export function onActorMade(run: (canvasId: string) => Promise<void>) {
  seedMade = run
}

/** Resolves once the canvas's actor is ready for it (a new canvas's seed is in): before its frames
 *  are read, and before a browser is given a ticket to its actor. */
export function actorCanvasReady(canvasId: string): Promise<void> {
  return openedHooks.reduce((done, hook) => done.then(() => hook(canvasId)), Promise.resolve())
}

export function isActorOpen(canvasId: string): boolean {
  return opened.has(canvasId)
}

/** Open, and its frame rows match what the actor holds. */
export function actorRowsAligned(canvasId: string): boolean {
  return opened.get(canvasId)?.aligned ?? false
}

/** Stop following the canvas's actor, if it is open. One still opening is closed by its open, which
 *  finds the canvas gone. */
export function closeActor(canvasId: string) {
  if (opened.delete(canvasId)) closeActorCanvas(canvasId)
}

/** A canvas just made on an actor. New, there is nothing to read: it is open from the start. Its
 *  actor is followed, and seeded in the background, once the operation that makes it commits. One
 *  whose seed fails is written all the same, on its unseeded actor (server/canvas/actor/actorCanvases.ts). */
export function beginActorCanvas(canvasId: string) {
  opened.set(canvasId, { aligned: true })
  recordUndo(() => closeActor(canvasId))
  afterCommit(() => {
    /* closed by then: its row could not be stored, and the operation went on without it */
    if (!isActorOpen(canvasId)) return
    followActorCanvas(canvasId)
    seedMade(canvasId).catch((error: unknown) =>
      console.error('[canvas actors] a new canvas’s actor could not be seeded', canvasId, error),
    )
  })
}

/** A copy, in memory now. It is durable already and copies are never undone: its actor was seeded
 *  with the whole of it, at `revision`, and writes it from now on, so it is followed at once, and a
 *  browser's edit there runs with this server's settings. */
export function beginActorCopy(canvasId: string, revision: number) {
  noteAppliedBaseline(canvasId, revision)
  opened.set(canvasId, { aligned: true })
  followActorCanvas(canvasId)
  noteEditSettings(canvasId)
}

/** Open the canvas's actor, once however many loads ask. */
export function openActor(canvas: Canvas, asked: readonly Frame[] | undefined, memory: CanvasMemory): Promise<void> {
  let pending = opening.get(canvas.id)
  if (!pending) {
    pending = fill(canvas, asked, memory).finally(() => opening.delete(canvas.id))
    opening.set(canvas.id, pending)
  }
  return pending
}

/** The first load of a canvas on an actor. The actor is the authority over which frames there are and
 *  what they hold (a browser can write to it directly): the frames asked for, and any the rows lacked
 *  or hold at another version, take the actor's state; one the actor does not hold leaves. The rest
 *  keep their metadata and are read with their page. A frame written since the read began keeps its
 *  newer state. Nobody is in the canvas's room while it opens (joining loads it first), so nothing is
 *  broadcast. Which frames there are is settled in one turn; their HTML is then taken in awake, a
 *  frame a turn, and the canvas counts as open once the last one is. */
async function fill(before: Canvas, asked: readonly Frame[] | undefined, memory: CanvasMemory) {
  const canvasId = before.id
  const wanted = new Set((asked ?? []).filter((frame) => !htmlLoaded(frame)).map((frame) => frame.id))
  /* a new canvas's seed is in before anything is read: memory then holds what it committed */
  await actorCanvasReady(canvasId)
  const { frames, held, aligned, moves } = await openActorFrames(
    canvasId,
    before.frames,
    wanted,
    !asked,
    sectionCursors(before),
  )
  const canvas = memory.canvas(canvasId)
  if (!canvas) return closeActorCanvas(canvasId)
  const read = new Map(frames.map((frame) => [frame.id, frame]))
  const holds = new Set(held)
  const gone = new Set<Frame>()
  const unread: Frame[] = []
  const asleep: { frame: Frame; html: string; updatedAt: number }[] = []
  for (const frame of [...canvas.frames].reverse()) {
    const actorFrame = read.get(frame.id)
    read.delete(frame.id)
    if (htmlLoaded(frame)) continue
    if (actorFrame) {
      takeActorMeta(frame, actorFrame)
      if (htmlLoaded(actorFrame)) asleep.push({ frame, html: actorFrame.html, updatedAt: frame.updatedAt })
      else unread.push(frame)
    } else if (!holds.has(frame.id)) gone.add(frame)
  }
  const added = [...read.values()]
  for (const frame of added) {
    if (htmlLoaded(frame)) {
      asleep.push({ frame, html: frame.html, updatedAt: frame.updatedAt })
      unloadHtml(frame)
    } else unread.push(frame)
  }
  if (moves?.length)
    detached(() =>
      transaction(() => {
        // The actor has already committed both halves. Retry a refused page save with the frames still in place.
        stand()
        for (const { pageId, sections, revision } of moves.map(readSectionMove))
          memory.setSections(canvasId, pageId, sections, revision)
      }),
    )
  memory.setFrames(canvas, [...canvas.frames.filter((frame) => !gone.has(frame)), ...added], unread)
  for (const { frame, html, updatedAt } of asleep) {
    /* deleted, or written, while the ones before it were rendered: that state is newer */
    if (memory.frame(frame.id) !== frame || htmlLoaded(frame) || frame.updatedAt !== updatedAt) continue
    await memory.takeHtml(frame, html)
  }
  if (!memory.canvas(canvasId)) return closeActorCanvas(canvasId)
  opened.set(canvasId, { aligned })
}

/** These frames as the canvas's open actor holds them. Their rows are brought in line too, should a
 *  browser edit have been missed. */
export async function readActorPage(canvasId: string, frameIds: readonly string[], memory: CanvasMemory) {
  const known = frameIds.flatMap((id) => {
    const frame = memory.frame(id)
    return frame ? [{ id, frame, updatedAt: frame.updatedAt }] : []
  })
  const frames = await readActorFrameHtml(canvasId, frameIds)
  const held = new Map(frames.map((frame) => [frame.id, frame]))
  for (const { id, frame, updatedAt } of known) {
    /* A commit can land while the worker is still rendering a previous frame. */
    if (memory.frame(id) !== frame || htmlLoaded(frame) || frame.updatedAt !== updatedAt) continue
    const actorFrame = held.get(id)
    if (!actorFrame) {
      console.error('[canvas actors] frame is not on its actor', id)
      setHtml(frame, '')
      continue
    }
    takeActorMeta(frame, actorFrame)
    await memory.takeHtml(frame, actorFrame.html)
  }
  /* rows behind the actor are written; none is dropped here (membership is the open's to settle) */
  const current = frames.filter((frame) => memory.frame(frame.id)?.updatedAt === frame.updatedAt)
  void alignActorFrameRows(canvasId, current, known, frameIds)
}

/** Frames of a canvas whose actor is not open, read without opening it. */
export async function readUnopenedActor(canvasId: string, frameIds: readonly string[]) {
  await actorCanvasReady(canvasId)
  return readActorViews(canvasId, frameIds)
}

/** A frame's metadata as its actor holds it, over what its row gave. */
function takeActorMeta(frame: Frame, actorFrame: Frame) {
  for (const key of ACTOR_FIELDS) (frame as unknown as Record<string, unknown>)[key] = actorFrame[key]
}

const ACTOR_FIELDS = [
  'pageId',
  'name',
  'x',
  'y',
  'width',
  'height',
  'createdAt',
  'updatedAt',
  'updatedBy',
  'demo',
  'hidden',
  'locked',
  'z',
  'rotation',
  'approval',
] as const satisfies readonly (keyof Frame)[]
