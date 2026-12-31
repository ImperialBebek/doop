import type { PointerEvent as ReactPointerEvent } from 'react'
import type { Frame } from '../../../../shared/types'
import type { HitInfo } from '../../../frame-runtime/hit'
import { useCamera } from '../../../lib/camera'
import { isCanvasElement } from '../../../lib/drawing'
import type { FrameSession } from '../../../lib/frameSession'
import { gesture } from '../../../lib/gesture'
import { snapGuidesFor } from '../../../lib/guides'
import { replayWithKeys, snapBypassHeld, swallowAltKeyupOnce } from '../../../lib/keys'
import { standaloneSelector } from '../../../lib/layers'
import { printSnapGuides } from '../../../lib/printGuides'
import { snapFrame } from '../../../lib/snap'
import { holdSelection, pickedSelectors, useStore } from '../../../lib/store'
import { dragSpace } from './dragSpace'
import type { ElementDrag, Held, Landing, Place } from './elementDrag'
import { pressedElement } from './pressedElement'
import type { useMoveMarks } from './useMoveMarks'

/* how far a press travels before it is a drag, and how near and soon a second click makes a double-click */
const SLOP_PX = 4
const DOUBLE_CLICK_MS = 400

type Press = ReactPointerEvent<HTMLDivElement>

/** What one press on a frame's elements leaves for the next. */
export interface PressMemory {
  /** the press under way, a released click still waiting for its hit test included */
  press: { cancel: () => void; selectionHandled: Promise<boolean> } | null
  /** the last drag's save */
  saving: Promise<void>
  lastClick: { selector: string; at: number; x: number; y: number } | null
}

export interface PressHandlers {
  /** takes the press back: there is no element here to move */
  fallback: (press: Press, move: PointerEvent | null, released: boolean) => void
  /** `picked`: this frame's picked layers as the second press found them */
  onDoubleClick: (selector: string, picked: string[]) => void
  onLayerHit: (hit: HitInfo) => void
}

interface MoveOptions extends PressHandlers {
  frame: Frame
  session: FrameSession
  marksOf: ReturnType<typeof useMoveMarks>['marksOf']
  memory: PressMemory
}

type State = ReturnType<typeof useStore.getState>

/** Whether the press is for an element of the frame, and not for the frame itself. */
function pressTakes(e: Press, frame: Frame, s: State, shell: string | null): boolean {
  const pickedHere = s.selectedElement?.frameId === frame.id
  /* ⌥-drag with a layer of this frame picked copies the layer, not the
     frame (every picked layer, when the press is on one of several) */
  if ((e.altKey && !pickedHere) || !e.isPrimary) return false
  if (!e.shiftKey && s.selectedIds.includes(frame.id) && s.selectedIds.length > 1) return false
  /* a standalone element is moved like a frame — live under the pointer,
     snapping to guides, one undo step — by the frame drag, which hands a
     drop over a frame on to moveDrawing; once a layer inside it is picked
     (a group entered), a press inside is that level's, as in a frame */
  if (!isCanvasElement(frame.html)) return true
  return pickedHere && !!shell && pickedSelectors(s).some((selector) => selector !== shell)
}

/** Whether the frame is still as it was pressed, on the page it was pressed on. */
function frameUnchanged(frame: Frame, pageId: State['activePageId'], now: State): boolean {
  const live = now.canvas?.frames.find((f) => f.id === frame.id)
  return (
    now.canvas?.id === frame.canvasId &&
    now.activePageId === pageId &&
    now.tool === 'select' &&
    !now.panMode &&
    !!live &&
    !live.locked &&
    !live.hidden &&
    live.html === frame.html &&
    live.x === frame.x &&
    live.y === frame.y &&
    live.width === frame.width &&
    live.height === frame.height
  )
}

/** Follow a press on a frame's surface that may move an element in it. Hit testing happens inside the iframe:
 *  pointer events are buffered while it answers, so even a fast drag follows the visible element under the
 *  press. False when the press is not for an element. */
