import type { Frame } from '../../../shared/types'
import type { FrameSession } from '../../lib/frameSession'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { resolvePointerAction } from '../../lib/tools'
import type { useElementMove } from './useElementMove'
import { designOffset } from './coordinates'
import type { DragTarget, useFrameDrag } from './useFrameDrag'
import type { useFrameEditing } from './useFrameEditing'
import type { useFrameSelection } from './useFrameSelection'

interface PressOptions {
  frame: Frame
  session: FrameSession
  selection: ReturnType<typeof useFrameSelection>
  edit: ReturnType<typeof useFrameEditing>
  elementMove: Pick<ReturnType<typeof useElementMove>, 'start'>
  clearHover: () => void
  beginDrag: ReturnType<typeof useFrameDrag>['beginDrag']
}

/** Titles, the surface and resize handles share the same press routing. An element
 * move can hand back a press after its hit test, even after the pointer was released. */
export function framePress({ frame, session, selection, edit, elementMove, clearHover, beginDrag }: PressOptions) {
  const { shape, enterGroup, enterElementEdit } = edit
  return function startDrag(e: React.PointerEvent<HTMLDivElement>, target: DragTarget, skipElement = false) {
    const probeOnClick = target === 'surface'
    if (shape && probeOnClick) return
    const s = useStore.getState()
    const action = resolvePointerAction({
      tool: s.tool,
      target: 'frame',
      button: e.button,
      pointerType: e.pointerType,
      spaceHeld: s.panMode,
    })
    /* a pan (Hand, space held, middle button): let the event reach the
       Stage, which pans */
    if (action === 'pan') return
    if (action === 'comment') {
      /* the Comment tool: no drag — the frame is selected and a click on its
         surface opens the composer on the element under the pointer */
      e.stopPropagation()
      e.preventDefault()
      if (!s.selectedIds.includes(frame.id)) s.select(frame.id)
      if (probeOnClick) void selection.clickAt(designOffset(e, frame.rotation), 'comment')
      /* the frame's name: a comment on the frame as a whole, the one a
         frame filled edge to edge by its layers leaves no background for */
      else if (target === 'title') selection.commentOnFrame()
      return
    }
    /* a locked frame is not the stage's to select, move or resize: the press
       falls through to the Stage, which treats it as empty canvas */
    if (action !== 'frame-drag' || frame.locked) return
    if (!canEditOpenCanvas(s)) {
      e.stopPropagation()
      if (!s.selectedIds.includes(frame.id)) s.select(frame.id)
      return
    }
    // A new surface press supersedes the previous click, including an iframe
    // reply that is already in flight when the next layer starts moving.
    if (probeOnClick && !skipElement) session.cancel('click')
    if (
      probeOnClick &&
      !skipElement &&
      elementMove.start(e, {
        fallback(press, move, released) {
          const drag = startDrag(press, target, true)
          if (move) drag?.move(move)
          if (released) drag?.up()
        },
        onDoubleClick(selector, picked) {
          /* a double-click on a picked group goes into it, else edits. The
             browser's own dblclick may have gone in already: from the pick
             the press saw, both go to the same layer */
          const at = designOffset(e, frame.rotation)
          void enterGroup(at, picked).then((entered) => {
            if (!entered) void enterElementEdit({ selector })
          })
        },
        onLayerHit(hit) {
          clearHover()
          session.note(hit)
        },
      })
    )
      return
    return beginDrag(e, target)
  }
}
