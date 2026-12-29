import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { rotateVector, turnedDropRect } from '../../../shared/frameRotation'
import type { Frame } from '../../../shared/types'
import { readCanvasLayout } from '../../hooks/use-mobile'
import { useCamera } from '../../lib/camera'
import { isCanvasElement } from '../../lib/drawing'
import { drawingDropFrame, moveDrawing } from '../../lib/drawingMove'
import type { ResizeHandle } from '../../lib/elementResize'
import { requestFrame } from '../../lib/frameBridge'
import { keepAnchorTurned, keepRatioAfterSnap, resizeFrameRect } from '../../lib/frameResize'
import { gesture } from '../../lib/gesture'
import { visibleGuides } from '../../lib/guides'
import { t as translate } from '../../lib/i18n'
import {
  imageHtml,
  imageResizeMode,
  imageShellBox,
  imageShellSrc,
  imageShellStyle,
  keepsRatio,
  pictureBox,
  pictureSize,
  resizedImage,
  type ImageBox,
} from '../../lib/imageCrop'
import { replayWithKeys, snapBypassHeld, swallowAltKeyupOnce } from '../../lib/keys'
import { standaloneSelector } from '../../lib/layerEdits'
import { framePageId } from '../../../shared/pages'
import { currentPageCanvas } from '../../lib/pages'
import { snapFrame } from '../../lib/snap'
import { useStore } from '../../lib/store'
import { tellEditFailed } from '../../lib/tellEditFailed'
import { throttle } from '../../lib/throttle'
import { sendWs } from '../../lib/ws'
import { designOffset } from './coordinates'
import { createDragCopies } from './frameDuplicate'
import { useDupModifier } from './frameModifiers'
import { startFrameRotation } from './frameRotation'
import { commitFrameGesture } from '../../lib/frameMutations'
import type { useFrameSelection } from './useFrameSelection'

type DragRect = { id: string; x: number; y: number; width: number; height: number; rotation?: number }
export type SendDrag = (id: string, rect: DragRect) => void
export type DragTarget = 'surface' | 'title' | ResizeHandle

interface FrameDragOptions {
  frame: Frame
  surfaceRef: React.RefObject<HTMLDivElement | null>
  clearHover: () => void
  selection: Pick<ReturnType<typeof useFrameSelection>, 'clickAt' | 'dismiss' | 'dropPick'>
}

