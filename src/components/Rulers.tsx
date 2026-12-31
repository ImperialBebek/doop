import { memo, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { create } from 'zustand'
import { useStoreWithEqualityFn } from 'zustand/traditional'
import { boundsOf } from '../../shared/bounds'
import { ownGuide, roundGuidePosition, sameGuide, type PlacedGuide } from '../../shared/guides'
import type { CanvasGuide } from '../../shared/types'
import { frameAtPoint } from '../lib/commentMove'
import { snapBoxes } from '../lib/frameBridge'
import { currentPageCanvas } from '../lib/pages'
import { canvasSnapTargets } from '../lib/canvasSnap'
import { pageSections, useSectionDraft } from '../lib/sectionEdits'
import { selectedSections } from '../lib/sections'
import { commitGuide, newGuide, visibleGuides } from '../lib/guides'
import { isTypingTarget } from '../lib/keys'
import { formatRulerValue, rulerTicks } from '../lib/rulers'
import { snapGuideAt, type Rect, type SnapGuide } from '../lib/snap'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { useCamera } from '../lib/camera'
import { useCanvasLayout } from '../hooks/use-mobile'
import { cn } from '../lib/utils'
import { useT } from '../lib/i18n'

/* The rulers' thickness, in screen px. */
export const RULER_PX = 20
/* tick lengths along the ruler's inner edge */
const MAJOR_TICK_PX = 7
const MINOR_TICK_PX = 3
/* a guide line's grabbable band, in screen px either side of the line */
const GUIDE_GRAB_PX = 3
/* a guide spans this far either side of the world origin: past any canvas */
const GUIDE_REACH = 1_000_000
/* a press that travels less than this is a click on the guide, not a drag */
const DRAG_THRESHOLD_PX = 3

type Axis = CanvasGuide['axis']

/** The guide being dragged, for the position badge beside the pointer. */
const useGuideDrag = create<{
  drag: { axis: Axis; value: number; x: number; y: number; removing: boolean } | null
}>(() => ({ drag: null }))

interface Box {
  x: number
  y: number
  width: number
  height: number
}

function rulerSelection(): Box | null {
  const state = useStore.getState()
  if (state.selectedSectionId) {
    const draft = useSectionDraft.getState()
    return boundsOf(selectedSections(state).map((section) => draft?.sections.get(section.id) ?? section))
  }
  const { selectedIds } = state
  if (!selectedIds.length) return null
  return boundsOf(currentPageCanvas()?.frames.filter((f) => selectedIds.includes(f.id)) ?? [])
}

/** The ruler (or a guide) a pointer position belongs to: a guide dropped
 *  back onto its own ruler is removed. */
function overRuler(axis: Axis, clientX: number, clientY: number): boolean {
  const ruler = document.querySelector(`[data-ruler="${axis === 'h' ? 'top' : 'left'}"]`)
  if (!ruler) return false
  const box = ruler.getBoundingClientRect()
  return axis === 'h' ? clientY <= box.bottom : clientX <= box.right
}

function dragGuide(e: ReactPointerEvent<HTMLElement>, stage: HTMLElement, axis: Axis, before: CanvasGuide | null) {
  const { canvas, activePageId } = useStore.getState()
  if (canvas && activePageId && e.button === 0) trackGuide(e, stage, axis, before, canvas.id, activePageId)
}

function sameSnapLine(a: SnapGuide | null, b: SnapGuide | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.axis === b.axis && a.at === b.at && a.from === b.from && a.to === b.to
}

function trackGuide(
  e: ReactPointerEvent<HTMLElement>,
  stage: HTMLElement,
  axis: Axis,
  before: CanvasGuide | null,
  canvasId: string,
  pageId: string,
) {
  e.preventDefault()
  e.stopPropagation()
  const el = e.currentTarget
  const pointerId = e.pointerId
  el.setPointerCapture(pointerId)
  const id = before?.id ?? newGuide(pageId, axis, 0).id
  const start = { x: e.clientX, y: e.clientY }
  let current: CanvasGuide | null = before
  let lastLocal: CanvasGuide | null = before
  let lastSnapLine: SnapGuide | null = null
  let moved = false
  let ended = false
  let lastEvent: PointerEvent | null = null
  const frameBoxes = new Map<string, { x: number; y: number; raw: Rect[]; world: Rect[] } | null>()

  function boxesForFrame(frame: Rect & { id: string }): Rect[] {
    const cached = frameBoxes.get(frame.id)
    if (!cached) return [frame]
    if (cached.x !== frame.x || cached.y !== frame.y) {
      cached.x = frame.x
      cached.y = frame.y
      cached.world = [
        frame,
        ...cached.raw.map((b) => ({ x: frame.x + b.x, y: frame.y + b.y, width: b.width, height: b.height })),
      ]
    }
    return cached.world
  }

  function pointerWorld(ev: PointerEvent) {
    const box = stage.getBoundingClientRect()
    const vp = useCamera.getState().viewport
    return {
      box,
      vp,
      world: { x: (ev.clientX - box.left - vp.x) / vp.zoom, y: (ev.clientY - box.top - vp.y) / vp.zoom },
    }
  }

  function place(ev: PointerEvent) {
    lastEvent = ev
    const { box, vp, world } = pointerWorld(ev)
    const canvas = useStore.getState().canvas
    const under = canvas ? frameAtPoint(canvas, pageId, world) : undefined
    const overUnrotated = under && !under.rotation ? under : null
    if (overUnrotated && !frameBoxes.has(overUnrotated.id)) {
      frameBoxes.set(overUnrotated.id, null)
      const frameId = overUnrotated.id
      void snapBoxes(frameId).then((raw) => {
        if (ended) return
        const live = useStore.getState().canvas?.frames.find((f) => f.id === frameId)
        frameBoxes.set(
          frameId,
          live
            ? {
                x: live.x,
                y: live.y,
                raw,
                world: [
                  live,
                  ...raw.map((b) => ({ x: live.x + b.x, y: live.y + b.y, width: b.width, height: b.height })),
                ],
              }
            : null,
        )
        if (lastEvent) place(lastEvent)
      })
    }
    let at = axis === 'v' ? world.x : world.y
    let snappedHit = false
    let snapLine: SnapGuide | null = null
    const removing = overRuler(axis, ev.clientX, ev.clientY)
    if (useStore.getState().viewOptions.canvasSnapping && !ev.altKey && !removing) {
      const boxes: Rect[] = overUnrotated
        ? boxesForFrame(overUnrotated)
        : canvasSnapTargets().all
      const snapped = snapGuideAt(at, axis, boxes, vp.zoom)
      at = snapped.at
      if (snapped.box) {
        snappedHit = true
        const lineAt = roundGuidePosition(snapped.at)
        at = lineAt
        snapLine =
          axis === 'v'
            ? { axis: 'v', at, from: snapped.box.y, to: snapped.box.y + snapped.box.height }
            : { axis: 'h', at, from: snapped.box.x, to: snapped.box.x + snapped.box.width }
      }
    }
    let nextAt: number
    if (snappedHit) {
      nextAt = at
    } else if (overUnrotated) {
      const [origin, size] =
        axis === 'v' ? [overUnrotated.x, overUnrotated.width] : [overUnrotated.y, overUnrotated.height]
      nextAt = roundGuidePosition(origin + Math.max(0, Math.min(size, Math.round(at - origin))))
    } else {
      nextAt = Math.round(at)
    }
    if (!sameSnapLine(lastSnapLine, snapLine)) {
      lastSnapLine = snapLine
      useStore.getState().setSnapGuides(snapLine ? [snapLine] : [])
    }
    const next: CanvasGuide = { id, pageId, axis, at: nextAt }
    current = next
    if (!sameGuide(lastLocal, next)) {
      lastLocal = next
      useStore.getState().setGuideLocal(id, next)
    }
    const origin = overUnrotated ?? rulerSelection()
    useGuideDrag.setState({
      drag: {
        axis,
        value: current.at - (origin ? (axis === 'v' ? origin.x : origin.y) : 0),
        x: ev.clientX - box.left,
        y: ev.clientY - box.top,
        removing,
      },
    })
  }
  function onMove(ev: PointerEvent) {
    if (ev.pointerId !== pointerId) return
    if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD_PX) return
    moved = true
    place(ev)
  }
  function finish() {
    ended = true
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    window.removeEventListener('keydown', onKey, true)
    if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
    if (lastSnapLine !== null) {
      lastSnapLine = null
      useStore.getState().setSnapGuides([])
    }
    useGuideDrag.setState({ drag: null })
  }
  function onUp(ev: PointerEvent) {
    if (ev.pointerId !== pointerId) return
    finish()
    if (!moved) {
      /* a click on a guide selects it, for Delete */
      if (before) {
        useStore.getState().select(null)
        useStore.getState().selectGuide(before.id)
      }
      return
    }
    const canvas = useStore.getState().canvas
    if (canvas?.id !== canvasId) return
    const removed = overRuler(axis, ev.clientX, ev.clientY)
    if (removed && !before) useStore.getState().setGuideLocal(id, null)
    else {
      const after = removed || !current ? null : ownGuide(current, frameAtPoint(canvas, pageId, pointerWorld(ev).world))
      void commitGuide(canvasId, before, after)
    }
  }
  /* Esc, or the pointer taken away: the guide goes back where it was */
  function revert() {
    finish()
    if (useStore.getState().canvas?.id === canvasId) useStore.getState().setGuideLocal(id, before)
  }
  function onCancel(ev: PointerEvent) {
    if (ev.pointerId === pointerId) revert()
  }
  function onKey(ev: KeyboardEvent) {
    if (ev.key !== 'Escape') return
    ev.preventDefault()
    ev.stopImmediatePropagation()
    revert()
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onCancel)
  window.addEventListener('keydown', onKey, true)
}

