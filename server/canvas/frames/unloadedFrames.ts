import type { Frame, Canvas } from '../../../shared/types.ts'
import { appliedRevision } from '../actor/actorWriters.ts'
import { backendFor } from '../canvasBackend.ts'
import { store } from '../store.ts'
import { htmlLoaded, unloadHtml, withHtml } from './frameHtml.ts'
import { needsWaking } from './frameRest.ts'
import { takeWoken, wakeOnWorker } from './frameWaking.ts'

/** Reads of a frame's HTML that leave its page out of memory. */

/** Read only enough frames to fill the response. Opening a cold actor canvas can reconcile every stale row. */
export async function frameViewReader(
  canvas: Canvas,
  ids: readonly string[],
  full: (frames: readonly Frame[]) => boolean,
) {
  const canvasId = canvas.id
  const backend = backendFor(canvas)
  const current = (id: string) => {
    const frame = store.getFrame(id)
    return frame?.canvasId === canvasId ? frame : undefined
  }
  const unopened = backend.readUnopened(canvasId, ids)
  if (!unopened) {
    await store.loadPages(
      canvasId,
      [],
      ids.filter((id) => current(id)),
    )
    return { read: current, reached: () => true, revision: () => appliedRevision(canvasId) }
  }
  const { rows, revision } = await unopened
  await store.revisions.loadFor(
    canvasId,
    rows.map((row) => row.html),
  )
  const byId = new Map(rows.filter((row) => row.canvasId === canvasId).map((row) => [row.id, row]))
  // A regular open or a write completed while the standalone read
  // waited. Prefer that snapshot, including deletions and streams.
  const liveIsNewer = (id: string) => {
    const live = current(id)
    const row = byId.get(id)
    return backend.isOpen(canvasId) || (!!live && htmlLoaded(live) && (!row || live.updatedAt >= row.updatedAt))
  }
  const copies = new Map<string, Frame>()
  const ahead: Frame[] = []
  for (const id of ids) {
    if (full(ahead)) break
    const row = byId.get(id)
    if (row && !liveIsNewer(id)) copies.set(id, await standaloneCopy(row))
    const frame = copies.get(id) ?? current(id)
    if (frame) ahead.push(frame)
  }
  const read = (id: string) =>
    liveIsNewer(id) ? current(id) : (copies.get(id) ?? (byId.has(id) ? current(id) : undefined))
  const reached = (id: string) => liveIsNewer(id) || copies.has(id) || !byId.has(id)
  return { read, reached, revision: () => (backend.isOpen(canvasId) ? appliedRevision(canvasId) : revision) }
}

/** Discard HTML if a component changed during rendering so the reader can retry. */
async function standaloneCopy(row: Frame): Promise<Frame> {
  const { id, canvasId, html } = row
  const copy = withHtml(row, html)
  if (!needsWaking(html, store.getComponents(canvasId))) return copy
  const woken = await wakeOnWorker(canvasId, id, html, () => store.getComponents(canvasId))
  if (woken.current()) takeWoken(copy, html, woken)
  else unloadHtml(copy)
  return copy
}

/** Copy the HTML so eviction cannot take it away while the render waits for a slot. */
export async function renderableFrame(frameId: string): Promise<Frame | undefined> {
  const frame = store.getFrame(frameId)
  const canvas = frame && store.canvasIfLoaded(frame.canvasId)
  if (!canvas) return undefined
  if (htmlLoaded(frame)) return withHtml(frame, frame.html)
  const [html] = await Promise.all([
    backendFor(canvas).readFrameHtml(canvas.id, frameId),
    store.content.loadOwn(canvas.id),
  ])
  await store.revisions.loadFor(frame.canvasId, [html ?? ''])
  const current = store.getFrame(frameId)
  if (!current) return undefined
  if (htmlLoaded(current)) return withHtml(current, current.html)
  return withHtml(current, store.wakeHtml(current.canvasId, html ?? '', frameId))
}

export async function renderSource(frame: Frame): Promise<Frame> {
  const source = await renderableFrame(frame.id)
  if (source) return source
  if (htmlLoaded(frame)) return frame
  throw new Error(`frame ${frame.id} no longer exists`)
}