export function useFrameDrag({
  frame,
  surfaceRef,
  clearHover,
  selection: { clickAt, dismiss, dropPick },
}: FrameDragOptions) {
  const [dragging, setDragging] = useState(false)
  /* a pasted image being resized: the picture as each move leaves it, drawn
     by a plain <img> over the frame while its document is hidden, so the
     drag never waits on the document (rewritten on every move, it caught up a
     beat late and stuttered). Its markup is written once, at the release, and
     the stand-in stays until the document shows that markup (`until`). */
  const [imageDrag, setImageDrag] = useState<{
    src: string
    box: ImageBox
    /* the image's own inline styles: opacity, corner radius, filters */
    style: Record<string, string>
    until?: string
  } | null>(null)
  /* a standalone shape on its way across the canvas shows as itself alone:
     no ring, grips or size badge until it is let go */
  const [shapeMoving, setShapeMoving] = useState(false)
  /* a standalone element dragged over a frame: the frame it would go into,
     highlighted in the world the way a drawing's drop target is */
  const [dropTarget, setDropTarget] = useState<{ frame: Frame; world: Element } | null>(null)
  /* ⌥-drag (duplicate): the original stays behind, the copy
     rides the cursor — the doubled cursor shows from the moment ⌥ is held */
  const [duping, setDuping] = useState(false)
  const dupKeyHeld = useDupModifier()

  /* one throttle per frame, so a group drag broadcasts every member —
     a single throttle would keep only the last frame written each tick */
  const dragSenders = useRef(new Map<string, (f: DragRect) => void>()).current
  function sendDrag(id: string, f: DragRect) {
    let send = dragSenders.get(id)
    if (!send) {
      send = throttle((r: DragRect) => {
        sendWs({
          type: 'frame:drag',
          frameId: r.id,
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
          ...(r.rotation !== undefined ? { rotation: r.rotation } : {}),
        })
      }, 50)
      dragSenders.set(id, send)
    }
    send(f)
  }

  function startRotate(e: React.PointerEvent<HTMLDivElement>) {
    startFrameRotation(e, { frame, surfaceRef, setDragging, sendDrag, clearHover, dropPick })
  }

  function beginDrag(e: React.PointerEvent<HTMLDivElement>, origin: DragTarget) {
    const s = useStore.getState()
    const probeOnClick = origin === 'surface'
    const panelOnClick = origin === 'title'
    const mode = probeOnClick || panelOnClick ? 'move' : 'resize'
    const handle = probeOnClick || panelOnClick ? 'se' : origin
    e.stopPropagation()
    e.preventDefault()
    /* ⌥-drag duplicates, read live through the gesture: while
       ⌥ is held a copy of every dragged frame shows at its origin, and the
       chord at release decides — held: the originals stay put and new frames
       land where the drag ended; off: a plain move. Nothing is written or
       broadcast for the copies before the release */
    let altHeld = mode === 'move' && e.altKey
    let altSeen = altHeld
    /* ⇧-click on the surface of the one selected frame adds the element
       under the pointer to the picked set (or drops it) once the press
       turns out to be a click; elsewhere plain ⇧-click adds the frame to
       (or drops it from) the selection, and a dropped frame does not start
       a drag */
    const togglesElement =
      mode === 'move' &&
      probeOnClick &&
      e.shiftKey &&
      !e.altKey &&
      s.selectedIds.length === 1 &&
      s.selectedIds[0] === frame.id
    if (togglesElement) {
      /* the frame stays selected: a drag moves it, a click picks */
    } else if (mode === 'move' && e.shiftKey && !e.altKey) {
      s.toggleSelect(frame.id, { keepInspector: panelOnClick })
      if (!useStore.getState().selectedIds.includes(frame.id)) return
    } else if (!useStore.getState().selectedIds.includes(frame.id)) {
      /* clicking a frame already in a group keeps the group — the drag
         moves all of them */
      const panelShowing = useStore.getState().elementPanelOpen && !!useStore.getState().selectedElement
      /* Selection changes on press. Keep the Inspector mounted through
         release, when a title click would otherwise open it again. */
      s.select(frame.id, { keepInspector: panelOnClick })
      /* a standalone shape is the whole of its shell: with the element panel
         up, the press picks it at once, so the panel swaps to it in place
         instead of closing until the click's probe answers a beat later */
      const shape = panelShowing && mode === 'move' && probeOnClick ? standaloneSelector(frame) : null
      if (shape) useStore.getState().pickElement({ frameId: frame.id, selector: shape })
    } else if (panelOnClick && useStore.getState().selectedElement?.frameId === frame.id) {
      /* grabbing the title bar while one of its elements is picked means
         "the whole frame now" — drop the element selection */
      dropPick()
    }
    setDragging(true)
    clearHover()
    const start = { x: e.clientX, y: e.clientY }
    const off = designOffset(e, frame.rotation)
    const orig = { x: frame.x, y: frame.y, width: frame.width, height: frame.height }
    /* the drag's baseline: finger position and frame rect the deltas are
       measured from. Starts at pointer-down, and re-anchors while a pinch
       owns the finger so the drag resumes from where the finger is (and at
       the zoom it is now) rather than jumping by the pinch's displacement */
    let base = { x: start.x, y: start.y, rect: orig }
    let moved = false
    /* a pasted image resizes three ways: scaled with its box, cropped with ⌘
       (Ctrl elsewhere), squished with ⌃ on a Mac, decided live from the keys */
    const origHtml = frame.html
    const imageAtPress = mode === 'resize' ? imageShellBox(origHtml, orig) : null
    const imageSrc = imageAtPress ? imageShellSrc(origHtml) : null
    const imageStyle = imageAtPress ? imageShellStyle(origHtml) : {}
    const sizeOf = pictureSize(imageSrc)
    /* where the picture itself is drawn at the press, which a squish stretches
       over; asked again on each move until the picture's size is known */
    let squishFrom: ImageBox | null = null
    let imageNow: ImageBox | null = null
    /* where the pointer let go, for a standalone element dropped on a frame */
    let last = { x: start.x, y: start.y }
    const stage = e.currentTarget.closest('.stage')
    if (altHeld) setDuping(true)
    /* a move carries every selected frame along (locked ones stay put — a
       Layers-panel selection may hold one); a resize is this frame only */
    const frames = currentPageCanvas()?.frames ?? []
    const selectedIds = mode === 'move' ? useStore.getState().selectedIds : [frame.id]
    const group = frames
      .filter((f) => selectedIds.includes(f.id) && !f.locked)
      .map((f) => ({ id: f.id, orig: { x: f.x, y: f.y, width: f.width, height: f.height } }))
    const groupIds = new Set(group.map((g) => g.id))
    const world = stage?.querySelector('.world') ?? null
    /* a standalone element is one thing on the canvas: a drag of it alone
       can land in a frame, and can be called off */
    const standaloneMove = mode === 'move' && isCanvasElement(frame.html) && group.length === 1 && !!stage
    const toWorld = (clientX: number, clientY: number) => {
      const box = stage!.getBoundingClientRect()
      const vp = useCamera.getState().viewport
      return { x: (clientX - box.left - vp.x) / vp.zoom, y: (clientY - box.top - vp.y) / vp.zoom }
    }
    let target: Frame | null = null
    let cancelled = false

    const copies = createDragCopies(frames, group, sendDrag)
    const setAlt = (held: boolean) => {
      if (held) altSeen = true
      if (held === altHeld) return
      altHeld = held
      if (mode === 'move') setDuping(held)
      copies.sync(altHeld && moved)
    }
    const { activePageId: pageId, canvas } = useStore.getState()
    const framePage = canvas && framePageId(canvas, frame)
    let unsubscribe = () => {}
    /* Escape, a cancelled pointer or a page change puts the element back
       where it was: nothing is saved and nothing enters a frame */
    const cancel = (ev?: PointerEvent) => {
      if (cancelled || (ev && ev.pointerId !== e.pointerId)) return
      cancelled = true
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keyup', onKey, true)
      unsubscribe()
      if (imageAtPress) setImageDrag(null)
      const current = useStore.getState().canvas
      for (const g of group) {
        if (current?.id !== frame.canvasId || !current.frames.some((f) => f.id === g.id)) continue
        useStore.getState().patchFrameLocal(g.id, g.orig)
        /* peers followed the drag's broadcasts: they follow it back too */
        sendDrag(g.id, { id: g.id, ...g.orig })
      }
      /* nothing was ever written for the copies: the local stand-ins just go */
      copies.remove()
      setDragging(false)
      setShapeMoving(false)
      if (altHeld) setDuping(false)
      useStore.getState().setSnapGuides([])
      setDropTarget(null)
    }
    const onKey = (ev: KeyboardEvent) => {
      /* Ctrl pressed or let go mid-drag frees or snaps the frame at once, its
         guide going or coming back with it */
      const replays =
        ev.key === 'Control' || (mode === 'resize' && (ev.key === 'Meta' || ev.key === 'Alt' || ev.key === 'Shift'))
      if (replays && !ev.repeat && moved)
        onMove(replayWithKeys({ pointerId: e.pointerId, clientX: last.x, clientY: last.y }, ev))
      /* ⌥ resizes from the centre: its release is heard here, not by the menu bar */
      if (mode === 'resize' && ev.key === 'Alt') ev.preventDefault()
      if (ev.key === 'Escape') return cancel()
      if (mode !== 'move') return
      if (ev.key === 'Alt') {
        /* a release heard for itself: without this the menu bar takes it */
        ev.preventDefault()
        setAlt(ev.type === 'keydown')
      }
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keyup', onKey, true)
    window.addEventListener('pointercancel', cancel)
    unsubscribe = useStore.subscribe((state, previous) => {
      if (state.activePageId !== pageId || state.canvas?.id !== frame.canvasId) return cancel()
      if (mode === 'resize' && state.canvas.frames !== previous.canvas?.frames) {
        const live = state.canvas.frames.find((f) => f.id === frame.id)
        if (!live || framePageId(state.canvas, live) !== framePage) cancel()
      }
    })

    function onMove(ev: PointerEvent) {
      if (cancelled || ev.pointerId !== e.pointerId) return
      /* a second finger turns the gesture into a pinch: the frame stays put */
      if (gesture.pinching) {
        const cur = useStore.getState().canvas?.frames.find((x) => x.id === frame.id)
        base = { x: ev.clientX, y: ev.clientY, rect: cur ? { ...cur } : base.rect }
        return
      }
      if (Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y) > 4) moved = true
      if (standaloneMove && moved) setShapeMoving(true)
      last = { x: ev.clientX, y: ev.clientY }
      if (mode === 'move') {
        setAlt(ev.altKey)
        copies.sync(altHeld && moved)
      }
      const zoom = useCamera.getState().viewport.zoom
      const dx = (ev.clientX - base.x) / zoom
      const dy = (ev.clientY - base.y) / zoom
      const from = base.rect
      /* a turned frame's grips pull along its own axes: the travel is turned
         back by its rotation, and the far corner stays where it was */
      const turn = mode === 'resize' ? (frame.rotation ?? 0) : 0
      const pull = rotateVector({ x: dx, y: dy }, -turn)
      /* ⌥ resizes from the centre; a turned frame turns about
         its centre, so that one needs no re-anchoring */
      /* a pasted image keeps its proportions unless squished or cropped */
      const keepRatio = ev.shiftKey || (!!imageAtPress && keepsRatio(imageResizeMode(ev)))
      const resized =
        mode === 'resize'
          ? resizeFrameRect(handle, from, { dx: pull.x, dy: pull.y }, { keepRatio, fromCenter: ev.altKey })
          : null
      const raw =
        mode === 'move' || !resized
          ? { ...from, x: Math.round(from.x + dx), y: Math.round(from.y + dy) }
          : ev.altKey
            ? resized
            : keepAnchorTurned(handle, from, resized, turn)
      /* edges pull onto neighbouring frames' edges/centers and the page's
         ruler guides; Ctrl (on a Mac too) held mid-drag drags
         free — ⌥ is the duplicate chord on a move now, so the bypass
         is no longer its — and a resize still answers to ⌥ as well. Frames
         riding along in the group are not neighbours, and neither is a
         hidden frame — there is nothing on the stage to line up with. */
      const others = currentPageCanvas()?.frames.filter((f) => !f.hidden && !groupIds.has(f.id)) ?? []
      /* a turned frame's edges lie along nothing: no snapping while resizing it */
      const free = (mode === 'move' ? snapBypassHeld(ev) : ev.altKey || (!imageAtPress && snapBypassHeld(ev))) || !!turn
      let snapped = free ? { ...raw, guides: [] } : snapFrame(mode, raw, others, zoom, visibleGuides(), handle)
      /* with Shift the ratio wins: the snapped axis leads, the other follows */
      if (mode === 'resize' && keepRatio && !free) snapped = keepRatioAfterSnap(handle, from, raw, snapped)
      /* the guides and every frame of the group change in one store update: each one
         has every subscriber on the canvas check again */
      if (mode === 'move') {
        /* the snapped delta of the dragged frame moves the whole group */
        const sdx = snapped.x - orig.x
        const sdy = snapped.y - orig.y
        const patches = Object.fromEntries(group.map((g) => [g.id, { x: g.orig.x + sdx, y: g.orig.y + sdy }]))
        useStore.getState().patchFramesLocal(patches, snapped.guides)
      } else {
        const { x, y, width, height } = snapped
        if (imageAtPress && imageSrc) {
          const fit = imageResizeMode(ev)
          if (fit === 'squish') squishFrom ??= pictureBox(imageAtPress, orig, sizeOf())
          const box = resizedImage(imageAtPress, orig, { x, y, width, height }, fit, {
            rotation: frame.rotation ?? 0,
            squishFrom,
          })
          imageNow = box
          /* the stand-in's box is in percentages of the frame, so both land in
             one render: the store renders its change at once and this state's
             a render later, which drew a crop against the old size, a jitter */
          flushSync(() => {
            setImageDrag({ src: imageSrc, box, style: imageStyle })
            useStore.getState().patchFramesLocal({ [frame.id]: { x, y, width, height } }, snapped.guides)
          })
        } else useStore.getState().patchFramesLocal({ [frame.id]: { x, y, width, height } }, snapped.guides)
      }
      const live = useStore.getState().canvas?.frames ?? []
      for (const g of group) {
        const f = live.find((x) => x.id === g.id)
        if (f) sendDrag(f.id, { id: f.id, x: f.x, y: f.y, width: f.width, height: f.height })
      }
      if (standaloneMove && moved) {
        const next = drawingDropFrame(toWorld(ev.clientX, ev.clientY), frame.id)
        if (next?.id !== target?.id) {
          target = next
          setDropTarget(next && world ? { frame: next, world } : null)
        }
      }
    }
    function onUp(ev?: PointerEvent) {
      if (cancelled || (ev && ev.pointerId !== e.pointerId)) return
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keyup', onKey, true)
      unsubscribe()
      setDropTarget(null)
      setDragging(false)
      setShapeMoving(false)
      if (altHeld) setDuping(false)
      useStore.getState().setSnapGuides([])
      if (altSeen) swallowAltKeyupOnce()
      const live = useStore.getState().canvas?.frames ?? []
      /* a standalone element let go over a frame goes into that frame, as a
         drawing dragged there does; its own position is not saved, the
         transfer takes it from where it is now */
      if (standaloneMove && moved) {
        const into = drawingDropFrame(toWorld(last.x, last.y), frame.id)
        const current = live.find((x) => x.id === frame.id)
        if (into && current && !altHeld) {
          const box = { x: current.x, y: current.y, width: current.width, height: current.height }
          /* written into the frame's document, so carried through its turn */
          const rect = turnedDropRect(box, box, current, into)
          /* the transfer starts from where the element was before the drag,
             so undo puts it back there rather than where it was let go */
          useStore.getState().patchFrameLocal(frame.id, orig)
          const pressed = { ...current, ...orig }
          /* a drawn shape's transform-aware geometry comes from its document,
             so it keeps its rotation and scale inside the frame; a lifted
             element has none and is placed by its box */
          void requestFrame(frame.id, 'doop:drawing-hit', {
            /* probed at its centre: a rotated shape leaves its corners empty */
            x: current.width / 2,
            y: current.height / 2,
            standalone: true,
          })
            .then((reply) => {
              const hit = reply?.hit ?? undefined
              return moveDrawing(pressed, undefined, rect, into.id, hit)
            })
            .catch((err: unknown) => {
              useStore.getState().patchFrameLocal(frame.id, orig)
              const what = translate('stage.moveElementFailed')
              tellEditFailed(what, {
                error: err,
                frameId: frame.id,
                canvasId: frame.canvasId,
                says: err instanceof Error ? err.message : what,
              })
            })
          dropPick()
          return
        }
      }
      if (mode === 'move' && altHeld && moved) {
        copies.commit(live)
        dismiss()
        return
      }
      /* ⌥ off at release: the copies were never real, and the stand-ins go */
      copies.remove()
      /* the resized image's markup lands now, once */
      if (imageNow && imageSrc) {
        const html = imageHtml(origHtml, imageNow)
        if (html !== origHtml) {
          useStore.getState().patchFrameLocal(frame.id, { html })
          setImageDrag({ src: imageSrc, box: imageNow, style: imageStyle, until: html })
        } else setImageDrag(null)
      }
      const updates: {
        frameId: string
        before: typeof orig & { html?: string }
        after: typeof orig & { html?: string }
      }[] = []
      /* a click leaves every frame where it was: nothing to save, and no
         update for the room to announce. A drag under the click threshold
         still changed the frame on every move, so what counts is the rect */
      for (const g of group) {
        const f = live.find((x) => x.id === g.id)
        if (!f) continue
        const rect = { x: f.x, y: f.y, width: f.width, height: f.height }
        /* a cropped or squished image saves its markup with its box, one step */
        const html = useStore.getState().canvas?.frames.find((x) => x.id === f.id)?.html ?? f.html
        const reshaped = !!imageAtPress && f.id === frame.id && html !== origHtml
        if (
          !reshaped &&
          rect.x === g.orig.x &&
          rect.y === g.orig.y &&
          rect.width === g.orig.width &&
          rect.height === g.orig.height
        )
          continue
        const after = reshaped ? { ...rect, html } : rect
        const before = reshaped ? { ...g.orig, html: origHtml } : g.orig
        updates.push({ frameId: f.id, before, after })
      }
      commitFrameGesture(updates)
      /* Keep the group through a drag. Only a plain click narrows it to
         the pressed frame, and only if the selection hasn't moved on. */
      if (!moved && probeOnClick && useStore.getState().selectedIds === selectedIds) {
        if (selectedIds.length > 1 && !e.shiftKey && !e.altKey) s.select(frame.id)
        void clickAt(off, togglesElement ? 'toggle' : 'pick')
      }
      /* a moved frame carries its picked element along, so the pick (and
         the panel showing it) stays; a press on a layer that cannot move
         lands here too, and must not close the panel it was meant for. A
         resize reflows the document under the outline, so it lets go. */
      else if (moved && mode === 'move') dismiss()
      else if (moved) dropPick()
      /* a click (no drag) on the frame name opens the details panel, unless
         the person closed it; a phone has no rail to reopen it from, so there
         the name is the way back and opens the slot again */
      if (!moved && panelOnClick) {
        const s = useStore.getState()
        if (readCanvasLayout() === 'phone') s.openInspector()
        else s.showInspector()
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return { move: onMove, up: onUp }
  }

  return { dragging, shapeMoving, dropTarget, imageDrag, duping, dupKeyHeld, beginDrag, startRotate }
}