/** Only the Select tool grabs guides, and only for someone who can edit the
 *  canvas; every other tool, a held space bar or a read-only link lets the
 *  press through to the stage. */
function grabsGuides(): boolean {
  const s = useStore.getState()
  return s.tool === 'select' && !s.panMode && canEditOpenCanvas(s)
}

interface Palette {
  surface: string
  line: string
  tick: string
  label: string
  brand: string
  font: string
}

function readPalette(el: Element): Palette {
  const css = getComputedStyle(el)
  const token = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
  return {
    surface: token('--surface', '#fff'),
    line: token('--line', '#dcdcdc'),
    tick: token('--ink-faint', '#9c9b99'),
    label: token('--ink-soft', '#5f5e5b'),
    brand: token('--brand', '#0177d3'),
    font: token('--font-mono', 'ui-monospace, monospace'),
  }
}

interface RulerView {
  /** world coordinate at the ruler's first css px */
  worldStart: number
  zoom: number
  /** world coordinate the labels count from */
  origin: number
  /** the selection's extent along this ruler, world px */
  selection: [number, number] | null
}

/** Paint one ruler in device pixels, so every tick is one crisp device px
 *  wide at any devicePixelRatio. Labels go right of their tick on the top
 *  ruler, and read bottom-to-top above it on the left one. */