export function startElementMove(
  e: Press,
  { frame, session, marksOf, memory, fallback, onDoubleClick, onLayerHit }: MoveOptions,
): boolean {
  if (!frame.html) return false
  const s = useStore.getState()
  const standalone = isCanvasElement(frame.html)
  const shell = standalone ? standaloneSelector(frame) : null
  if (!pressTakes(e, frame, s, shell)) return false
  const surface: HTMLDivElement = e.currentTarget
  const stage = surface.closest('.stage')
  const world = stage?.querySelector('.world')
  if (!stage || !world) return false

  const press: Press = {
    ...e,
    currentTarget: surface,
    preventDefault: () => e.preventDefault(),
    stopPropagation: () => e.stopPropagation(),
  }
  e.preventDefault()
  e.stopPropagation()
  memory.press?.cancel()

  const { pointerId, clientX: startX, clientY: startY } = e
  const { activePageId, selectedIds } = s
  const picked = s.selectedElement?.frameId === frame.id ? pickedSelectors(s) : []
  const space = dragSpace(surface, stage, frame)
  const marks = marksOf(world, space.corner)
  const drag: ElementDrag = {
    frame,
    session,
    space,
    marks,
    origin: space.toWorld(startX, startY),
    before: memory.saving,
    copying: e.altKey,
    moved: false,
    closed: false,
    unchanged: () => frameUnchanged(frame, activePageId, useStore.getState()),
    cancel: () => close(),
  }
  const { origin } = drag
  let held: Held | null = null
  let movable = false
  let lastMove: PointerEvent | null = null
  let released: PointerEvent | null = null
  let selectionHandled = false
  const stands = holdSelection()
  let altSeen = drag.copying
  const listening = new AbortController()

  // Shift clicks and hits without a movable layer select through the frame.
  // Handing the press back is a completed hit test, even though we cancel the move.
  function passToFrame(move: PointerEvent | null) {
    selectionHandled = true
    fallback(press, move, !!released)
  }
  function pickHeld() {
    if (selectionHandled) return
    selectionHandled = true
    /* the hit test answers after the press, on a busy page after the
       release: a pick made in between is newer than this press and stays
       (a double-click that went into a group, which this would pick back) */
    if (!stands()) return
    useStore.getState().select(frame.id)
    held?.pick()
  }
  /* ⌥ is read live through the drag: it starts as the press's chord and
     follows every pointermove and key event after it */
  function setCopying(copying: boolean) {
    drag.copying = copying
    if (movable) held?.syncCopies()
  }

  function close({ commit = false, landed }: Landing = {}) {
    if (drag.closed) return
    drag.closed = true
    unsubscribe()
    listening.abort()
    if (surface.hasPointerCapture(pointerId)) surface.releasePointerCapture(pointerId)
    memory.press = null
    if (altSeen) swallowAltKeyupOnce()
    if (landed) void landed.then(marks.end)
    else marks.end()
    marks.copies(null)
    marks.drop(null)
    useStore.getState().setSnapGuides([])
    memory.saving = held?.end(commit) ?? memory.saving
  }

  function onMove(ev: PointerEvent) {
    if (ev.pointerId !== pointerId || drag.closed) return
    /* the press is over once released, even while its hit test is still
       out: the pointer travelling on to the next press must not turn a slow
       click into a drag that moves (and saves) the element it clicked */
    if (released && ev !== released) return
    lastMove = ev
    if (gesture.pinching) return close()
    if (!drag.moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < SLOP_PX) return
    drag.moved = true
    if (!held || !movable) return
    pickHeld()
    marks.moving()
    if (ev.altKey) altSeen = true
    setCopying(ev.altKey)
    const point = space.toWorld(ev.clientX, ev.clientY)
    /* Shift holds an axis, except while the ⌥ duplicate chord is held */
    let still: 'x' | 'y' | null = null
    if (ev.shiftKey && !drag.copying) {
      still = Math.abs(point.x - origin.x) >= Math.abs(point.y - origin.y) ? 'y' : 'x'
      point[still] = origin[still]
    }
    const place: Place = (start, targets) => {
      const rect = { ...start, x: start.x + point.x - origin.x, y: start.y + point.y - origin.y }
      /* edges and center pull onto the ruler guides (Ctrl — on a Mac too —
         held mid-drag moves freely); an axis Shift holds still stays held */
      const guides = [...snapGuidesFor(frame.id), ...printSnapGuides(frame)]
      const snapped = snapBypassHeld(ev)
        ? null
        : snapFrame('move', rect, targets, useCamera.getState().viewport.zoom, guides)
      useStore.getState().setSnapGuides(snapped?.guides.filter((g) => (g.axis === 'v' ? 'x' : 'y') !== still) ?? [])
      if (!snapped) return rect
      return { ...rect, x: still === 'x' ? rect.x : snapped.x, y: still === 'y' ? rect.y : snapped.y }
    }
    held.follow(point, place)
  }

  function onUp(ev: PointerEvent) {
    if (ev.pointerId !== pointerId || drag.closed) return
    released = ev
    onMove(ev)
    if (drag.closed || !held) return
    close(drag.moved && movable ? held.release() : {})
    if (!drag.moved) click(held, ev)
    else memory.lastClick = null
  }
  function click({ ownClick, selector }: Held, { timeStamp: at, clientX: x, clientY: y }: PointerEvent) {
    const last = memory.lastClick
    memory.lastClick = null
    /* a Shift press remains a selection toggle until it actually drags, and
       other clicks and double-clicks keep to the frame's probe */
    if (press.shiftKey || !ownClick) return passToFrame(null)
    if (last?.selector === selector && at - last.at < DOUBLE_CLICK_MS && Math.hypot(x - last.x, y - last.y) < SLOP_PX)
      onDoubleClick(selector, picked)
    else memory.lastClick = { selector, at, x, y }
  }

  function onCancel(ev: PointerEvent) {
    if (ev.pointerId === pointerId) close()
  }
  function onKey(ev: KeyboardEvent) {
    /* Ctrl pressed or let go mid-drag frees or snaps the layer at once,
       its guide going or coming back with it */
    if (ev.key === 'Control') {
      if (!ev.repeat && drag.moved && lastMove && !released) onMove(replayWithKeys(lastMove, ev))
      return
    }
    if (ev.key === 'Alt') {
      /* a release heard for itself: without this the menu bar takes it */
      ev.preventDefault()
      setCopying(ev.type === 'keydown')
      return
    }
    if (ev.key !== 'Escape') return
    ev.preventDefault()
    ev.stopImmediatePropagation()
    close()
  }

  const unsubscribe = useStore.subscribe((next) => {
    /* A released click still waiting for its hit must not replay over
       a newer frame selection. pickHeld marks its own selection first. */
    const pickedElsewhere = released && !drag.moved && !selectionHandled && next.selectedIds !== selectedIds
    if (pickedElsewhere || !frameUnchanged(frame, activePageId, next)) close()
  })
  surface.setPointerCapture(pointerId)
  const { signal } = listening
  window.addEventListener('pointermove', onMove, { signal })
  window.addEventListener('pointerup', onUp, { signal })
  window.addEventListener('pointercancel', onCancel, { signal })
  window.addEventListener('keydown', onKey, { capture: true, signal })
  window.addEventListener('keyup', onKey, { capture: true, signal })
  window.addEventListener('blur', () => close(), { signal })
  surface.addEventListener('lostpointercapture', (ev) => !released && onCancel(ev), { signal })

  const hitTest = pressedElement(drag, { standalone, shell, picked, onHit: onLayerHit }).then((pressed) => {
    if (drag.closed) return
    if (!pressed) return close()
    if (pressed === 'frame') {
      close()
      return passToFrame(lastMove)
    }
    held = pressed.held
    movable = !pressed.still
    if (!press.shiftKey) pickHeld()
    if (lastMove) onMove(lastMove)
    if (released) onUp(released)
  })
  memory.press = { cancel: () => close(), selectionHandled: hitTest.then(() => selectionHandled) }
  return true
}
