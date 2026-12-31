import { editorSession } from '../../lib/editorSession'
import { frontOf } from '../../../shared/frameStack'
import type { Frame } from '../../../shared/types'
import { createFrameCopies } from '../../lib/copiedFrames'
import { copyFrameGuides } from '../../lib/guides'
import { recordCreates, trackSave } from '../../lib/history'
import { posthog } from '../../lib/posthog'
import { useStore } from '../../lib/store'
import type { SendDrag } from './useFrameDrag'
import { commitFrameGesture } from '../../lib/frameMutations'

/* ⌥-drag duplicate cursor: a doubled pointer, hotspot on the
   front arrow's tip. `copy` is the fallback where custom cursors fail. */
const DUP_CURSOR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path d="M9 8v12.6l3.4-2.9 2 4.6 2.3-1-2-4.5 4.5-.4z" fill="#000" stroke="#fff" stroke-width="1.2"/><path d="M4 3v12.6l3.4-2.9 2 4.6 2.3-1-2-4.5 4.5-.4z" fill="#000" stroke="#fff" stroke-width="1.2"/></svg>`
export const DUP_CURSOR = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(DUP_CURSOR_SVG)}") 4 3, copy`

/* the stand-ins an ⌥ drag shows at the originals' origins: local-only
   frames, which no write path may carry anywhere */
const ephemeralFrames = new Set<string>()

export function isTemporaryFrame(id: string) {
  return ephemeralFrames.has(id)
}

type Rect = Pick<Frame, 'x' | 'y' | 'width' | 'height'>