function paintRuler(canvas: HTMLCanvasElement, side: 'top' | 'left', view: RulerView, palette: Palette) {
  const dpr = window.devicePixelRatio || 1
  const cssLength = side === 'top' ? canvas.clientWidth : canvas.clientHeight
  const width = Math.round(canvas.clientWidth * dpr)
  const height = Math.round(canvas.clientHeight * dpr)
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.fillStyle = palette.surface
  ctx.fillRect(0, 0, width, height)
  const thick = side === 'top' ? height : width
  const hair = Math.max(1, Math.round(dpr))
  /* a world position → device px along the ruler */
  const along = (world: number) => Math.round((world - view.worldStart) * view.zoom * dpr)
  const tick = (pos: number, length: number) => {
    const len = Math.round(length * dpr)
    if (side === 'top') ctx.fillRect(pos, thick - len, hair, len)
    else ctx.fillRect(thick - len, pos, len, hair)
  }
  const label = (pos: number, text: string, align: 'after' | 'before') => {
    const gap = Math.round(3 * dpr)
    ctx.save()
    if (side === 'top') {
      ctx.textAlign = align === 'after' ? 'left' : 'right'
      ctx.fillText(text, align === 'after' ? pos + gap : pos - gap, Math.round(2 * dpr))
    } else {
      ctx.translate(Math.round(2 * dpr), align === 'after' ? pos - gap : pos + gap)
      ctx.rotate(-Math.PI / 2)
      ctx.textAlign = align === 'after' ? 'left' : 'right'
      ctx.fillText(text, 0, 0)
    }
    ctx.restore()
  }

  const start = view.worldStart - view.origin
  const ticks = rulerTicks(start, start + cssLength / view.zoom, view.zoom)
  ctx.font = `${10 * dpr}px ${palette.font}`
  ctx.textBaseline = 'top'
  const selection = view.selection?.map((world) => along(world)) as [number, number] | undefined
  if (selection) {
    ctx.fillStyle = palette.brand
    ctx.globalAlpha = 0.12
    if (side === 'top') ctx.fillRect(selection[0], 0, selection[1] - selection[0], thick)
    else ctx.fillRect(0, selection[0], thick, selection[1] - selection[0])
    ctx.globalAlpha = 1
  }
  ctx.fillStyle = palette.tick
  for (const at of ticks.minor) tick(along(at + view.origin), MINOR_TICK_PX)
  for (const at of ticks.major) tick(along(at + view.origin), MAJOR_TICK_PX)
  /* the selection's own numbers win over the regular labels near them */
  const clearance = Math.round(44 * dpr)
  ctx.fillStyle = palette.label
  for (const at of ticks.major) {
    const pos = along(at + view.origin)
    if (selection && selection.some((edge) => Math.abs(edge - pos) < clearance)) continue
    label(pos, formatRulerValue(at), 'after')
  }
  if (selection && view.selection) {
    ctx.fillStyle = palette.brand
    tick(selection[0], thick / dpr)
    tick(selection[1], thick / dpr)
    label(selection[0], formatRulerValue(view.selection[0] - view.origin), 'before')
    label(selection[1], formatRulerValue(view.selection[1] - view.origin), 'after')
  }
  /* the hairline between the ruler and the canvas */
  ctx.fillStyle = palette.line
  if (side === 'top') ctx.fillRect(0, thick - hair, width, hair)
  else ctx.fillRect(thick - hair, 0, hair, height)
}

