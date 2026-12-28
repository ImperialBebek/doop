import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import type { ElementComment } from '../../../shared/types.ts'
import { prepend, dropKey } from './effects.ts'

/* ------------------------------------------------------------------ */
/* Comments: pinned to a specific element inside a frame, or to a      */
/* point on the canvas. Comments mentioning @Doop are routed to the    */
/* resident agent; the rest are notes for the humans in the room.      */
/* ------------------------------------------------------------------ */

/*
 * A canvas's comments are in memory while the canvas is in use, not from boot, and dropped by
 * `evictIdleComments` once the canvas has been left alone. The public comment actions load comments before reading or
 * changing them. The synchronous readers here also serve the resident work queue,
 * which checks for pending work on canvases already in memory.
 */
const commentLog = new Map<string, ElementComment[]>() // canvasId -> entries (newest first)
/** canvases with their comments in memory -> when something last asked for them; and the reads in flight */
const commentsUsed = new Map<string, number>()
const commentsReading = new Map<string, Promise<void>>()

/** The canvas's comments in memory, read from the database the first time something needs
 *  them and shared by concurrent calls. */
export function loadComments(canvasId: string): Promise<void> {
  if (commentLog.has(canvasId)) {
    commentsUsed.set(canvasId, Date.now())
    return Promise.resolve()
  }
  let reading = commentsReading.get(canvasId)
  if (!reading) {
    reading = persist
      .readComments(canvasId)
      .then((list) => {
        /* a canvas deleted while it was read keeps nothing */
        if (commentLog.has(canvasId) || !store.getCanvas(canvasId)) return
        commentLog.set(canvasId, list)
        commentsUsed.set(canvasId, Date.now())
      })
      .finally(() => commentsReading.delete(canvasId))
    commentsReading.set(canvasId, reading)
  }
  return reading
}

/** A canvas's comments, newest first, read first when they are not in memory. */
async function canvasComments(canvasId: string): Promise<ElementComment[]> {
  await loadComments(canvasId)
  return loadedComments(canvasId)
}

/** A comment by its id alone, its canvas opened and its comments read first when they are not in
 *  memory. */
export async function locateComment(commentId: string): Promise<ElementComment | undefined> {
  const loaded = loadedComment(commentId)
  if (loaded) {
    commentsUsed.set(loaded.canvasId, Date.now())
    return loaded
  }
  const canvasId = await persist.readCommentCanvas(commentId)
  if (!canvasId || !(await store.open(canvasId))) return undefined
  await loadComments(canvasId)
  return loadedComment(commentId)
}

/** The canvas's comments in memory when one of them asks an agent for work nobody has taken:
 *  what a resident sweep looks for, without reading every canvas's comments it is asked about. */
export async function loadAgentComments(canvasId: string): Promise<void> {
  if (commentLog.has(canvasId) || (await persist.hasOpenAgentComments(canvasId))) await loadComments(canvasId)
}

/** Drop the comments of canvases nobody has asked for them for `idleMs`, once the canvas itself
 *  is idle (no page in memory, nothing reading, holding or using it, no change of it still being
 *  stored). Returns how many canvases' comments were dropped. */
export function evictIdleComments(idleMs: number, now = Date.now()): number {
  let dropped = 0
  for (const [canvasId, usedAt] of commentsUsed) {
    if (now - usedAt < idleMs || store.isBusy(canvasId)) continue
    commentLog.delete(canvasId)
    commentsUsed.delete(canvasId)
    dropped++
  }
  return dropped
}

/** For tests: a canvas's comments in memory, as reading them would leave them. */
export function setComments(canvasId: string, list: ElementComment[]) {
  commentLog.set(canvasId, list)
  commentsUsed.set(canvasId, Date.now())
}

/** Canvases with their comments in memory, for `/healthz/store`. */
export function commentsInMemory(): number {
  return commentLog.size
}

export { canvasComments as comments, locateComment as comment }

/** The canvas's comments in memory, newest first: for code here that runs after `loadComments`. */
export function loadedComments(canvasId: string): ElementComment[] {
  return commentLog.get(canvasId) ?? []
}

/** A comment by id among the canvases whose comments are in memory: for code here that runs
 *  after `locateComment`. */
export function loadedComment(commentId: string): ElementComment | undefined {
  for (const list of commentLog.values()) {
    const c = list.find((x) => x.id === commentId)
    if (c) return c
  }
  return undefined
}

export function dropComments(canvasId: string) {
  dropKey(commentLog, canvasId)
}

export function prependComment(canvasId: string, comment: ElementComment) {
  prepend(commentLog, canvasId, comment)
}

export function commentLists() {
  return commentLog.entries()
}

export function requireComments(canvasId: string): ElementComment[] {
  const list = commentLog.get(canvasId)
  /* with the canvas's comments not in memory, this one would stand for all of them */
  if (!list) throw new Error(`the comments of canvas ${canvasId} are not in memory: loadComments first`)
  return list
}
