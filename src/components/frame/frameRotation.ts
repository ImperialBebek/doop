import { pointerAngle, rotatedBy } from '../../../shared/frameRotation'
import { framePageId } from '../../../shared/pages'
import type { Frame } from '../../../shared/types'
import { recordUpdate } from '../../lib/history'
import { beginFrameSectionDrag } from '../../lib/sectionEdits'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { resolvePointerAction } from '../../lib/tools'
import { isTemporaryFrame } from './frameDuplicate'
import type { SendDrag } from './useFrameDrag'
import { commitFrameGesture } from '../../lib/frameMutations'

interface RotationOptions {
  frame: Frame
  surfaceRef: React.RefObject<HTMLDivElement | null>
  setDragging: (dragging: boolean) => void
  sendDrag: SendDrag
  clearHover: () => void
  dropPick: () => void
}

/** A press on a rotate zone outside a corner: the frame turns about its
 *  centre with the pointer, Shift snapping to 15°, and the turn is saved
 *  once on release as one undo step. Esc puts the frame back. */
export function startFrameRotation(
  e: React.PointerEvent<HTMLDivElement>,
  { frame, surfaceRef, setDragging, sendDrag, clearHover, dropPick }: RotationOptions,
) {
  const s = useStore.getState()
  const action = resolvePointerAction({
    tool: s.tool,
    target: 'frame',
    button: e.button,
    pointerType: e.pointerType,
    spaceHeld: s.panMode,
  })
  if (action !== 'frame-drag' || frame.locked || !canEditOpenCanvas(s)) return
  e.stopPropagation()
  e.preventDefault()
  if (!s.selectedIds.includes(frame.id)) s.select(frame.id)
  const surface = surfaceRef.current
  if (!surface) return
  /* the rotation's centre is the frame's centre, which the turned box's
       bounds share whatever the rotation */
  const box = surface.getBoundingClientRect()
  const center = { x: box.left + box.width / 2, y: box.top + box.height / 2 }
  const sectionDrag = beginFrameSectionDrag([frame])
  const startRotation = frame.rotation ?? 0
  const startAngle = pointerAngle(center, { x: e.clientX, y: e.clientY })
  setDragging(true)
  clearHover()
  let cancelled = false
  const pageId = s.activePageId
  const framePage = s.canvas ? framePageId(s.canvas, frame) : undefined
  let unsubscribe = () => {}
  const stop = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', cancel)
    window.removeEventListener('keydown', onKey, true)
    unsubscribe()
    sectionDrag?.clear()
    setDragging(false)
  }
  const cancel = () => {
    if (cancelled) return
    cancelled = true
    stop()
    useStore.getState().patchFrameLocal(frame.id, { rotation: startRotation })
    sendDrag(frame.id, {
      id: frame.id,
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
      rotation: startRotation,
    })
  }
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') cancel()
  }
  function onMove(ev: PointerEvent) {
    if (ev.pointerId !== e.pointerId) return
    const angle = pointerAngle(center, { x: ev.clientX, y: ev.clientY })
    const rotation = rotatedBy(startRotation, startAngle, angle, { snap: ev.shiftKey })
    sectionDrag?.update('move')
    useStore.getState().patchFrameLocal(frame.id, { rotation })
    const f = useStore.getState().canvas?.frames.find((x) => x.id === frame.id)
    if (f) sendDrag(f.id, { id: f.id, x: f.x, y: f.y, width: f.width, height: f.height, rotation })
  }
  function onUp() {
    if (cancelled) return
    stop()
    const live = useStore.getState().canvas?.frames.find((x) => x.id === frame.id)
    /* a frame gone from the store (deleted by a peer) has nothing to save */
    if (!live) return
    const rotation = live.rotation ?? 0
    /* a click leaves the frame as it was: nothing to save */
    if (rotation === startRotation) return
    const before = { rotation: startRotation }
    if (isTemporaryFrame(frame.id)) recordUpdate(frame.id, before, { rotation }, true)
    else commitFrameGesture([{ frameId: frame.id, before, after: { rotation } }], true)
    dropPick()
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', cancel)
  window.addEventListener('keydown', onKey, true)
  /* leaving the page or the canvas, or the frame going (deleted, or moved
       to another page by a peer), ends the turn unsaved: a release later
       must not write to a frame no longer in view */
  unsubscribe = useStore.subscribe((state) => {
    const live = state.canvas?.frames.find((f) => f.id === frame.id)
    if (
      state.activePageId !== pageId ||
      state.canvas?.id !== frame.canvasId ||
      !live ||
      framePageId(state.canvas, live) !== framePage
    )
      cancel()
  })
}