/** Rulers docked on the stage's top and left edges (⇧R), in world px, counting
 *  from the selection's top-left or else the world origin. Dragging out of
 *  one creates a guide. Drawn on `<canvas>` straight from store
 *  subscriptions, so pan and zoom never re-render React. */
export function Rulers({ stage }: { stage: RefObject<HTMLDivElement | null> }) {
  const top = useRef<HTMLCanvasElement>(null)
  const left = useRef<HTMLCanvasElement>(null)
  const drag = useGuideDrag((s) => s.drag)
  const t = useT()

  useEffect(() => {
    let raf = 0
    let palette: Palette | null = null
    function paint() {
      raf = 0
      const el = stage.current
      const topEl = top.current
      const leftEl = left.current
      if (!el || !topEl || !leftEl) return
      palette ??= readPalette(topEl)
      const vp = useCamera.getState().viewport
      const box = el.getBoundingClientRect()
      const selection = rulerSelection()
      const topBox = topEl.getBoundingClientRect()
      const leftBox = leftEl.getBoundingClientRect()
      paintRuler(
        topEl,
        'top',
        {
          worldStart: (topBox.left - box.left - vp.x) / vp.zoom,
          zoom: vp.zoom,
          origin: selection?.x ?? 0,
          selection: selection ? [selection.x, selection.x + selection.width] : null,
        },
        palette,
      )
      paintRuler(
        leftEl,
        'left',
        {
          worldStart: (leftBox.top - box.top - vp.y) / vp.zoom,
          zoom: vp.zoom,
          origin: selection?.y ?? 0,
          selection: selection ? [selection.y, selection.y + selection.height] : null,
        },
        palette,
      )
    }
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(paint)
    }
    /* a theme switch changes every token the rulers are painted in */
    const repaint = () => {
      palette = null
      schedule()
    }
    paint()
    const unsub = useStore.subscribe((s, prev) => {
      if (
        s.selectedIds !== prev.selectedIds ||
        s.selectedSectionIds !== prev.selectedSectionIds ||
        pageSections(s) !== pageSections(prev) ||
        s.canvas?.frames !== prev.canvas?.frames ||
        s.activePageId !== prev.activePageId
      )
        schedule()
    })
    const unsubDraft = useSectionDraft.subscribe(schedule)
    const unsubCamera = useCamera.subscribe(schedule)
    const resize = new ResizeObserver(schedule)
    if (stage.current) resize.observe(stage.current)
    const theme = new MutationObserver(repaint)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })
    const dpr = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    dpr.addEventListener('change', schedule)
    void document.fonts?.ready.then(repaint)
    return () => {
      unsub()
      unsubDraft()
      unsubCamera()
      resize.disconnect()
      theme.disconnect()
      dpr.removeEventListener('change', schedule)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [stage])

  function onRulerDown(e: ReactPointerEvent<HTMLCanvasElement>, axis: Axis) {
    /* the drawing tools and the hand still have the press; the rulers are
       never a place to draw, so a ruler press always stops here */
    e.stopPropagation()
    if (!grabsGuides() || !stage.current) return
    dragGuide(e, stage.current, axis, null)
  }

  return (
    <>
      {/* docked on the stage's edges, above the top bar: the page moves the
          bar and its floating chrome RULER_PX in */}
      <div data-rulers="" className="pointer-events-none absolute inset-0 z-[28]">
        <canvas
          ref={top}
          data-ruler="top"
          aria-label={t('stage.rulerHorizontal')}
          className="pointer-events-auto absolute top-0 block cursor-row-resize touch-none"
          /* a canvas keeps its intrinsic width between left and right offsets */
          style={{ left: RULER_PX, width: `calc(100% - ${RULER_PX}px)`, height: RULER_PX }}
          onPointerDown={(e) => onRulerDown(e, 'h')}
        />
        <canvas
          ref={left}
          data-ruler="left"
          aria-label={t('stage.rulerVertical')}
          className="pointer-events-auto absolute left-0 block cursor-col-resize touch-none"
          style={{ top: RULER_PX, width: RULER_PX, height: `calc(100% - ${RULER_PX}px)` }}
          onPointerDown={(e) => onRulerDown(e, 'v')}
        />
        <div
          className="pointer-events-auto absolute left-0 top-0 bg-surface shadow-[inset_-1px_-1px_0_var(--line)]"
          style={{ width: RULER_PX, height: RULER_PX }}
          onPointerDown={(e) => e.stopPropagation()}
        />
      </div>
      {drag && (
        <div
          data-guide-position=""
          className={cn(
            'pointer-events-none absolute z-[29] whitespace-nowrap rounded-tag px-1.5 py-0.5 font-mono text-micro tabular-nums shadow-pop',
            drag.removing ? 'bg-surface text-ink-faint' : 'bg-brand text-white',
          )}
          style={{ left: drag.x + 12, top: drag.y + 12 }}
        >
          {drag.removing ? t('stage.guideRemove') : `${drag.axis === 'v' ? 'X' : 'Y'} ${formatRulerValue(drag.value)}`}
        </div>
      )}
    </>
  )
}

