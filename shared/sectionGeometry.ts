import { boundsOf, type Box } from './bounds.ts'
import { rotatedBounds, type TurnedRect } from './frameRotation.ts'
import type { SectionChange } from './sectionWrites.ts'
import type { CanvasSection, Frame } from './types.ts'

export const DEFAULT_SECTION_PADDING = 80
export const DEFAULT_SECTION_RADIUS = 8
export const MAX_SECTION_RADIUS = 10_000
export type SectionAlignment = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'
type SectionFrame = TurnedRect & Pick<Frame, 'id' | 'locked'>
const EPSILON = 1e-6

function encloses(box: Box, child: Box) {
  return (
    child.x >= box.x - EPSILON &&
    child.y >= box.y - EPSILON &&
    child.x + child.width <= box.x + box.width + EPSILON &&
    child.y + child.height <= box.y + box.height + EPSILON
  )
}

const area = (box: Box) => box.width * box.height
const frameBounds = (frame: TurnedRect) => rotatedBounds(frame, frame.rotation ?? 0)

function enclosingSection(box: Box, sections: readonly CanvasSection[], minArea = 0) {
  let owner: CanvasSection | undefined
  let bestArea = Infinity
  for (const candidate of sections) {
    const size = area(candidate)
    if (size <= minArea || size > bestArea || !encloses(candidate, box)) continue
    owner = candidate
    bestArea = size
  }
  return owner
}

export function frameSection(frame: TurnedRect, sections: readonly CanvasSection[]) {
  return enclosingSection(frameBounds(frame), sections)
}

export function sectionParent(section: Box, sections: readonly CanvasSection[]) {
  return enclosingSection(section, sections, area(section))
}

export function sectionHierarchy(sections: readonly CanvasSection[]) {
  const roots: CanvasSection[] = []
  const parentById = new Map<string, CanvasSection>()
  const childrenById = new Map<string, CanvasSection[]>()
  for (const section of sections) {
    const parent = sectionParent(section, sections)
    if (!parent) {
      roots.push(section)
      continue
    }
    parentById.set(section.id, parent)
    const children = childrenById.get(parent.id)
    if (children) children.push(section)
    else childrenById.set(parent.id, [section])
  }
  return { roots, parentById, childrenById }
}

function selectedIds(ids: readonly string[], childrenById: ReadonlyMap<string, CanvasSection[]>) {
  const inside = new Set(ids)
  for (const id of inside) {
    for (const child of childrenById.get(id) ?? []) inside.add(child.id)
  }
  return inside
}

export function sectionBranches<F extends SectionFrame>(
  page: readonly CanvasSection[],
  frames: readonly F[],
  ids: readonly string[],
) {
  const inside = selectedIds(ids, sectionHierarchy(page).childrenById)
  return {
    sections: page.filter((section) => inside.has(section.id)),
    frames: frames.filter((frame) => {
      const owner = frameSection(frame, page)
      return owner && inside.has(owner.id)
    }),
  }
}

function collectContents<F extends SectionFrame>(
  section: CanvasSection,
  sections: readonly CanvasSection[],
  frames: readonly F[],
  tree: ReturnType<typeof sectionHierarchy>,
  locations?: readonly { box: Box; owner: CanvasSection | undefined }[],
) {
  const inside = selectedIds([section.id], tree.childrenById)
  const descendants = sections.filter((other) => other.id !== section.id && inside.has(other.id))
  const members = frames.filter((frame, i) => {
    const location = locations?.[i]
    const box = location?.box ?? frameBounds(frame)
    if (!encloses(section, box)) return false
    const owner = location ? location.owner : enclosingSection(box, sections)
    return !!owner && inside.has(owner.id)
  })
  return {
    pageSections: sections,
    pageFrames: frames,
    parentById: tree.parentById,
    parent: tree.parentById.get(section.id),
    children: tree.childrenById.get(section.id) ?? [],
    sections: [section, ...descendants],
    frames: members,
  }
}

export function sectionContents<F extends SectionFrame>(
  section: CanvasSection,
  sections: readonly CanvasSection[],
  frames: readonly F[],
) {
  return collectContents(section, sections, frames, sectionHierarchy(sections))
}

export function pageSectionContents<F extends SectionFrame>(sections: readonly CanvasSection[], frames: readonly F[]) {
  const tree = sectionHierarchy(sections)
  const locations = frames.map((frame) => {
    const box = frameBounds(frame)
    return { box, owner: enclosingSection(box, sections) }
  })
  return sections.map((section) => collectContents(section, sections, frames, tree, locations))
}

type Contents = Pick<ReturnType<typeof sectionContents>, 'sections' | 'frames'>

export function translateSection(contents: Contents, dx: number, dy: number) {
  const translate = (box: Box) => ({ x: box.x + dx, y: box.y + dy })
  return {
    changes: contents.sections.map((before) => ({ before, after: { ...before, ...translate(before) } })),
    frames: contents.frames
      .filter((frame) => !frame.locked)
      .map((frame) => ({
        id: frame.id,
        before: { x: frame.x, y: frame.y },
        after: translate(frame),
      })),
  }
}

function contentBounds(frames: readonly TurnedRect[], children: readonly CanvasSection[]) {
  return boundsOf([...frames.map(frameBounds), ...children])
}

export function paddedBounds(
  frames: readonly TurnedRect[],
  children: readonly CanvasSection[] = [],
  padding = DEFAULT_SECTION_PADDING,
) {
  const box = contentBounds(frames, children)
  if (!box) return null
  const bounds = paddedBox(box, padding)
  return children.some((child) => area(child) >= area(bounds)) ? paddedBox(bounds, 1) : bounds
}

