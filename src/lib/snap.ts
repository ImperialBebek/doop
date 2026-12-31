import type { CanvasGuide } from '../../shared/types'
import { equalSpacing } from './equalSpacing'
import type { ResizeHandle } from './elementResize'
import { MIN_FRAME_SIZE, movingEdges } from './frameResize'

const SNAP_PX = 8

export interface SnapGuide {
  /** 'v': vertical line at x=`at` spanning `from`..`to` in y; 'h': the converse */
  axis: 'v' | 'h'
  spacing?: boolean
  at: number
  from: number
  to: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface Point {
  x: number
  y: number
}

/** A line something can snap onto, with the span it covers along the other
 *  axis (empty for a ruler guide: it crosses the whole canvas, so the drawn
 *  snap line only needs to cover the dragged rect). */
interface Target {
  at: number
  from: number
  to: number
}

/* start / center / end of a span */
const lines = (pos: number, size: number) => [pos, pos + size / 2, pos + size]
/* the one edge a resize drags, as an offset from the rect's start */
const edgeOffset = (edge: 'start' | 'end' | null, size: number) =>
  edge === 'start' ? [0] : edge === 'end' ? [size] : []

function frameTargets(others: readonly Rect[], key: 'x' | 'y'): Target[] {
  return others.flatMap((o) =>
    lines(o[key], key === 'x' ? o.width : o.height).map((at) =>
      key === 'x' ? { at, from: o.y, to: o.y + o.height } : { at, from: o.x, to: o.x + o.width },
    ),
  )
}

function guideTargets(guides: readonly Pick<CanvasGuide, 'axis' | 'at'>[], axis: 'v' | 'h'): Target[] {
  return guides.filter((g) => g.axis === axis).map((g) => ({ at: g.at, from: Infinity, to: -Infinity }))
}

function closest(ownOffsets: number[], base: number, targets: readonly Target[], tol: number) {
  let hit: { delta: number; target: Target } | null = null
  for (const target of targets) {
    for (const offset of ownOffsets) {
      const delta = target.at - (base + offset)
      if (Math.abs(delta) <= tol && (!hit || Math.abs(delta) < Math.abs(hit.delta))) hit = { delta, target }
    }
  }
  return hit
}

function alignmentGuide(axis: SnapGuide['axis'], target: Target, from: number, size: number): SnapGuide {
  return { axis, at: target.at, from: Math.min(from, target.from), to: Math.max(from + size, target.to) }
}

export function snapFrame(
  mode: 'move' | 'resize',
  rect: Rect,
  others: readonly Rect[],
  zoom: number,
  guides: readonly Pick<CanvasGuide, 'axis' | 'at'>[] = [],
  handle: ResizeHandle = 'se',
  { moveAxis, peers }: { moveAxis?: 'x' | 'y'; peers?: readonly Rect[] } = {},
): Rect & { guides: SnapGuide[] } {
  const tol = SNAP_PX / zoom
  let { x, y, width, height } = rect
  const xTargets = moveAxis === 'y' ? [] : [...frameTargets(others, 'x'), ...guideTargets(guides, 'v')]
  const yTargets = moveAxis === 'x' ? [] : [...frameTargets(others, 'y'), ...guideTargets(guides, 'h')]
  const edges = movingEdges(handle)
  let gx = closest(mode === 'move' ? lines(0, width) : edgeOffset(edges.x, width), x, xTargets, tol)
  let gy = closest(mode === 'move' ? lines(0, height) : edgeOffset(edges.y, height), y, yTargets, tol)
  const shown: SnapGuide[] = []
  if (mode === 'move') {
    function offset(key: 'x' | 'y', edge: ReturnType<typeof closest>) {
      if (!peers || (moveAxis && moveAxis !== key)) return edge?.delta ?? 0
      const gap = equalSpacing(rect, peers, key, tol)
      if (!gap || (edge && gap.delta !== edge.delta && Math.abs(edge.delta) <= Math.abs(gap.delta)))
        return edge?.delta ?? 0
      shown.push(...gap.guides)
      return gap.delta
    }
    const dx = offset('x', gx)
    const dy = offset('y', gy)
    if (gx?.delta !== dx) gx = null
    if (gy?.delta !== dy) gy = null
    x += dx
    y += dy
  } else {
    /* a snap that would shrink past the minimum loses to the clamp; a
       start edge that snaps carries the position with it */
    const w = edges.x === 'start' ? width - (gx?.delta ?? 0) : width + (gx?.delta ?? 0)
    if (gx && w >= MIN_FRAME_SIZE) {
      if (edges.x === 'start') x += gx.delta
      width = w
    } else gx = null
    const h = edges.y === 'start' ? height - (gy?.delta ?? 0) : height + (gy?.delta ?? 0)
    if (gy && h >= MIN_FRAME_SIZE) {
      if (edges.y === 'start') y += gy.delta
      height = h
    } else gy = null
  }
  if (gx) shown.push(alignmentGuide('v', gx.target, y, height))
  if (gy) shown.push(alignmentGuide('h', gy.target, x, width))
  return { x, y, width, height, guides: shown }
}

export function snapDrawing(
  origin: Point,
  pointer: Point,
  others: readonly Rect[],
  zoom: number,
  guides: readonly Pick<CanvasGuide, 'axis' | 'at'>[],
) {
  const tol = SNAP_PX / zoom
  function span(key: 'x' | 'y', axis: SnapGuide['axis']) {
    const targets = [...frameTargets(others, key), ...guideTargets(guides, axis)]
    const a = closest([0], origin[key], targets, tol)?.target
    const b = closest([0], pointer[key], targets, tol)?.target
    const start = a?.at ?? origin[key]
    const end = b?.at ?? pointer[key]
    if (start === end && origin[key] !== pointer[key]) {
      return { at: Math.min(origin[key], pointer[key]), size: Math.abs(pointer[key] - origin[key]), hits: [] }
    }
    const hits = (a === b ? [a] : [a, b]).filter((target) => target !== undefined)
    return { at: Math.min(start, end), size: Math.max(1, Math.abs(end - start)), hits }
  }
  const x = span('x', 'v')
  const y = span('y', 'h')
  const shown: SnapGuide[] = []
  for (const line of x.hits) shown.push(alignmentGuide('v', line, y.at, y.size))
  for (const line of y.hits) shown.push(alignmentGuide('h', line, x.at, x.size))
  return { drawing: { x: x.at, y: y.at, width: x.size, height: y.size }, guides: shown }
}

/** How far `value` has to travel to land on the nearest guide of `axis`
 *  within the snap tolerance, or 0 when none is that close. */
export function guideDelta(
  value: number,
  guides: readonly Pick<CanvasGuide, 'axis' | 'at'>[],
  axis: 'v' | 'h',
  zoom: number,
): number {
  const hit = closest([0], value, guideTargets(guides, axis), SNAP_PX / zoom)
  return hit?.delta ?? 0
}

/** A point pulled onto the nearest vertical and horizontal guides — where a
 *  drawing tool starts, ends or places an anchor. */
export function snapPointToGuides(
  point: Point,
  guides: readonly Pick<CanvasGuide, 'axis' | 'at'>[],
  zoom: number,
): Point {
  return {
    x: point.x + guideDelta(point.x, guides, 'v', zoom),
    y: point.y + guideDelta(point.y, guides, 'h', zoom),
  }
}

export function snapGuideAt(
  at: number,
  axis: 'v' | 'h',
  boxes: readonly Rect[],
  zoom: number,
): { at: number; box: Rect | null } {
  const tol = SNAP_PX / zoom
  let best: { at: number; dist: number; box: Rect } | null = null
  for (const box of boxes) {
    const [pos, size] = axis === 'v' ? [box.x, box.width] : [box.y, box.height]
    for (const target of lines(pos, size)) {
      const dist = Math.abs(target - at)
      if (dist <= tol && (!best || dist < best.dist)) best = { at: target, dist, box }
    }
  }
  return best ? { at: best.at, box: best.box } : { at, box: null }
}
