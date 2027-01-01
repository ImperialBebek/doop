import { beginMutation } from './editorMutation'
import { nanoid } from 'nanoid'
import type { CanvasGuide, Frame } from '../../shared/types'
import { placeGuides, roundGuidePosition, sameGuide, type PlacedGuide } from '../../shared/guides'
import { framePageId } from '../../shared/pages'
import { readCanvasLayout } from '../hooks/use-mobile'
import { api } from './api'
import { push } from './history/push'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'

type GuideState = Pick<ReturnType<typeof useStore.getState>, 'canvas' | 'activePageId' | 'rulers' | 'uiHidden'> & {
  /** the phone breakpoint, for a component that subscribes to it; read live otherwise */
  phone?: boolean
}

function phoneLayout(): boolean {
  return readCanvasLayout() === 'phone'
}

/** The ruler guides on the page in view. Guides show with the rulers, and
 *  only what is on screen snaps: with the rulers off (or the chrome hidden
 *  with ⌘., or on a phone, which has no rulers) there are none. */
export function visibleGuides(s: GuideState = useStore.getState()): PlacedGuide[] {
  const canvas = s.canvas
  const guides = canvas?.guides
  if (!s.rulers || s.uiHidden || !canvas || !guides?.length || (s.phone ?? phoneLayout())) return []
  const frames = s.activePageId
    ? canvas.frames.filter((frame) => !frame.hidden && framePageId(canvas, frame) === s.activePageId)
    : []
  return placeGuides(guides, s.activePageId, frames)
}

export function snapGuidesFor(
  frameId: string | null,
  s: GuideState = useStore.getState(),
): Pick<CanvasGuide, 'axis' | 'at'>[] {
  return visibleGuides(s)
    .filter((placed) => placed.guide.frameId === undefined || placed.guide.frameId === frameId)
    .map(({ axis, at }) => ({ axis, at }))
}

export function newGuide(pageId: string, axis: CanvasGuide['axis'], at: number): CanvasGuide {
  return { id: nanoid(10), pageId, axis, at: roundGuidePosition(at) }
}

/* One guide's writes in flight, run one after another so they land in the
   order they were made. `saved` is what the server last accepted, which a
   failed write puts back when no newer edit of the guide is queued. */
type GuideWrites = { tail: Promise<unknown>; latest: number; saved: CanvasGuide | null }
/* The server must see already submitted writes in order across visits.
   Only the originating session gets the undo entry and UI updates. */
const writes = new Map<string, GuideWrites>()

/** Save one guide change, `before` → `after` (null for "not there"), as one
 *  undo step. The local copy changes at once; a failed save puts back what
 *  the server holds, unless the guide has been edited again since. */
export function commitGuide(canvasId: string, before: CanvasGuide | null, after: CanvasGuide | null) {
  const id = (after ?? before)?.id
  if (!id) return Promise.resolve()
  const store = useStore.getState()
  if (store.canvas?.id !== canvasId) return Promise.resolve()
  store.setGuideLocal(id, after)
  if (sameGuide(before, after)) return Promise.resolve()
  const { current, track } = beginMutation(canvasId)
  const key = `${canvasId}:${id}`
  const queue = writes.get(key) ?? { tail: Promise.resolve(), latest: 0, saved: before }
  writes.set(key, queue)
  const seq = ++queue.latest
  const send = (): Promise<unknown> => (after ? api.putGuide(canvasId, after) : api.deleteGuide(canvasId, id))
  const task = queue.tail
    .then(send)
    .then(
      () => {
        const from = queue.saved
        queue.saved = after
        if (current() && (from || after)) push({ type: 'guide', canvasId, before: from, after })
      },
      (err: unknown) => {
        const shown = current()
        if (shown && queue.latest === seq) useStore.getState().setGuideLocal(id, queue.saved)
        const what = 'Could not save the guide.'
        tellEditFailed(what, { error: err, canvasId, says: err instanceof Error ? err.message : what, shown })
      },
    )
    .finally(() => {
      if (queue.latest === seq) writes.delete(key)
    })
  queue.tail = task
  return track(task)
}

export async function copyFrameGuides(
  canvasId: string,
  fromId: string,
  toId: string,
  reuseIds: boolean,
): Promise<void> {
  if (fromId === toId) return
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== canvasId) return
  const source = (canvas.guides ?? []).filter((g) => g.frameId === fromId)
  const host = canvas.frames.find((f) => f.id === toId) ?? canvas.frames.find((f) => f.id === fromId)
  await putFrameGuides(canvasId, source, host, toId, reuseIds)
}

export async function putFrameGuides(
  canvasId: string,
  source: readonly Pick<CanvasGuide, 'id' | 'pageId' | 'axis' | 'at'>[],
  host: Frame | undefined,
  toId: string,
  reuseIds: boolean,
): Promise<void> {
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== canvasId || !source.length) return
  const pageId = host ? framePageId(canvas, host) : undefined
  const copies = source.map((guide) => ({
    ...guide,
    id: reuseIds ? guide.id : nanoid(10),
    ...(pageId ? { pageId } : {}),
    frameId: toId,
  }))
  const { current } = beginMutation(canvasId)
  const results = await Promise.allSettled(
    copies.map(async (guide) => {
      await api.putGuide(canvasId, guide)
      if (current()) useStore.getState().setGuideLocal(guide.id, guide)
    }),
  )
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (!failed.length) return
  const reason: unknown = failed[0]!.reason
  const what = reuseIds
    ? `${failed.length === 1 ? 'A guide' : `${failed.length} guides`} could not be put back`
    : `${failed.length === 1 ? 'A guide' : `${failed.length} guides`} could not be copied`
  tellEditFailed(what, {
    error: reason,
    canvasId,
    says: `${what}: ${reason instanceof Error ? reason.message : 'the save failed.'}`,
    shown: current(),
  })
}
