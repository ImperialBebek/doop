import type { CanvasGuide, Frame } from './types.ts'

export type GuideFrame = Pick<Frame, 'id' | 'x' | 'y' | 'width' | 'height' | 'rotation'>

export interface PlacedGuide {
  guide: CanvasGuide
  axis: 'v' | 'h'
  at: number
  span: { from: number; to: number } | null
}

/** Guides one canvas may hold across all of its pages. */
export const MAX_GUIDES = 500
/** How far from the world origin a guide may sit, in world px. */
export const MAX_GUIDE_POSITION = 1_000_000

const GUIDE_ID = /^[\w-]{1,40}$/

export function isGuideId(value: string): boolean {
  return GUIDE_ID.test(value)
}

/** A guide position is kept to a hundredth of a world px: finer than any
 *  zoom can show, coarse enough that a round trip compares equal. */
export function roundGuidePosition(at: number): number {
  const rounded = Math.round(at * 100) / 100
  return rounded === 0 ? 0 : rounded
}

export function sameGuide(a: CanvasGuide | null | undefined, b: CanvasGuide | null | undefined): boolean {
  if (!a || !b) return !a && !b
  return a.id === b.id && a.pageId === b.pageId && a.axis === b.axis && a.at === b.at && a.frameId === b.frameId
}

export function frameOffset(guide: CanvasGuide, frame: GuideFrame): number | null {
  if (frame.rotation) return null
  if (guide.frameId !== undefined && guide.frameId !== frame.id) return null
  const [origin, size] = guide.axis === 'v' ? [frame.x, frame.width] : [frame.y, frame.height]
  const offset = roundGuidePosition(guide.frameId !== undefined ? guide.at : guide.at - origin)
  return offset >= 0 && offset <= roundGuidePosition(size) ? offset : null
}

export function ownGuide(guide: CanvasGuide, under: GuideFrame | undefined): CanvasGuide {
  if (!under || under.rotation) return guide
  const [origin, size] = guide.axis === 'v' ? [under.x, under.width] : [under.y, under.height]
  const raw = guide.at - origin
  if (raw < -0.01 || raw > size + 0.01) return guide
  const at = roundGuidePosition(Math.max(0, Math.min(size, raw)))
  return { ...guide, at, frameId: under.id }
}

export function placeGuides(
  guides: readonly CanvasGuide[],
  pageId: string | null,
  frames: readonly GuideFrame[],
): PlacedGuide[] {
  const byId = new Map(frames.map((frame) => [frame.id, frame]))
  const placed: PlacedGuide[] = []
  for (const guide of guides) {
    if (guide.frameId !== undefined) {
      const frame = byId.get(guide.frameId)
      if (!frame) continue
      const offset = frameOffset(guide, frame)
      if (offset === null) continue
      const isVertical = guide.axis === 'v'
      const at = roundGuidePosition((isVertical ? frame.x : frame.y) + offset)
      const span = isVertical
        ? { from: frame.y, to: frame.y + frame.height }
        : { from: frame.x, to: frame.x + frame.width }
      placed.push({ guide, axis: guide.axis, at, span })
      continue
    }
    if (guide.pageId !== pageId) continue
    placed.push({ guide, axis: guide.axis, at: guide.at, span: null })
  }
  return placed
}

export type AgentGuide = ({ x: number } | { y: number }) & { canvas?: true }

export function frameRulerGuides(guides: readonly CanvasGuide[], frame: GuideFrame & { pageId: string }): AgentGuide[] {
  const result: AgentGuide[] = []
  for (const guide of guides) {
    if (guide.frameId === undefined && guide.pageId !== frame.pageId) continue
    const offset = frameOffset(guide, frame)
    if (offset === null) continue
    const position = guide.axis === 'v' ? { x: offset } : { y: offset }
    result.push(guide.frameId === undefined ? { ...position, canvas: true } : position)
  }
  return result
}

export function canvasRulerGuides(
  guides: readonly CanvasGuide[],
): (({ x: number } | { y: number }) & { pageId: string })[] {
  const result: (({ x: number } | { y: number }) & { pageId: string })[] = []
  for (const guide of guides) {
    if (guide.frameId !== undefined) continue
    result.push(guide.axis === 'v' ? { x: guide.at, pageId: guide.pageId } : { y: guide.at, pageId: guide.pageId })
  }
  return result
}