function paddedBox(box: Box, padding = DEFAULT_SECTION_PADDING) {
  const x = Math.floor(box.x - padding + EPSILON)
  const y = Math.floor(box.y - padding + EPSILON)
  return {
    x,
    y,
    width: Math.ceil(box.x + box.width + padding - EPSILON) - x,
    height: Math.ceil(box.y + box.height + padding - EPSILON) - y,
  }
}

function growAround(parent: CanvasSection, child: CanvasSection) {
  const padded = paddedBox(child, parent.padding)
  const x = child.x < parent.x - EPSILON ? padded.x : parent.x
  const y = child.y < parent.y - EPSILON ? padded.y : parent.y
  const right = parent.x + parent.width
  const bottom = parent.y + parent.height
  const width = (child.x + child.width > right + EPSILON ? padded.x + padded.width : right) - x
  const height = (child.y + child.height > bottom + EPSILON ? padded.y + padded.height : bottom) - y
  const expanded = { ...parent, x, y, width, height }
  return area(expanded) > area(child)
    ? expanded
    : { ...parent, ...paddedBox(child, Math.max(1, parent.padding ?? DEFAULT_SECTION_PADDING)) }
}

function growAncestors(
  section: CanvasSection,
  sections: readonly CanvasSection[],
  parentById: ReadonlyMap<string, CanvasSection>,
) {
  const changes = []
  const changed = new Map([[section.id, section]])
  let child = section
  for (let parent = parentById.get(child.id); parent; parent = parentById.get(parent.id)) {
    if (encloses(parent, child) && area(parent) > area(child)) break
    child = growAround(parent, child)
    changes.push({ before: parent, after: child })
    changed.set(parent.id, child)
  }
  const proposed = sections.map((s) => changed.get(s.id) ?? s)
  if (proposed.some((s) => sectionParent(s, proposed)?.id !== parentById.get(s.id)?.id)) return 'conflict'
  return { changes, proposed }
}

export function fitSectionContents(
  contents: ReturnType<typeof sectionContents>,
  next = contents.sections[0]!,
): ReturnType<typeof translateSection> | 'conflict' | null {
  const { pageSections, parentById, sections, frames } = contents
  const box = paddedBounds(frames, sections.slice(1), next.padding)
  if (!box) return null
  const after = { ...next, ...box }
  const ancestors = growAncestors(after, pageSections, parentById)
  if (ancestors === 'conflict') return ancestors
  for (const frame of contents.pageFrames) {
    const bounds = frameBounds(frame)
    if (enclosingSection(bounds, pageSections)?.id !== enclosingSection(bounds, ancestors.proposed)?.id)
      return 'conflict'
  }
  return { changes: [{ before: sections[0]!, after }, ...ancestors.changes], frames: [] }
}

export function insertSection(
  after: CanvasSection,
  sections: readonly CanvasSection[],
  wrap?: { selected: readonly SectionFrame[]; pageFrames: readonly SectionFrame[] },
): SectionChange[] | 'conflict' {
  const insert = { before: null, after }
  if (!wrap || !sections.length) return [insert]
  const { selected, pageFrames } = wrap
  const owners = new Set(selected.map((frame) => frameSection(frame, sections)))
  const parent = owners.size === 1 ? owners.values().next().value : undefined
  const proposed = [...sections, after]
  const { parentById } = sectionHierarchy(sections)
  if (parent) parentById.set(after.id, parent)
  const grown = parent ? growAncestors(after, proposed, parentById) : { proposed, changes: [] }
  if (grown === 'conflict') return 'conflict'
  const branch = sectionContents(after, grown.proposed, selected)
  if (branch.frames.length !== selected.length) return 'conflict'
  if (branch.children.some((child) => parentById.get(child.id)?.id !== branch.parent?.id)) return 'conflict'
  const picked = new Set(selected.map((frame) => frame.id))
  for (const frame of pageFrames) {
    if (picked.has(frame.id)) continue
    const box = frameBounds(frame)
    const before = enclosingSection(box, sections)
    const owner = enclosingSection(box, grown.proposed)
    if (owner?.id !== before?.id && !(owner === after && before === parent)) return 'conflict'
  }
  return [insert, ...grown.changes]
}

export function alignSectionContents(contents: ReturnType<typeof sectionContents>, alignment: SectionAlignment) {
  const [parent, ...children] = contents.sections
  const frames = contents.frames.filter((frame) => !frame.locked)
  const box = contentBounds(frames, children)
  if (!box || !parent) return { changes: [], frames: [] }
  const horizontal = alignment === 'left' || alignment === 'center' || alignment === 'right'
  const start = horizontal ? parent.x - box.x : parent.y - box.y
  const space = horizontal ? parent.width - box.width : parent.height - box.height
  const factor =
    alignment === 'left' || alignment === 'top' ? 0 : alignment === 'right' || alignment === 'bottom' ? 1 : 0.5
  const delta = start + space * factor
  if (Math.abs(delta) < EPSILON) return { changes: [], frames: [] }
  const move = translateSection({ sections: children, frames }, horizontal ? delta : 0, horizontal ? 0 : delta)
  const moved = new Map(move.changes.map(({ after }) => [after.id, after]))
  const proposed = contents.pageSections.map((s) => moved.get(s.id) ?? s)
  if (proposed.some((s) => sectionParent(s, proposed)?.id !== contents.parentById.get(s.id)?.id)) return 'conflict'
  const positions = new Map(move.frames.map((f) => [f.id, f.after]))
  for (const frame of contents.pageFrames) {
    const position = positions.get(frame.id)
    const after = position ? { ...position, width: frame.width, height: frame.height, rotation: frame.rotation } : frame
    if (frameSection(frame, contents.pageSections)?.id !== frameSection(after, proposed)?.id) return 'conflict'
  }
  move.changes.unshift({ before: parent, after: parent })
  return move
}
