import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { Frame } from '../../shared/types'
import type { ImageCropQuery } from '../frame-runtime/images'
import { api } from '../lib/api'
import { queueDrawingSave } from '../lib/drawing'
import { handleCursor, movesWidth, RESIZE_CORNERS, RESIZE_EDGES, type ResizeHandle } from '../lib/elementResize'
import { derotateDelta, selectionBox } from '../lib/elementRotate'
import { requestFrame, styleElement, styleGesture } from '../lib/frameBridge'
import { gesture } from '../lib/gesture'
import { commitVersionedFrame } from '../lib/frameMutations'
import { useT } from '../lib/i18n'
import {
  clampImagePan,
  cropToShellPatch,
  cropToStylePatch,
  cropZoomFactor,
  sliderToZoom,
  snapPanToCenter,
  zoomToSlider,
  imageShellBox,
  initialCropImageRect,
  resizeCropBox,
  resizeCropImage,
  zoomCropImage,
  type Rect,
  type Size,
} from '../lib/imageCrop'
import { isTypingTarget } from '../lib/keys'
import { useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { useCamera } from '../lib/camera'
import { Button } from './ui/button'
import { Slider } from './ui/slider'

export interface ImageCropSource {
  selector: string
  kind: 'shell' | 'img' | 'background'
  runtimeKind: 'img' | 'background'
  /** Preserves `object-fit: fill` for squished standalone image shells. */
  shellFit: 'cover' | 'fill'
  /** Snapshot of `frame.html` when crop mode opened; a remote/concurrent change aborts saving. */
  initialHtml: string
  src: string
  rect: Rect
  box: Size
  boxInset: { top: number; right: number; bottom: number; left: number }
  rotation: number
  borderRadius: string
  opacity: number
  natural: Size
  initialBox: Rect
  initialImage: Rect
}

const PROBE_TIMEOUT_MS = 3000
const HAIRLINE = 'calc(1px / var(--zoom, 1))'
const GRIP_SIZE = 'calc(8px / var(--zoom, 1))'
const EDGE_HIT = 'calc(8px / var(--zoom, 1))'
const CROP_BAR_LONG = 'calc(14px / var(--zoom, 1))'
const CROP_BAR_THICK = 'calc(2px / var(--zoom, 1))'
const CROP_CORNER_ARM = 'calc(10px / var(--zoom, 1))'
/** screen px within which a panned picture's centre snaps to the crop box's */
const SNAP_PX = 6
const CROP_CORNER_HIT = 'calc(18px / var(--zoom, 1))'
const HANDLE_CORNER_CLASS =
  'pointer-events-auto absolute touch-none bg-white shadow-[0_0_0_calc(1.5px/var(--zoom,1))_var(--brand)]'

function loadNaturalSize(src: string, fallback: Size): Promise<Size> {
  return new Promise((resolve) => {
    const img = new Image()
    let settled = false
    const finish = (size: Size) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      img.onload = null
      img.onerror = null
      resolve(size)
    }
    const timer = window.setTimeout(() => finish(fallback), PROBE_TIMEOUT_MS)
    img.onload = () =>
      finish(
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? { width: img.naturalWidth, height: img.naturalHeight }
          : fallback,
      )
    img.onerror = () => finish(fallback)
    img.src = src
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      finish({ width: img.naturalWidth, height: img.naturalHeight })
    }
  })
}

