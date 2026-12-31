import type { CanvasGuide } from './types.ts'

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
  return Math.round(at * 100) / 100
}

export function sameGuide(a: CanvasGuide | null | undefined, b: CanvasGuide | null | undefined): boolean {
  if (!a || !b) return !a && !b
  return a.id === b.id && a.pageId === b.pageId && a.axis === b.axis && a.at === b.at && a.frameId === b.frameId
}
