import { prepareCaptureStyles, captureLoadFailed } from '../lib/captureStyleAssets'
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { HitInfo } from '../frame-runtime/hit'
import { composeFrame } from '../lib/frameCompose'
import type { FrameSession } from '../lib/frameSession'
import { frameDesignPoint, frameWorldPoint, rotateVector, turnedDropRect } from '../../shared/frameRotation'
import { createPortal } from 'react-dom'
import type { Frame } from '../../shared/types'
import { isCanvasElement } from '../lib/drawing'
import { linkedLayers, standaloneSelector } from '../lib/layerTargets'
import { elementPath } from '../../shared/elementPath'
import { outermostSelectors } from '../lib/layers'
import {
  drawingDropFrame,
  drawingPreview,
  movableDrawing,
  moveDrawing,
  placeDrawing,
  type DrawingHit,
  type DrawingRect,
} from '../lib/drawingMove'
import {
  editElementGeometry,
  elementMoveTarget,
  inspectElement,
  requestFrame,
  showFrameDocument,
  styleGesture,
  type ElementInfo,
  type LayoutDrop,
} from '../lib/frameBridge'
import { gesture } from '../lib/gesture'
import { iframeBleed } from '../lib/frameBleed'
import { FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY, counterZoom, layoutZoomFor, MAX_ZOOM } from '../lib/layoutZoom'
import { visibleGuides } from '../lib/guides'
import { printSnapGuides } from '../lib/printGuides'
import { snapFrame } from '../lib/snap'
import { replayWithKeys, snapBypassHeld, swallowAltKeyupOnce } from '../lib/keys'
import { useT } from '../lib/i18n'
import {
  copyLayerOut,
  dropLayer,
  dropLayerCopy,
  isLayerLocked,
  layerCopyDocument,
  saveFrameHtml,
  styledCopies,
  styledCopy,
  type WorldRect,
} from '../lib/layerEdits'
import { currentPageCanvas } from '../lib/pages'
import { holdSelection, pickedSelectors, useStore } from '../lib/store'
import { useCamera } from '../lib/camera'
import { DOOP_ATTR } from '../../shared/doopAttrs'

interface Preview {
  rect: DrawingRect
  html: string
  target: Frame | null
  world: Element
  /** the gesture drawing it, so a finished drag cannot clear the next one's */
  owner: object
  /** the drawing in its frame, hidden once this copy has painted */
  selector: string
}

/* the copies an ⌥ drag leaves at the origin while ⌥ is held, one per
   dragged layer, each a document of its own */
interface OriginCopies {
  owner: object
  world: Element
  items: { rect: DrawingRect; document: string }[]
}

type Press = ReactPointerEvent<HTMLDivElement>
type Fallback = (press: Press, move: PointerEvent | null, released: boolean) => void

/** Hit testing happens inside the iframe. Buffer pointer events while it
 * answers so even a fast drag follows the visible element under the press. */