/** Query the live frame for an image crop target (at a double-click point or selector). */
export async function loadImageCrop(frame: Frame, where: ImageCropQuery): Promise<ImageCropSource | null> {
  const reply = await requestFrame(frame.id, 'doop:image-crop-target', where)
  const hit = reply?.hit
  if (!hit || !hit.src) return null

  const shellBox = hit.kind === 'img' ? imageShellBox(frame.html, frame) : null
  const kind: ImageCropSource['kind'] = shellBox ? 'shell' : hit.kind
  const shellFit: 'cover' | 'fill' = shellBox?.fit === 'fill' ? 'fill' : 'cover'
  const rect: Rect = shellBox ? { x: 0, y: 0, width: frame.width, height: frame.height } : hit.rect
  const box: Size = shellBox ? { width: frame.width, height: frame.height } : hit.box
  const boxInset = shellBox ? { top: 0, right: 0, bottom: 0, left: 0 } : hit.boxInset
  const paintedBox: Size = {
    width: Math.max(1, box.width - boxInset.left - boxInset.right),
    height: Math.max(1, box.height - boxInset.top - boxInset.bottom),
  }
  const rotation = shellBox ? 0 : hit.rotation
  const naturalRaw =
    hit.naturalWidth && hit.naturalHeight
      ? { width: hit.naturalWidth, height: hit.naturalHeight }
      : await loadNaturalSize(hit.src, paintedBox)
  const initialBox: Rect = { x: 0, y: 0, width: paintedBox.width, height: paintedBox.height }
  const initialImage = initialCropImageRect({
    kind,
    box: paintedBox,
    natural: naturalRaw,
    size: hit.size,
    repeat: hit.repeat,
    position: hit.position,
    viewBox: hit.viewBox,
    shellBox,
  })
  // For a squished standalone shell (`object-fit: fill`), preserve its stretched aspect ratio while cropping/zooming.
  const natural = shellFit === 'fill' ? { width: initialImage.width, height: initialImage.height } : naturalRaw
  return {
    selector: hit.selector,
    kind,
    runtimeKind: hit.kind,
    shellFit,
    initialHtml: frame.html,
    src: hit.src,
    rect,
    box,
    boxInset,
    rotation,
    borderRadius: hit.borderRadius,
    opacity: hit.opacity,
    natural,
    initialBox,
    initialImage,
  }
}

async function saveShellCrop(
  frame: Frame,
  initialHtml: string,
  box: Rect,
  image: Rect,
  fit: 'cover' | 'fill',
  errorText: string,
  changedText: string,
): Promise<void> {
  await queueDrawingSave(
    frame.canvasId,
    async (session) => {
      const state = useStore.getState()
      const canvas =
        !session.disposed && state.canvas?.id === frame.canvasId ? state.canvas : await api.getCanvas(frame.canvasId)
      const latest = canvas.frames.find((f) => f.id === frame.id)
      if (!latest || latest.locked || latest.hidden) return
      if (latest.html !== initialHtml) {
        throw new Error(changedText)
      }
      const patch = cropToShellPatch(latest, box, image, fit)
      await commitVersionedFrame(latest, patch, session)
    },
    errorText,
  )
}

function handlePos(handle: ResizeHandle): { left: string; top: string } {
  return {
    left: handle.includes('w') ? '0%' : handle.includes('e') ? '100%' : '50%',
    top: handle.includes('n') ? '0%' : handle.includes('s') ? '100%' : '50%',
  }
}

/** Interactive Figma-style crop overlay: full picture faded around the box,
 *  drag to pan, handles to resize/crop, Enter or click outside applies as one
 *  undo step, Esc cancels. */
