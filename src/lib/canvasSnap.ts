import { rotatedBounds } from '../../shared/frameRotation'
import { frameSection, sectionParent } from '../../shared/sectionGeometry'
import type { CanvasSection } from '../../shared/types'
import { currentPageCanvas } from './pages'
import { pageSections } from './sectionEdits'
import type { Rect } from './snap'
import { useStore } from './store'

type SnapOptions = {
  frames?: ReadonlySet<string>
  sections?: ReadonlySet<string>
  includeSections?: boolean
}

export function canvasSnapTargets(
  { frames, sections, includeSections = true }: SnapOptions = {},
  copies: readonly CanvasSection[] = [],
) {
  const stationary = includeSections
    ? (pageSections(useStore.getState()) ?? []).filter((s) => !sections?.has(s.id))
    : []
  stationary.push(...copies)
  const boxes: Rect[] = []
  for (const frame of currentPageCanvas()?.frames ?? []) {
    if (frame.hidden || frames?.has(frame.id)) continue
    boxes.push(frame.rotation ? rotatedBounds(frame, frame.rotation) : frame)
  }
  return { sections: stationary, frames: boxes, all: [...stationary, ...boxes] }
}

export function spacingPeers(box: Rect, targets: ReturnType<typeof canvasSnapTargets>, kind: 'section' | 'frame') {
  const { sections, frames } = targets
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  const inLine = (r: Rect) => (r.x < x && x < r.x + r.width) || (r.y < y && y < r.y + r.height)
  if (kind === 'section') {
    const parent = sectionParent(box, sections)
    return sections.filter((s) => inLine(s) && sectionParent(s, sections) === parent)
  }
  if (!sections.length) return frames
  const parent = frameSection(box, sections)
  return frames.filter((frame) => inLine(frame) && frameSection(frame, sections) === parent)
}