function samePlacedGuides(a: PlacedGuide[], b: PlacedGuide[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x.guide !== y.guide || x.at !== y.at) return false
    if (x.span === null ? y.span !== null : y.span === null || x.span.from !== y.span.from || x.span.to !== y.span.to)
      return false
  }
  return true
}

/** The page's ruler guides, drawn in world coordinates inside the world
 *  layer: a hairline (counter-scaled through --zoom) inside a few screen px
 *  of grabbable band. Drag one to move it, back onto its ruler to remove it;
 *  click one and Delete removes it. */
export const GuideLines = memo(function GuideLines({ stage }: { stage: RefObject<HTMLDivElement | null> }) {
  /* the same breakpoint snapping reads, so a guide is drawn exactly when it snaps */
  const phone = useCanvasLayout() === 'phone'
  /* the placed list is a fresh array each time: compare guide, at and span so an unrelated edit to a frame does
     not draw them again */
  const guides = useStoreWithEqualityFn(useStore, (s) => visibleGuides({ ...s, phone }), samePlacedGuides)
  const selectedId = useStore((s) => s.selectedGuideId)
  const dragging = useGuideDrag((s) => s.drag !== null)

  /* Delete removes the selected guide before the canvas's own handler can
     take the (already deselected) frames; any press elsewhere lets go */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const s = useStore.getState()
      const id = s.selectedGuideId
      if (!id || isTypingTarget(e.target)) return
      if (e.key === 'Escape') return s.selectGuide(null)
      if ((e.key !== 'Delete' && e.key !== 'Backspace') || e.repeat) return
      if (!canEditOpenCanvas(s)) return s.selectGuide(null)
      /* a guide out of sight (rulers off, chrome hidden, another page, a
         phone) is not there to delete: let go of it and leave the key be */
      const placed = visibleGuides(s).find((g) => g.guide.id === id)
      if (!placed) return s.selectGuide(null)
      e.preventDefault()
      e.stopImmediatePropagation()
      s.selectGuide(null)
      if (s.canvas) void commitGuide(s.canvas.id, placed.guide, null)
    }
    function onDown(e: PointerEvent) {
      if (!(e.target as Element | null)?.closest?.('[data-guide]')) useStore.getState().selectGuide(null)
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [])

  const band = `calc(${GUIDE_GRAB_PX * 2 + 1}px / var(--zoom, 1))`
  return (
    <>
      {guides.map((placed) => {
        const { guide, axis, at, span } = placed
        const vertical = axis === 'v'
        const on = guide.id === selectedId
        const from = span ? span.from : -GUIDE_REACH
        const length = span ? span.to - span.from : GUIDE_REACH * 2
        return (
          <div
            key={guide.id}
            data-guide={guide.id}
            data-axis={axis}
            data-selected={on ? '' : undefined}
            className={cn(
              'group/guide absolute z-[2] flex touch-none justify-center',
              vertical ? 'cursor-col-resize' : 'cursor-row-resize flex-col',
              dragging && 'pointer-events-none',
            )}
            style={
              vertical
                ? { left: at, top: from, height: length, width: band, translate: '-50% 0' }
                : { top: at, left: from, width: length, height: band, translate: '0 -50%' }
            }
            onPointerDown={(e) => {
              if (!grabsGuides() || !stage.current) return
              dragGuide(e, stage.current, axis, guide)
            }}
          >
            <div
              className={cn(
                'pointer-events-none shrink-0 group-hover/guide:bg-brand',
                on ? 'bg-brand' : 'bg-brand/60',
                vertical ? 'h-full w-[calc(1px/var(--zoom,1))]' : 'h-[calc(1px/var(--zoom,1))] w-full',
              )}
            />
          </div>
        )
      })}
    </>
  )
})