export function ImageCropEditor({
  frame,
  initial,
  onClose,
}: {
  frame: Frame
  initial: ImageCropSource
  onClose: () => void
}) {
  const t = useT()
  const [boxRect, setBoxRect] = useState<Rect>(initial.initialBox)
  const [imageRect, setImageRect] = useState<Rect>(initial.initialImage)
  const [activeDrag, setActiveDrag] = useState<'pan' | 'image' | 'box' | null>(null)
  const [snapped, setSnapped] = useState({ x: false, y: false })
  const [saving, setSaving] = useState(false)

  const boxRef = useRef(boxRect)
  const imageRef = useRef(imageRect)
  const dirtyRef = useRef(false)
  const closedRef = useRef(false)
  const cleanupDragRef = useRef<(() => void) | null>(null)

  const stage = document.querySelector<HTMLElement>('.stage')
  const screenTurn = initial.rotation + (frame.rotation ?? 0)

  const updateCrop = useCallback((nextBox: Rect, nextImage: Rect) => {
    boxRef.current = nextBox
    imageRef.current = nextImage
    dirtyRef.current = true
    setBoxRect(nextBox)
    setImageRect(nextImage)
  }, [])

  const cancelAndClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    cleanupDragRef.current?.()
    cleanupDragRef.current = null
    onClose()
  }, [onClose])

  const applyAndClose = useCallback(async () => {
    if (closedRef.current) return
    closedRef.current = true
    cleanupDragRef.current?.()
    cleanupDragRef.current = null
    if (!dirtyRef.current) {
      onClose()
      return
    }
    setSaving(true)
    try {
      const latest = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
      if (!latest || latest.locked || latest.hidden || latest.html !== initial.initialHtml) {
        tellEditFailed(t('inspector.imageDesignChanged'), { frameId: frame.id, canvasId: frame.canvasId })
        return
      }
      if (initial.kind === 'shell') {
        await saveShellCrop(
          frame,
          initial.initialHtml,
          boxRef.current,
          imageRef.current,
          initial.shellFit,
          t('stage.cropSaveFailed'),
          t('inspector.imageDesignChanged'),
        )
      } else {
        // Restore any temporarily hidden inline background before inspecting/editing styles.
        await requestFrame(frame.id, 'doop:crop-editing', { selector: null })
        const live = await requestFrame(frame.id, 'doop:image-crop-target', { selector: initial.selector })
        const hit = live?.hit
        if (!hit || hit.kind !== initial.runtimeKind || hit.src !== initial.src) {
          tellEditFailed(t('inspector.imageDesignChanged'), { frameId: frame.id, canvasId: frame.canvasId })
          return
        }
        const patch = cropToStylePatch(
          initial.kind,
          { width: boxRef.current.width, height: boxRef.current.height },
          imageRef.current,
          initial.natural,
        )
        await styleGesture(frame.id, initial.selector, 'begin')
        await styleElement(frame.id, initial.selector, patch)
        await styleGesture(frame.id, initial.selector, 'commit')
      }
    } catch (err) {
      console.error(err)
      tellEditFailed(t('stage.cropSaveFailed'), {
        error: err,
        frameId: frame.id,
        canvasId: frame.canvasId,
        says: t('stage.cropSaveFailed'),
      })
    } finally {
      await requestFrame(frame.id, 'doop:crop-editing', { selector: null })
      onClose()
    }
  }, [frame, initial, onClose, t])

  useEffect(() => {
    void requestFrame(frame.id, 'doop:crop-editing', { selector: initial.selector, kind: initial.runtimeKind })
    return () => {
      cleanupDragRef.current?.()
      cleanupDragRef.current = null
      void requestFrame(frame.id, 'doop:crop-editing', { selector: null })
    }
  }, [frame.id, initial.selector, initial.runtimeKind])

  useEffect(() => {
    const page = useStore.getState().activePageId
    const unsubscribe = useStore.subscribe((state) => {
      const current = state.canvas?.frames.find((f) => f.id === frame.id)
      if (
        state.canvas?.id !== frame.canvasId ||
        state.activePageId !== page ||
        state.tool !== 'select' ||
        !current ||
        current.locked ||
        current.hidden ||
        current.html !== initial.initialHtml
      ) {
        cancelAndClose()
      }
    })
    const onOutsidePointerDown = (event: PointerEvent) => {
      if (
        event.button !== 0 ||
        useStore.getState().panMode ||
        (event.target as Element | null)?.closest('[data-crop-editor]')
      ) {
        return
      }
      void applyAndClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || isTypingTarget(event.target)) return
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopImmediatePropagation()
        void applyAndClose()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopImmediatePropagation()
        cancelAndClose()
      }
    }
    window.addEventListener('pointerdown', onOutsidePointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      unsubscribe()
      window.removeEventListener('pointerdown', onOutsidePointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [frame.id, frame.canvasId, initial.initialHtml, applyAndClose, cancelAndClose])

  function startDrag(event: ReactPointerEvent, mode: 'pan' | 'image' | 'box', handle?: ResizeHandle) {
    if (
      saving ||
      closedRef.current ||
      event.button !== 0 ||
      !event.isPrimary ||
      gesture.pinching ||
      useStore.getState().panMode
    ) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    cleanupDragRef.current?.()
    const target = event.currentTarget
    const pointerId = event.pointerId
    if (target.setPointerCapture) target.setPointerCapture(pointerId)
    const startX = event.clientX
    const startY = event.clientY
    const startBox = boxRef.current
    const startImage = imageRef.current
    setActiveDrag(mode)

    const stop = () => {
      cleanupDragRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      target.removeEventListener('lostpointercapture', onCancel)
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId)
      setActiveDrag(null)
      setSnapped({ x: false, y: false })
    }

    const applyMove = (ev: PointerEvent) => {
      const zoom = useCamera.getState().viewport.zoom
      const delta = derotateDelta({ dx: (ev.clientX - startX) / zoom, dy: (ev.clientY - startY) / zoom }, screenTurn)
      if (mode === 'pan') {
        const moved = clampImagePan({ ...startImage, x: startImage.x + delta.dx, y: startImage.y + delta.dy }, startBox)
        /* Alt lets the picture pass its centre freely, as it bypasses every other snap */
        const snap = snapPanToCenter(moved, startBox, ev.altKey ? -1 : SNAP_PX / zoom)
        setSnapped({ x: snap.x, y: snap.y })
        updateCrop(startBox, snap.image)
      } else if (mode === 'image' && handle) {
        const nextImage = resizeCropImage(handle, startImage, startBox, initial.natural, delta, {
          fromCenter: ev.altKey,
        })
        updateCrop(startBox, nextImage)
      } else if (mode === 'box' && handle) {
        const nextBox = resizeCropBox(handle, startBox, startImage, delta)
        updateCrop(nextBox, startImage)
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (gesture.pinching) {
        stop()
        return
      }
      applyMove(ev)
    }
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (!gesture.pinching) applyMove(ev)
      stop()
    }
    const onCancel = (ev: Event) => {
      if (ev instanceof PointerEvent && ev.pointerId !== pointerId) return
      stop()
    }

    cleanupDragRef.current = stop
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    target.addEventListener('lostpointercapture', onCancel)
  }

  function setZoom(share: number) {
    if (saving) return
    const nextImage = zoomCropImage(imageRef.current, boxRef.current, initial.natural, sliderToZoom(share))
    updateCrop(boxRef.current, nextImage)
  }

  const zoomFactor = cropZoomFactor(imageRect, { width: boxRect.width, height: boxRect.height }, initial.natural)
  const place = selectionBox(initial.rect, initial.rotation, initial.box)

  return (
    <>
      <div data-crop-editor="" className="pointer-events-none absolute z-[10]" style={place}>
        <div
          className="pointer-events-none absolute"
          style={{
            left: initial.boxInset.left,
            top: initial.boxInset.top,
            width: initial.initialBox.width,
            height: initial.initialBox.height,
          }}
        >
          {/* Faded full picture visible outside the crop box */}
          <div
            data-crop-faded=""
            className="pointer-events-auto absolute touch-none select-none cursor-grab active:cursor-grabbing"
            style={{
              left: imageRect.x,
              top: imageRect.y,
              width: imageRect.width,
              height: imageRect.height,
            }}
            onPointerDown={(e) => startDrag(e, 'pan')}
          >
            <img
              src={initial.src}
              alt=""
              draggable={false}
              className="pointer-events-none block size-full max-w-none select-none"
              style={{ opacity: 0.35 * initial.opacity }}
            />
            <div
              className="pointer-events-none absolute inset-0 border-dashed border-brand"
              style={{ borderWidth: HAIRLINE, opacity: 0.7 }}
            />
          </div>

          {/* Clipped active crop box showing the visible portion at full opacity */}
          <div
            data-crop-box=""
            className="pointer-events-auto absolute touch-none select-none overflow-hidden cursor-grab active:cursor-grabbing"
            style={{
              left: boxRect.x,
              top: boxRect.y,
              width: boxRect.width,
              height: boxRect.height,
              borderRadius: initial.borderRadius,
            }}
            onPointerDown={(e) => startDrag(e, 'pan')}
          >
            <img
              src={initial.src}
              alt=""
              draggable={false}
              className="pointer-events-none absolute block max-w-none select-none"
              style={{
                left: imageRect.x - boxRect.x,
                top: imageRect.y - boxRect.y,
                width: imageRect.width,
                height: imageRect.height,
                opacity: initial.opacity,
              }}
            />
            {activeDrag && (
              <div className="pointer-events-none absolute inset-0" data-crop-grid="">
                <div className="absolute inset-x-0 top-1/3 h-px bg-white/60 shadow-pop" />
                <div className="absolute inset-x-0 top-2/3 h-px bg-white/60 shadow-pop" />
                <div className="absolute inset-y-0 left-1/3 w-px bg-white/60 shadow-pop" />
                <div className="absolute inset-y-0 left-2/3 w-px bg-white/60 shadow-pop" />
              </div>
            )}
          </div>

          {/* Crisp border around the visible crop box */}
          <div
            className="pointer-events-none absolute border-dashed border-brand"
            style={{
              left: boxRect.x,
              top: boxRect.y,
              width: boxRect.width,
              height: boxRect.height,
              borderRadius: initial.borderRadius,
              borderWidth: HAIRLINE,
            }}
          />

          {/* Centre lines, while a panned picture is snapped to the box's centre */}
          {activeDrag === 'pan' && (snapped.x || snapped.y) && (
            <div
              data-crop-snap=""
              className="pointer-events-none absolute"
              style={{ left: boxRect.x, top: boxRect.y, width: boxRect.width, height: boxRect.height }}
            >
              {snapped.x && (
                <div
                  data-crop-snap-line="x"
                  className="absolute inset-y-0 left-1/2 -translate-x-1/2 bg-accent-ink"
                  style={{ width: HAIRLINE }}
                />
              )}
              {snapped.y && (
                <div
                  data-crop-snap-line="y"
                  className="absolute inset-x-0 top-1/2 -translate-y-1/2 bg-accent-ink"
                  style={{ height: HAIRLINE }}
                />
              )}
            </div>
          )}

          {/* Full-image handles: scale the picture proportionally (zoom in/out) */}
          <div
            className="pointer-events-none absolute"
            style={{ left: imageRect.x, top: imageRect.y, width: imageRect.width, height: imageRect.height }}
          >
            {initial.kind !== 'shell' &&
              RESIZE_EDGES.map((handle) => {
                const horizontal = !movesWidth(handle)
                const pos = handlePos(handle)
                return (
                  <div
                    key={handle}
                    data-crop-image-handle={handle}
                    aria-label={t('stage.cropImageHandle')}
                    className="pointer-events-auto absolute touch-none"
                    style={{
                      left: pos.left,
                      top: pos.top,
                      width: horizontal ? '100%' : EDGE_HIT,
                      height: horizontal ? EDGE_HIT : '100%',
                      transform: 'translate(-50%, -50%)',
                      cursor: handleCursor(handle),
                    }}
                    onPointerDown={(e) => startDrag(e, 'image', handle)}
                  />
                )
              })}
            {RESIZE_CORNERS.map((handle) => {
              const pos = handlePos(handle)
              return (
                <div
                  key={handle}
                  data-crop-image-handle={handle}
                  aria-label={t('stage.cropImageHandle')}
                  className={HANDLE_CORNER_CLASS}
                  style={{
                    left: pos.left,
                    top: pos.top,
                    width: GRIP_SIZE,
                    height: GRIP_SIZE,
                    transform: 'translate(-50%, -50%)',
                    cursor: handleCursor(handle),
                  }}
                  onPointerDown={(e) => startDrag(e, 'image', handle)}
                />
              )
            })}
          </div>

          {/* Standalone image shell: 4 edge bars + 4 L-shaped corner brackets to resize the crop box itself */}
          {initial.kind === 'shell' && (
            <div
              className="pointer-events-none absolute"
              style={{ left: boxRect.x, top: boxRect.y, width: boxRect.width, height: boxRect.height }}
            >
              {RESIZE_EDGES.map((handle) => {
                const horizontal = !movesWidth(handle)
                const pos = handlePos(handle)
                return (
                  <div
                    key={handle}
                    data-crop-box-handle={handle}
                    aria-label={t('stage.cropBoxHandle')}
                    className="pointer-events-auto absolute touch-none bg-ink shadow-[0_0_0_calc(1px/var(--zoom,1))_white]"
                    style={{
                      left: pos.left,
                      top: pos.top,
                      width: horizontal ? CROP_BAR_LONG : CROP_BAR_THICK,
                      height: horizontal ? CROP_BAR_THICK : CROP_BAR_LONG,
                      transform: 'translate(-50%, -50%)',
                      cursor: handleCursor(handle),
                    }}
                    onPointerDown={(e) => startDrag(e, 'box', handle)}
                  />
                )
              })}
              {RESIZE_CORNERS.map((handle) => {
                const pos = handlePos(handle)
                const isWest = handle.includes('w')
                const isNorth = handle.includes('n')
                return (
                  <div
                    key={handle}
                    data-crop-box-handle={handle}
                    aria-label={t('stage.cropBoxHandle')}
                    className="pointer-events-auto absolute touch-none"
                    style={{
                      left: pos.left,
                      top: pos.top,
                      width: CROP_CORNER_HIT,
                      height: CROP_CORNER_HIT,
                      transform: 'translate(-50%, -50%)',
                      cursor: handleCursor(handle),
                    }}
                    onPointerDown={(e) => startDrag(e, 'box', handle)}
                  >
                    {/* one square-cut angle, its corner on the box's: drawn for the north-west and mirrored */}
                    <svg
                      aria-hidden
                      viewBox="0 0 10 10"
                      className="pointer-events-none absolute overflow-visible"
                      style={{
                        left: '50%',
                        top: '50%',
                        width: CROP_CORNER_ARM,
                        height: CROP_CORNER_ARM,
                        transformOrigin: '10% 10%',
                        transform: `translate(-10%, -10%) scale(${isWest ? 1 : -1}, ${isNorth ? 1 : -1})`,
                      }}
                    >
                      <path d="M1 10.5V1H10.5" fill="none" stroke="white" strokeWidth={3} />
                      <path d="M1 10V1H10" fill="none" stroke="var(--ink)" strokeWidth={2} />
                    </svg>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {stage &&
        createPortal(
          <div
            data-crop-editor=""
            className="absolute bottom-24 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-control bg-surface py-1.5 pr-1.5 pl-3 text-label text-ink shadow-pop"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <span className="pr-1 font-medium">{saving ? t('stage.saving') : t('inspector.cropImage')}</span>
            <span aria-hidden className="h-5 w-px bg-line" />
            <Slider
              label={t('stage.cropZoom')}
              valueText={`${Math.round(zoomFactor * 100)}%`}
              value={zoomToSlider(zoomFactor)}
              disabled={saving}
              onValueChange={setZoom}
            />
            <span aria-hidden className="h-5 w-px bg-line" />
            <Button variant="ghost" size="sm" disabled={saving} onClick={cancelAndClose}>
              {t('common.cancel')}
            </Button>
            <Button variant="brand" size="sm" disabled={saving} onClick={() => void applyAndClose()}>
              {t('common.save')}
            </Button>
          </div>,
          stage,
        )}
    </>
  )
}