/** One set of local copies per drag, even if Alt changes several times. */
export function createDragCopies(frames: Frame[], group: { id: string; orig: Rect }[], sendDrag: SendDrag) {
  /* the local frames standing in for the copies at the origin while ⌥ is
       held: store-only, never saved and never broadcast */
  const tempCopies: string[] = []
  const dupTag = Math.random().toString(36).slice(2)
  const removeTempCopies = () => {
    for (const id of tempCopies.splice(0)) {
      ephemeralFrames.delete(id)
      useStore.getState().removeFrame(id)
    }
  }
  const syncDupCopies = (visible: boolean) => {
    if (!visible) {
      removeTempCopies()
      return
    }
    const live = useStore.getState().canvas?.frames ?? []
    for (const g of group) {
      const id = `dup-${dupTag}-${g.id}`
      if (tempCopies.includes(id)) continue
      const srcFrame = live.find((f) => f.id === g.id) ?? frames.find((f) => f.id === g.id)
      if (!srcFrame) continue
      tempCopies.push(id)
      ephemeralFrames.add(id)
      /* the stand-in paints behind what it copies: the dragged frame and
           its group are what the eye follows */
      useStore.getState().upsertFrame({
        ...srcFrame,
        id,
        x: g.orig.x,
        y: g.orig.y,
        width: g.orig.width,
        height: g.orig.height,
        z: (srcFrame.z ?? srcFrame.createdAt) - 0.5,
      })
    }
  }
  /* ⌥ held at release: the drag was a duplicate. At once, each original
         goes back to its origin and its stand-in takes the place the drag
         ended at — identical boxes trading places, so nothing blinks, and
         the original is never written to again by this gesture. The copies
         are created there as one undo step, each replacing its stand-in */

  function commit(live: Frame[]) {
    const store = useStore.getState()
    const front = frontOf(live)
    const dropping = group.flatMap((g) => {
      const cur = live.find((x) => x.id === g.id)
      const srcFrame = frames.find((f) => f.id === g.id)
      if (!cur || !srcFrame) return []
      const rect = { x: cur.x, y: cur.y, width: cur.width, height: cur.height }
      const temp = `dup-${dupTag}-${g.id}`
      if (!tempCopies.includes(temp)) {
        tempCopies.push(temp)
        ephemeralFrames.add(temp)
      }
      store.upsertFrame({ ...cur, id: temp, ...rect, z: front })
      store.patchFrameLocal(g.id, g.orig)
      sendDrag(g.id, { id: g.id, ...g.orig })
      return [{ g, rect, srcFrame, temp }]
    })
    tempCopies.splice(0)
    /* a newer selection or page leaves the user where they went */
    const session = editorSession()
    const pageAtRelease = store.activePageId
    const selectionAtRelease = store.selectedIds
    const dropTemp = (id: string) => {
      ephemeralFrames.delete(id)
      useStore.getState().removeFrame(id)
    }
    /* tracked whole, through the history entry: an undo pressed while
           the copies are still on their way waits for them, then undoes them */
    trackSave(
      createFrameCopies(
        dropping.map(({ rect, srcFrame }) => ({
          canvasId: srcFrame.canvasId,
          sourceId: srcFrame.id,
          frame: {
            name: srcFrame.name,
            html: srcFrame.html,
            ...(srcFrame.rotation ? { rotation: srcFrame.rotation } : {}),
            ...rect,
          },
        })),
      ).then(async ({ results, retryHtml }) => {
        if (session.disposed) {
          for (const copy of dropping) ephemeralFrames.delete(copy.temp)
          return
        }
        const now = useStore.getState()
        const created: Frame[] = []
        const copiedPairs: { canvasId: string; fromId: string; toId: string }[] = []
        const fallbacks: { frameId: string; before: Rect; after: Rect }[] = []
        results.forEach((result, i) => {
          const d = dropping[i]!
          if (result.status === 'fulfilled') {
            if (now.canvas?.id === d.srcFrame.canvasId) {
              created.push(result.value)
              copiedPairs.push({ canvasId: d.srcFrame.canvasId, fromId: d.srcFrame.id, toId: result.value.id })
              /* the new frame first, then its stand-in out: one repaint */
              const liveCopy = now.canvas.frames.find((f) => f.id === result.value.id)
              if (!liveCopy || liveCopy.updatedAt < result.value.updatedAt) now.upsertFrame(result.value)
            }
            dropTemp(d.temp)
          } else {
            /* a copy that failed leaves the gesture a plain move for its
                   frame, unless the original changed or disappeared while the
                   create was in flight */
            console.error(result.reason)
            dropTemp(d.temp)
            if (now.canvas?.id !== d.srcFrame.canvasId) return
            const current = now.canvas.frames.find((f) => f.id === d.g.id)
            const untouched =
              !!current &&
              !current.locked &&
              !current.hidden &&
              current.x === d.g.orig.x &&
              current.y === d.g.orig.y &&
              current.width === d.g.orig.width &&
              current.height === d.g.orig.height &&
              current.rotation === d.srcFrame.rotation &&
              current.updatedAt === d.srcFrame.updatedAt
            if (!untouched) return
            now.patchFrameLocal(d.g.id, d.rect)
            sendDrag(d.g.id, { id: d.g.id, ...d.rect })
            fallbacks.push({ frameId: d.g.id, before: d.g.orig, after: d.rect })
          }
        })
        if (created.length) {
          posthog.capture('frame_duplicated', { via: 'drag' })
          recordCreates(created, retryHtml)
          const after = useStore.getState()
          const sameSelection =
            after.selectedIds.length === selectionAtRelease.length &&
            after.selectedIds.every((id, i) => id === selectionAtRelease[i])
          if (after.activePageId === pageAtRelease && sameSelection) after.selectMany(created.map((f) => f.id))
        }
        commitFrameGesture(fallbacks)
        if (copiedPairs.length && !session.disposed) {
          await Promise.all(
            copiedPairs.map(({ canvasId, fromId, toId }) => copyFrameGuides(canvasId, fromId, toId, false)),
          )
        }
      }),
    )
  }
  return { sync: syncDupCopies, remove: removeTempCopies, commit }
}