export function useElementMove(frame: Frame, session: FrameSession, layoutZoom: number) {
  const t = useT()
  const [preview, setPreview] = useState<Preview | null>(null)
  /* a document of its own: the canvas's token values and component styles go in */
  const previewHtml = preview?.html
  const previewDocument = useMemo(() => (previewHtml ? composeFrame(previewHtml) : ''), [previewHtml])
  const [originCopies, setOriginCopies] = useState<OriginCopies | null>(null)
  /* the gesture under way: its element's outline, grips and size badge stay
     hidden until it lands, so only the element itself shows */
  const [movingOwner, setMovingOwner] = useState<object | null>(null)
  const [layoutDrop, setLayoutDrop] = useState<{
    drop: LayoutDrop
    world: Element
    origin: { x: number; y: number }
  } | null>(null)
  const activePress = useRef<{ cancel: () => void; selectionHandled: Promise<boolean> } | null>(null)
  const hiddenBy = useRef<object | null>(null)
  const ended = useRef(new WeakSet<object>())
  const finishing = useRef<Promise<void>>(Promise.resolve())
  const lastClick = useRef<{ selector: string; at: number; x: number; y: number } | null>(null)
  useEffect(() => () => activePress.current?.cancel(), [])

  /* the drawing follows the pointer as a copy over the canvas (it may leave
     its frame, which clips), so the original is hidden while the copy shows */
  function hideDrawing(owner: object, selector: string) {
    if (ended.current.has(owner)) return
    hiddenBy.current = owner
    void requestFrame(frame.id, 'doop:drawing-moving', { selector })
  }
  function endPreview(owner: object) {
    ended.current.add(owner)
    setPreview((current) => (current?.owner === owner ? null : current))
    setMovingOwner((current) => (current === owner ? null : current))
    if (hiddenBy.current !== owner) return
    hiddenBy.current = null
    void requestFrame(frame.id, 'doop:drawing-moving', { selector: null })
  }

  function start(
    e: Press,
    fallback: Fallback,
    /* `picked`: this frame's picked layers as the second press found them */
    onDoubleClick: (selector: string, picked: string[]) => void,
    onLayerHit: (hit: HitInfo) => void,
  ): boolean {
    const s = useStore.getState()
    /* ⌥-drag with a layer of this frame picked copies the layer, not the
       frame (every picked layer, when the press is on one of several). The
       chord is read live through the drag: while ⌥ is held a copy shows at
       the origin, and ⌥ at release makes the copies land where the drag
       ended — the originals keep their ids, so their comments and links
       stay put */
    const duplicating = e.altKey && s.selectedElement?.frameId === frame.id
    if ((e.altKey && !duplicating) || !e.isPrimary || !frame.html) return false
    if (!e.shiftKey && s.selectedIds.includes(frame.id) && s.selectedIds.length > 1) return false
    const standalone = isCanvasElement(frame.html)
    const shell = standalone ? standaloneSelector(frame) : null
    /* a standalone element is moved like a frame — live under the pointer,
       snapping to guides, one undo step — by the frame drag, which hands a
       drop over a frame on to moveDrawing; once a layer inside it is picked
       (a group entered), a press inside is that level's, as in a frame */
    const entered =
      standalone &&
      s.selectedElement?.frameId === frame.id &&
      !!shell &&
      pickedSelectors(s).some((selector) => selector !== shell)
    if (standalone && !entered) return false
    const surface = e.currentTarget
    const stage = surface.closest('.stage')
    const world = stage?.querySelector('.world')
    if (!stage || !world) return false
    const toWorld = (clientX: number, clientY: number) => {
      const box = stage.getBoundingClientRect()
      const vp = useCamera.getState().viewport
      return { x: (clientX - box.left - vp.x) / vp.zoom, y: (clientY - box.top - vp.y) / vp.zoom }
    }
    const origin = toWorld(e.clientX, e.clientY)
    /* where the document sits inside the frame, in design px: the frame's
       border. Read off the iframe's centre, which a turned frame's bounds
       still share, rather than its top-left, which a turn moves */
    const iframe = surface.querySelector('iframe')
    const contentOffset = (() => {
      if (!iframe) return { x: 0, y: 0 }
      const b = iframe.getBoundingClientRect()
      const centre = frameDesignPoint(toWorld(b.left + b.width / 2, b.top + b.height / 2), frame)
      /* the iframe reaches its bleed margin past the document on every side */
      const margin = iframeBleed(iframe)
      return { x: centre.x - iframe.offsetWidth / 2 + margin, y: centre.y - iframe.offsetHeight / 2 + margin }
    })()
    /* the document's top-left corner on the canvas, for the layout drop marks */
    const contentOrigin = frameWorldPoint(contentOffset, frame)
    const press: Press = {
      ...e,
      currentTarget: surface,
      preventDefault: () => e.preventDefault(),
      stopPropagation: () => e.stopPropagation(),
    }
    e.preventDefault()
    e.stopPropagation()
    activePress.current?.cancel()
    const pageId = s.activePageId
    const owner = {}
    const pointerId = e.pointerId
    const startX = e.clientX
    const startY = e.clientY
    let closed = false
    let moved = false
    let lastMove: PointerEvent | null = null
    let released: PointerEvent | null = null
    let hit: DrawingHit | null = null
    let bounds: DrawingRect | null = null
    let rect: DrawingRect | null = null
    let html = ''
    let target: Frame | null = null
    let layer: HitInfo | null = null
    /* a drawn shape at the frame's top level moves as a layer, in place and in
       its stacking, while it is over its frame, and floats over the canvas
       only once it leaves, to land in another frame or on the canvas: a layer
       is lifted out of its parent only then. Its drawing hit holds
       the geometry that landing needs */
    let leaving: DrawingHit | null = null
    /* the rest of a multi-pick that holds the layer pressed: they travel with
       it, as one gesture and one undo step */
    let followers: string[] = []
    let layerReady: Promise<ElementInfo | null> | null = null
    let layerPoint: { x: number; y: number; pointerX: number; pointerY: number } | null = null
    let layerWork: Promise<void> = Promise.resolve()
    /* the point the last finished preview put the layer at */
    let appliedPoint: { x: number; y: number; pointerX: number; pointerY: number } | null = null
    let inFlight = false
    let selectionHandled = false
    const stands = holdSelection()
    /* ⌥ read live through the gesture: it starts as the press's chord and
       follows every pointermove and key event after it */
    let altHeld = duplicating
    let altSeen = duplicating
    /* the copy markup, worked out once: the pressed layer's copy is what a
       committed duplicate lands, the other picked layers' copies following */
    let copy: { selector: string; followers: string[]; html: string } | null = null
    /* the copies' document beside the originals, worked out once */
    let copyRefused = false
    const planCopy = () => {
      if (copy || copyRefused || !layer) return copy
      const pressed = layer.selector
      const pick = followers.length ? outermostSelectors(frame.html, [...followers, pressed]) : null
      /* a press inside another picked layer copies the layer pressed alone */
      const sources = pick?.includes(pressed) ? pick : [pressed]
      /* a locked layer is not copied, and as ⌘D does, it stops the copy of
         the pick it is in */
      copyRefused = sources.some((selector) => isLayerLocked(frame, selector))
      if (copyRefused) return copy
      const duplicated = styledCopies(frame.html, sources)
      if (!duplicated) return copy
      const at = sources.indexOf(pressed)
      copy = {
        html: duplicated.html,
        selector: duplicated.selectors[at]!,
        followers: duplicated.selectors.filter((_, i) => i !== at),
      }
      return copy
    }
    /* an ⌥ copy dragged past its frame's edge rides over the canvas as a
       floating preview (the frame would clip it) and lands where it is let
       go: in the frame under the pointer, else on the canvas */
    let dropOut: { rect: WorldRect; into: Frame | null } | null = null
    /* the original was put back at its origin for the drag's leg outside */
    let restoredOutside = false
    /* the layer's box on the canvas, around the spot its centre has in its
       (maybe turned) frame and unturned: a copy leaving the frame leaves
       the frame's turn behind */
    let canvasBox: DrawingRect | null = null
    const outsideBox = (hitLayer: HitInfo): DrawingRect => {
      if (canvasBox) return canvasBox
      const { width, height } = hitLayer.rect
      const centre = frameWorldPoint(
        { x: contentOffset.x + hitLayer.rect.x + width / 2, y: contentOffset.y + hitLayer.rect.y + height / 2 },
        frame,
      )
      canvasBox = { x: centre.x - width / 2, y: centre.y - height / 2, width, height }
      return canvasBox
    }
    let outsidePreview: string | null = null
    /* a drawn shape off its frame shows as the drawing path drew it: laid out
       from its untransformed geometry, so a turned shape keeps its size */
    const leavingPreview = (drawn: DrawingHit) => {
      const el = movableDrawing(frame, drawn.selector)
      if (!el) return null
      placeDrawing(el, drawn.rect, undefined, drawn.geometry)
      return drawingPreview(frame.html, elementPath(el), el)
    }
    /* the layer the floating copy hides, once it has been shown */
    let outsideHidden: string | null = null
    /* the frame and, once the hit test names the element, its parent and
       siblings, in world px */
    let snapTargets: DrawingRect[] = [frame]
    const toSnapTargets = (rects: DrawingRect[] | undefined) => [
      frame,
      ...(rects ?? []).map((r) => ({ ...r, x: frame.x + r.x, y: frame.y + r.y })),
    ]

    /* while ⌥ is held a copy of every dragged layer shows at its origin, each
       a floating copy of its own — the document itself is never touched for
       them, so they come and go with the chord without disturbing the
       gesture. A drawing dragged as one is simply shown again where it was */
    let dupOverlay = false
    /* the picked followers' boxes and copies, read once at the press */
    let followerOrigins: OriginCopies['items'] = []
    let drawingShown = false
    function syncDupOverlay() {
      if (!bounds) return
      if (hit && !layer) {
        const show = altHeld && moved && !closed
        if (show && !drawingShown && hiddenBy.current === owner) {
          drawingShown = true
          hiddenBy.current = null
          void requestFrame(frame.id, 'doop:drawing-moving', { selector: null })
        } else if (!show && drawingShown && !closed) {
          drawingShown = false
          hideDrawing(owner, hit.selector)
        }
        return
      }
      const want = altHeld && !!layer && !!bounds && moved && !dropOut && !closed
      if (want && !dupOverlay) {
        const doc = layerCopyDocument(frame.html, layer!.selector)
        if (!doc) return
        dupOverlay = true
        setOriginCopies({
          owner,
          world: world!,
          items: [{ rect: bounds!, document: composeFrame(doc) }, ...followerOrigins],
        })
      } else if (!want && dupOverlay) {
        dupOverlay = false
        setOriginCopies((current) => (current?.owner === owner ? null : current))
      }
    }
    function readFollowerOrigins() {
      if (!followers.length) return
      void Promise.all(followers.map((selector) => inspectElement(frame.id, selector))).then((infos) => {
        followerOrigins = infos.flatMap((info, i) => {
          const doc = info ? layerCopyDocument(frame.html, followers[i]!) : null
          return info && doc
            ? [
                {
                  rect: { ...info.rect, x: frame.x + info.rect.x, y: frame.y + info.rect.y },
                  document: composeFrame(doc),
                },
              ]
            : []
        })
        if (dupOverlay) {
          dupOverlay = false
          syncDupOverlay()
        }
      })
    }
    function setAlt(held: boolean) {
      if (held === altHeld) return
      altHeld = held
      syncDupOverlay()
    }

    // Shift clicks and hits without a movable layer select through the frame.
    // Handing the press back is a completed hit test, even though we cancel the move.
    function passToFrame(move: PointerEvent | null) {
      selectionHandled = true
      fallback(press, move, !!released)
    }
    function pickHit() {
      if (selectionHandled) return
      selectionHandled = true
      /* the hit test answers after the press, on a busy page after the
         release: a pick made in between is newer than this press and stays
         (a double-click that went into a group, which this would pick back) */
      if (!stands()) return
      useStore.getState().select(frame.id)
      if (layer) {
        /* a drag of one of several picked layers keeps the pick, the pressed
           layer now its primary */
        if (followers.length) useStore.getState().pickElements(frame.id, [...followers, layer.selector])
        else useStore.getState().pickElement({ frameId: frame.id, selector: layer.selector })
        onLayerHit(layer)
      } else if (hit && !standalone) useStore.getState().pickElement({ frameId: frame.id, selector: hit.selector })
    }

    function sourceUnchanged(next = useStore.getState()) {
      const live = next.canvas?.frames.find((f) => f.id === frame.id)
      return (
        next.canvas?.id === frame.canvasId &&
        next.activePageId === pageId &&
        next.tool === 'select' &&
        !next.panMode &&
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

    function updateLayer(info: ElementInfo | null) {
      const state = useStore.getState()
      const live = state.canvas?.frames.find((f) => f.id === frame.id)
      if (info && layer && live?.html === frame.html && state.selectedElement?.selector === layer.selector)
        onLayerHit({ ...layer, rect: info.rect })
    }
    /** Put a copy right after its original in the live document only: the
     *  store keeps the original until the gesture commits, so the copy and
     *  its move land as one undo step, and a cancelled drag leaves nothing */
    async function insertCopy(copyHtml: string): Promise<boolean> {
      if ((await session.show(copyHtml)) && sourceUnchanged()) return true
      await session.show()
      return false
    }
    /* back over its own frame, the copy shows in the document again */
    function leaveOutside() {
      dropOut = null
      outsideHidden = null
      setPreview((current) => (current?.owner === owner ? null : current))
      if (hiddenBy.current !== owner) return
      hiddenBy.current = null
      void requestFrame(frame.id, 'doop:drawing-moving', { selector: null })
    }
    /* where the pressed layer may go: a layout drop (a new place in the
       flow) is for one layer alone, so several picked layers always move
       freely, by translation */
    const moveTarget = (selector: string, pointerX: number, pointerY: number) =>
      followers.length
        ? Promise.resolve({ free: true, drop: null })
        : elementMoveTarget(frame.id, selector, pointerX, pointerY)
    function previewLayer() {
      if (closed || !layer || !layerPoint || inFlight) return
      if (!layerReady) {
        const selector = layer.selector
        layerReady = finishing.current.then(async () => {
          if (!sourceUnchanged()) return null
          return styleGesture(frame.id, selector, 'begin', followers)
        })
      }
      inFlight = true
      const point = layerPoint
      layerWork = layerReady.then(async (info) => {
        if (closed) return
        if (!info) return cancel()
        const selector = layer!.selector
        updateLayer(await editElementGeometry(frame.id, selector, { kind: 'move', x: point.x, y: point.y }))
        appliedPoint = point
        if (closed) return
        const result = await moveTarget(selector, point.pointerX, point.pointerY)
        if (closed) return
        if (layerPoint === point)
          setLayoutDrop(result?.drop && !dropOut ? { drop: result.drop, world: world!, origin: contentOrigin } : null)
        inFlight = false
        if (layerPoint !== point) previewLayer()
      })
    }

    /** `landed` holds the moved copy in place until the save it waits on shows */
    function cancel(commit = false, landed?: Promise<void>) {
      if (closed) return
      closed = true
      unsubscribe()
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keyup', onKey, true)
      window.removeEventListener('blur', onBlur)
      surface.removeEventListener('lostpointercapture', onLostCapture)
      if (surface.hasPointerCapture(pointerId)) surface.releasePointerCapture(pointerId)
      activePress.current = null
      if (altSeen) swallowAltKeyupOnce()
      if (landed) void landed.then(() => endPreview(owner))
      else endPreview(owner)
      dupOverlay = false
      setOriginCopies((current) => (current?.owner === owner ? null : current))
      setLayoutDrop(null)
      useStore.getState().setSnapGuides([])
      // Finish after the asynchronous begin, even if a flick or Escape beat it.
      if (layerReady && layer) {
        const pressed = layer.selector
        const final = layerPoint
        const dupAtRelease = commit && altHeld
        finishing.current = layerReady.then(async (info) => {
          if (!info) return
          const selector = layer!.selector
          // Drain a preview before restoring styles or saving. A slow hit-test
          // must never repaint after Escape, or commit the previous pointer slot.
          await layerWork
          /* put the layer where it was let go before asking where it lands:
             on a busy main thread the last preview can trail the pointer,
             and a drop reads the layer's live box */
          if (commit && final && final !== appliedPoint && sourceUnchanged())
            updateLayer(await editElementGeometry(frame.id, selector, { kind: 'move', x: final.x, y: final.y }))
          const result =
            commit && final && sourceUnchanged()
              ? await moveTarget(selector, final.pointerX, final.pointerY)
              : undefined
          /* ⌥ at the release: the original stays where it was and a copy of
             it lands where the drag ended — the gesture's move of the original
             is called off and the copy is the only thing written */
          if (dupAtRelease && final && sourceUnchanged() && result) {
            const planned = planCopy()
            /* the original's move is called off before the copies' document
               goes in: the gesture holds its followers as live nodes, which
               that document's morph would hand to the copies, and a cancel
               would then restore another layer's styles onto them. A locked
               layer in the pick refuses the copy, as it does ⌘D — and the
               drag comes to nothing at all */
            updateLayer(await styleGesture(frame.id, selector, 'cancel'))
            if (!planned || !sourceUnchanged()) return
            const pickCopies = () => {
              /* the copies are the pick, the pressed layer's copy its primary */
              if (planned.followers.length)
                useStore.getState().pickElements(frame.id, [...planned.followers, planned.selector])
              else useStore.getState().pickElement({ frameId: frame.id, selector: planned.selector })
            }
            if (result.free) {
              /* let go where it started: the copies sit on their originals,
                 which is the copies' document as it is, and a gesture with
                 nothing to move would save nothing */
              if (final.x === layer!.rect.x && final.y === layer!.rect.y) {
                saveFrameHtml(frame, planned.html)
                pickCopies()
                return
              }
              if (!(await insertCopy(planned.html))) return
              /* the copy taken where the drag ended, inside a gesture of its
                 own so its followers ride and the commit is the one undo step */
              await styleGesture(frame.id, planned.selector, 'begin', planned.followers)
              await editElementGeometry(frame.id, planned.selector, { kind: 'move', x: final.x, y: final.y })
              if (!sourceUnchanged()) {
                await styleGesture(frame.id, planned.selector, 'cancel')
                await session.show()
                return
              }
              const done = await styleGesture(frame.id, planned.selector, 'commit')
              pickCopies()
              updateLayer(done)
              return
            }
            if (result.drop) {
              /* a flow drop is hit-tested again only once the copies really
                 take room in the document: the room a copy vacates for itself
                 shifts everything below it, and dropLayerCopy reads a target
                 found in the document that holds the copy. The copy sits by
                 its original there, so a group placing its layers by hand is
                 told where the drag drew it */
              if (!(await insertCopy(planned.html))) return
              const at = { x: final.x, y: final.y, width: layer!.rect.width, height: layer!.rect.height }
              const hit = await elementMoveTarget(frame.id, planned.selector, final.pointerX, final.pointerY, at)
              const onto = hit?.drop ?? result.drop
              if (!sourceUnchanged() || !dropLayerCopy(frame, pressed, onto.target, onto.styles)) await session.show()
              return
            }
          }
          if (commit && final && sourceUnchanged() && result?.free) {
            const saves = sourceUnchanged()
            const done = await styleGesture(frame.id, selector, saves ? 'commit' : 'cancel')
            updateLayer(done)
          } else {
            updateLayer(await styleGesture(frame.id, selector, 'cancel'))
            if (commit && !!result?.drop && sourceUnchanged())
              dropLayer(frame, selector, result.drop.target, result.drop.styles)
          }
        })
      }
    }
    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== pointerId || closed) return
      /* the press is over once released, even while its hit test is still
         out: the pointer travelling on to the next press must not turn a slow
         click into a drag that moves (and saves) the element it clicked */
      if (released && ev !== released) return
      lastMove = ev
      if (gesture.pinching) return cancel()
      if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return
      moved = true
      if (!bounds) return
      pickHit()
      setMovingOwner(owner)
      setAlt(ev.altKey)
      if (ev.altKey) altSeen = true
      syncDupOverlay()
      const point = toWorld(ev.clientX, ev.clientY)
      let locked: 'x' | 'y' | null = null
      /* Shift holds an axis, except while the ⌥ duplicate chord is held */
      if (ev.shiftKey && !altHeld) {
        locked = Math.abs(point.x - origin.x) >= Math.abs(point.y - origin.y) ? 'y' : 'x'
        point[locked] = origin[locked]
      }
      const local = frameDesignPoint(point, frame)
      /* only a single layer's copy leaves its frame: several move together
         inside it, as a multi-pick move does */
      const outside =
        (altHeld || !!leaving) &&
        !!layer &&
        !planCopy()?.followers.length &&
        (local.x < 0 || local.y < 0 || local.x > frame.width || local.y > frame.height)
      const start = outside && layer ? outsideBox(layer) : bounds
      rect = { ...start, x: start.x + point.x - origin.x, y: start.y + point.y - origin.y }
      /* off its frame, the copy lines up with the frames on the page */
      const targets = outside ? (currentPageCanvas()?.frames.filter((f) => !f.hidden) ?? []) : snapTargets
      /* edges and center pull onto the ruler guides (Ctrl — on a Mac too —
         held mid-drag moves freely; ⌥ is the duplicate chord now,
         so the bypass is no longer its); an axis Shift holds still stays
         held */
      const snapped = snapBypassHeld(ev)
        ? null
        : snapFrame('move', rect, targets, useCamera.getState().viewport.zoom, [
            ...visibleGuides(),
            ...printSnapGuides(frame),
          ])
      if (snapped) {
        rect = { ...rect, x: locked === 'x' ? rect.x : snapped.x, y: locked === 'y' ? rect.y : snapped.y }
        useStore.getState().setSnapGuides(snapped.guides.filter((g) => (g.axis === 'v' ? 'x' : 'y') !== locked))
      } else useStore.getState().setSnapGuides([])
      if (layer && outside) {
        const planned = planCopy()
        outsidePreview ??= leaving ? leavingPreview(leaving) : layerCopyDocument(frame.html, layer.selector)
        if (!outsidePreview || (altHeld && !planned)) return
        /* the floating copy stands in for the copy ⌥ makes, which leaves the
           original showing at its origin, or for the shape itself, hidden */
        const hide = altHeld ? planned!.selector : layer.selector
        /* the original back at its origin, where it shows as the copy left
           behind; the drag's own position comes back when it re-enters */
        if (!restoredOutside) {
          restoredOutside = true
          /* nothing to put back when the drag never moved inside its frame —
             and no gesture to ride either, without which the edit would save
             itself out from under the drag */
          const queue = layerReady ? layerWork : null
          if (queue) {
            const restore = layer!.selector
            const at = layer!.rect
            layerWork = queue.then(async () => {
              if (!closed) await editElementGeometry(frame.id, restore, { kind: 'move', x: at.x, y: at.y })
            })
          }
        }
        /* the copy goes into the document even when the drag left the frame
           at once, held at the original's spot, so the preview hides the copy
           and never a layer its path names in the original's document */
        if (!layerPoint) {
          const at = frameDesignPoint(origin, frame)
          layerPoint = {
            x: layer.rect.x,
            y: layer.rect.y,
            pointerX: at.x - contentOffset.x,
            pointerY: at.y - contentOffset.y,
          }
          previewLayer()
        }
        dropOut = { rect, into: drawingDropFrame(point, frame.id) }
        setLayoutDrop(null)
        setPreview({
          rect,
          html: outsidePreview,
          target: dropOut.into,
          world: world!,
          owner,
          selector: hide,
        })
        /* the copy hides its stand-in once it paints; ⌥ pressed or let go
           out here swaps which one that is */
        if (outsideHidden !== null && outsideHidden !== hide) hideDrawing(owner, hide)
        outsideHidden = hide
        return
      }
      if (dropOut) {
        restoredOutside = false
        leaveOutside()
      }
      if (layer) {
        /* the layer's place in its document: where it was, plus the drag's
           travel turned back by the frame's rotation; the pointer likewise */
        const travel = rotateVector({ x: rect.x - bounds.x, y: rect.y - bounds.y }, -(frame.rotation ?? 0))
        const pointer = frameDesignPoint(point, frame)
        /* a dragged layer lands on whole design px, as a design tool places
           one: the pointer at a fractional zoom is never a place anyone
           means. An axis the drag did not move (Shift holds it) keeps its
           value, and align and distribute, which move layers through the
           same edit, keep exact placement */
        const onGrid = (from: number, by: number) => (by === 0 ? from : Math.round(from + by))
        layerPoint = {
          x: onGrid(layer.rect.x, travel.x),
          y: onGrid(layer.rect.y, travel.y),
          pointerX: pointer.x - contentOffset.x,
          pointerY: pointer.y - contentOffset.y,
        }
        previewLayer()
        return
      }
      target = drawingDropFrame(point, standalone ? frame.id : undefined)
      /* staying in its own frame is a plain move: only a new frame is marked */
      const into = target?.id === frame.id ? null : target
      if (target?.id === frame.id) findDrawingDrop(point)
      else clearDrawingDrop()
      setPreview({ rect, html, target: into, world: world!, owner, selector: hit!.selector })
    }
    /* Over its own frame a drawn shape can go into a box there, as a layer
       dragged on the canvas does: a slot in a flex box or a div (the blue
       line), or a spot in a group that places its layers by hand. Asked of
       the frame as the pointer moves, one question at a time. */
    let drawingDrop: LayoutDrop | null = null
    let dropAsk: { x: number; y: number } | null = null
    let dropAsking = false
    function drawingDropQuery(point: { x: number; y: number }, selector = hit!.selector) {
      const pointer = frameDesignPoint(point, frame)
      const corner = frameDesignPoint({ x: rect!.x, y: rect!.y }, frame)
      return elementMoveTarget(frame.id, selector, pointer.x - contentOffset.x, pointer.y - contentOffset.y, {
        x: corner.x - contentOffset.x,
        y: corner.y - contentOffset.y,
        width: rect!.width,
        height: rect!.height,
      })
    }
    function findDrawingDrop(point: { x: number; y: number }) {
      dropAsk = point
      if (dropAsking || !hit || !rect) return
      dropAsking = true
      const asked = point
      void drawingDropQuery(asked).then((result) => {
        dropAsking = false
        if (closed) return
        drawingDrop = result?.drop && !result.free ? result.drop : null
        setLayoutDrop(drawingDrop ? { drop: drawingDrop, world: world!, origin: contentOrigin } : null)
        if (dropAsk && dropAsk !== asked) findDrawingDrop(dropAsk)
      })
    }
    function clearDrawingDrop() {
      dropAsk = null
      drawingDrop = null
      setLayoutDrop(null)
    }
    /* let go over its own frame: into the box under the pointer, asked once
       more where it was let go, else moved to where it was dropped */
    async function landDrawing(start: DrawingRect, moved: DrawingRect): Promise<string | undefined> {
      if (target?.id === frame.id && dropAsk) {
        const result = await drawingDropQuery(dropAsk)
        if (result?.drop && !result.free && sourceUnchanged()) {
          return dropLayer(frame, hit!.selector, result.drop.target, result.drop.styles) ? frame.id : undefined
        }
      }
      return moveDrawing(frame, hit!.selector, dropRect(start, moved), target?.id, hit!)
    }
    /* ⌥ held at the release: the drawing stays where it was and a copy lands
       where landDrawing would have moved it — into the box under the
       pointer, a spot in its own or another frame, or onto the canvas */
    async function copyDrawing(start: DrawingRect, moved: DrawingRect): Promise<string | undefined> {
      if (target?.id === frame.id && dropAsk) {
        const point = dropAsk
        const result = await drawingDropQuery(point)
        if (result?.drop && !result.free && sourceUnchanged()) {
          /* a flow drop is hit-tested again only once the copy really takes
             room in the document, as the picked-layer branch does: a same-tag
             copy shifts later siblings' nth-of-type paths, and dropLayerCopy
             resolves its target in the document that holds the copy */
          const duplicated = styledCopy(frame.html, hit!.selector)
          if (!duplicated) return undefined
          if (!(await insertCopy(duplicated.html))) return undefined
          const rehit = await drawingDropQuery(point, duplicated.selector)
          const onto = rehit?.drop ?? result.drop
          if (sourceUnchanged() && dropLayerCopy(frame, hit!.selector, onto.target, onto.styles)) return frame.id
          await session.show()
          return undefined
        }
      }
      const into = target ?? undefined
      return (await copyLayerOut(frame, hit!.selector, turnedDropRect(start, moved, frame, into), into))
        ? into?.id
        : undefined
    }
    /* a standalone shape left on the canvas moves its own frame by the
       drag's world travel; a drawing written into a frame's document goes
       through the turns of the frame it left and the frame it lands in */
    const dropRect = (start: DrawingRect, moved: DrawingRect) =>
      standalone && !target ? moved : turnedDropRect(start, moved, frame, target ?? undefined)
    function onUp(ev: PointerEvent) {
      if (ev.pointerId !== pointerId || closed) return
      released = ev
      onMove(ev)
      if (closed) return
      if (!hit && !layer) return
      const complete = moved && !gesture.pinching && !closed
      if (layer && dropOut && complete) {
        if (!altHeld && leaving && bounds) {
          /* a drawn shape let go off its frame moves there: into the frame
             under the pointer, else onto the canvas. The drag's travel is
             carried through the frame's turn as the canvas box was; the
             floating copy holds until the move shows */
          const out = dropOut
          const start = outsideBox(layer)
          const moved = { ...bounds, x: bounds.x + out.rect.x - start.x, y: bounds.y + out.rect.y - start.y }
          const into = out.into ?? undefined
          const drawn = leaving
          cancel(
            false,
            moveDrawing(frame, layer.selector, turnedDropRect(bounds, moved, frame, into), into?.id, drawn).then(shown),
          )
          return
        }
        if (!altHeld) {
          /* ⌥ went before the release: no copy leaves the frame after all */
          cancel()
          return
        }
        /* let go off its frame: the copy lands there, the source is left as
           it was; the preview holds until the copy shows */
        const out = dropOut
        cancel(
          false,
          copyLayerOut(frame, layer.selector, out.rect, out.into ?? undefined).then(() => undefined),
        )
        return
      }
      const landed =
        !layer && hit && complete && rect && bounds
          ? altHeld
            ? copyDrawing(bounds, rect)
            : landDrawing(bounds, rect)
          : undefined
      cancel(complete && !!layer, landed?.then(shown))
      // A Shift press remains a selection toggle until it actually drags.
      if (!complete && press.shiftKey) {
        lastClick.current = null
        passToFrame(null)
        return
      }
      if (layer && !leaving) {
        // Keep clicks and double-click text editing on the existing probe path.
        if (!complete) passToFrame(null)
        return
      }
      /* a drawn shape's click is its own, picked by the press (pickHit) with
         no probe after it, which would pick a group back after a double-click
         went into it */
      const clicked = hit?.selector ?? layer?.selector
      if (!clicked) return
      const previous = lastClick.current
      lastClick.current = complete ? null : { selector: clicked, at: ev.timeStamp, x: ev.clientX, y: ev.clientY }
      if (
        !complete &&
        !gesture.pinching &&
        previous?.selector === clicked &&
        ev.timeStamp - previous.at < 400 &&
        Math.hypot(ev.clientX - previous.x, ev.clientY - previous.y) < 4
      ) {
        lastClick.current = null
        onDoubleClick?.(clicked, pickedHere)
      }
    }
    /** until the source, and the frame it went into, show what was saved */
    async function shown(into: string | undefined) {
      await Promise.all([session.show(), into && into !== frame.id && showFrameDocument(into)])
    }
    function onCancel(ev: PointerEvent) {
      if (ev.pointerId === pointerId) cancel()
    }
    function onLostCapture(ev: PointerEvent) {
      if (!released) onCancel(ev)
    }
    function onKey(ev: KeyboardEvent) {
      /* Ctrl pressed or let go mid-drag frees or snaps the layer at once,
         its guide going or coming back with it */
      if (ev.key === 'Control') {
        if (!ev.repeat && moved && lastMove && !released) onMove(replayWithKeys(lastMove, ev))
        return
      }
      if (ev.key === 'Alt') {
        /* a release heard for itself: without this the menu bar takes it */
        ev.preventDefault()
        setAlt(ev.type === 'keydown')
        return
      }
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopImmediatePropagation()
      cancel()
    }
    function onBlur() {
      cancel()
    }
    const unsubscribe = useStore.subscribe((next) => {
      /* A released click still waiting for its hit must not replay over
         a newer frame selection. pickHit marks its own selection first. */
      if ((released && !moved && !selectionHandled && next.selectedIds !== s.selectedIds) || !sourceUnchanged(next))
        cancel()
    })
    surface.setPointerCapture(pointerId)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keyup', onKey, true)
    window.addEventListener('blur', onBlur)
    surface.addEventListener('lostpointercapture', onLostCapture)
    // Keep bounds unset so onMove cannot start a preview or save styles.
    // onUp still handles a plain click or a Shift selection toggle.
    function selectionOnly() {
      if (!press.shiftKey) pickHit()
      if (released) onUp(released)
    }
    const selected = s.selectedElement?.frameId === frame.id ? s.selectedElement.selector : undefined
    /* every picked layer of this frame: a press on one of them, or inside one,
       moves (or, ⌥, copies) them all */
    const pickedHere = selected ? pickedSelectors(s) : []
    /* hit-test the document this gesture checks against, not the one the
       frame still shows while a newer version is on its way in */
    const drawingHit = finishing.current.then(async () => {
      const ready = prepareCaptureStyles(frame.html)
      if (ready && !(await ready.then(() => true).catch((error: unknown) => captureLoadFailed(error, frame.canvasId))))
        return undefined
      if (!(await session.show())) return undefined
      /* a copy is made of a layer, a drawing included, by the layer move */
      return frame.html.includes(DOOP_ATTR.drawing) && !duplicating
        ? requestFrame(frame.id, 'doop:drawing-hit', {
            ...frameDesignPoint(origin, frame),
            standalone,
            selected: pickedHere.length > 1 ? pickedHere : selected,
          })
        : null
    })
    const hitTest = drawingHit.then(async (reply) => {
      if (closed) return
      if (reply === undefined) return cancel()
      // onUp treats a hit as ready. Keep buffering the release until the
      // second hit test tells us whether the drawing moves as a layer.
      const drawing = reply?.hit ?? null
      const askMoveHit = () =>
        requestFrame(frame.id, 'doop:move-hit', {
          ...frameDesignPoint(origin, frame),
          selected: pickedHere.length > 1 ? pickedHere : selected,
        })
      /* a drawn shape the layer move takes as it is moves as a layer while
         over its frame (`leaving`); one it would not take floats from the start */
      let moveHit: HitInfo | null = null
      if (drawing && !standalone) {
        moveHit = (await askMoveHit())?.hit ?? null
        if (closed) return
        if (moveHit?.selector === drawing.selector) leaving = drawing
      }
      hit = leaving ? null : drawing
      if (!hit) {
        const response = moveHit && leaving ? { hit: moveHit } : await askMoveHit()
        if (closed) return
        layer = response?.hit ?? null
        /* the standalone's own root moves with its shell, by the frame drag */
        if (layer && layer.selector === shell) layer = null
        if (layer) {
          const pressed = layer.selector
          followers = pickedHere.includes(pressed) ? pickedHere.filter((x) => x !== pressed) : []
          if (linkedLayers(frame, [pressed, ...followers]) === 'internal') return selectionOnly()
          bounds = { ...layer.rect, x: frame.x + layer.rect.x, y: frame.y + layer.rect.y }
          snapTargets = toSnapTargets(layer.snapRects)
          if (!press.shiftKey) pickHit()
          readFollowerOrigins()
          syncDupOverlay()
          if (lastMove) onMove(lastMove)
          if (released) onUp(released)
          return
        }
        cancel()
        passToFrame(lastMove)
        return
      }
      const live = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
      if (linkedLayers(frame, [hit.selector]) === 'internal') return selectionOnly()
      const el = live?.html === frame.html ? movableDrawing(live, standalone ? undefined : hit.selector) : null
      if (!el) return cancel()
      bounds = { ...hit.rect, x: frame.x + hit.rect.x, y: frame.y + hit.rect.y }
      snapTargets = toSnapTargets(hit.snapRects)
      rect = bounds
      const path = elementPath(el)
      placeDrawing(el, bounds, undefined, hit.geometry)
      html = drawingPreview(live!.html, path, el)
      if (!press.shiftKey) pickHit()
      if (lastMove) onMove(lastMove)
      if (released) onUp(released)
    })
    activePress.current = { cancel, selectionHandled: hitTest.then(() => selectionHandled) }
    return true
  }

  // Drag copies are short-lived iframes outside the frame's surface.
  // Match the visible frames' density from their first paint.
  function copyZoom() {
    if (!FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY)
      return { zoom: counterZoom(layoutZoom), transform: `scale(${layoutZoom})` }
    const zoom = layoutZoomFor(useCamera.getState().viewport.zoom, MAX_ZOOM)
    return { zoom, transform: `scale(${1 / zoom})` }
  }

  return {
    start,
    /** The press under way, including a released click still waiting for its hit test. */
    press: () => activePress.current,
    moving: movingOwner !== null,
    preview: (
      <>
        {layoutDrop &&
          createPortal(
            <div
              className="pointer-events-none absolute inset-0 z-40"
              style={{ left: layoutDrop.origin.x, top: layoutDrop.origin.y }}
            >
              {layoutDrop.drop.reparent && (
                <div
                  data-element-drop-target
                  className="absolute bg-brand/10 [box-shadow:0_0_0_calc(1px/var(--zoom,1))_var(--brand)]"
                  style={{
                    left: layoutDrop.drop.container.x,
                    top: layoutDrop.drop.container.y,
                    width: layoutDrop.drop.container.width,
                    height: layoutDrop.drop.container.height,
                  }}
                />
              )}
              {layoutDrop.drop.line && (
                <div
                  data-element-drop-indicator
                  className="absolute bg-brand"
                  style={{
                    left: layoutDrop.drop.line.x,
                    top: layoutDrop.drop.line.y,
                    width: layoutDrop.drop.line.width || 'calc(2px / var(--zoom, 1))',
                    height: layoutDrop.drop.line.height || 'calc(2px / var(--zoom, 1))',
                  }}
                />
              )}
            </div>,
            layoutDrop.world,
          )}
        {preview &&
          createPortal(
            <div className="pointer-events-none absolute inset-0 z-40">
              {preview.target && (
                <div
                  data-drawing-drop-target={preview.target.id}
                  className="absolute bg-brand/10 [box-shadow:0_0_0_calc(2px/var(--zoom,1))_var(--brand)]"
                  style={{
                    left: preview.target.x,
                    top: preview.target.y,
                    width: preview.target.width,
                    height: preview.target.height,
                  }}
                />
              )}
              <div
                className="absolute"
                style={{
                  left: preview.rect.x,
                  top: preview.rect.y,
                  width: preview.rect.width,
                  height: preview.rect.height,
                }}
              >
                <iframe
                  title={t('stage.movingDrawing')}
                  sandbox=""
                  srcDoc={previewDocument}
                  onLoad={() => hideDrawing(preview.owner, preview.selector)}
                  className="block border-0 bg-transparent"
                  style={{
                    width: preview.rect.width,
                    height: preview.rect.height,
                    ...copyZoom(),
                    transformOrigin: '0 0',
                  }}
                />
              </div>
            </div>,
            preview.world,
          )}
        {originCopies &&
          createPortal(
            <div className="pointer-events-none absolute inset-0 z-30">
              {originCopies.items.map((item, i) => (
                <div
                  key={i}
                  className="absolute"
                  style={{ left: item.rect.x, top: item.rect.y, width: item.rect.width, height: item.rect.height }}
                >
                  <iframe
                    title={t('stage.copyOrigin')}
                    sandbox=""
                    srcDoc={item.document}
                    className="block border-0 bg-transparent"
                    style={{
                      width: item.rect.width,
                      height: item.rect.height,
                      ...copyZoom(),
                      transformOrigin: '0 0',
                    }}
                  />
                </div>
              ))}
            </div>,
            originCopies.world,
          )}
      </>
    ),
  }
}
