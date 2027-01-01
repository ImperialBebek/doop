import type { CanvasSection } from './types.ts'

export const MAX_SECTIONS = 200

export type SectionChange = { before: CanvasSection | null; after: CanvasSection | null; index?: number }

export function sameSection(a: CanvasSection | null, b: CanvasSection | null): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.id === b.id &&
      a.name === b.name &&
      a.x === b.x &&
      a.y === b.y &&
      a.width === b.width &&
      a.height === b.height &&
      a.color === b.color &&
      a.colorToken === b.colorToken &&
      a.colorTokenOpacity === b.colorTokenOpacity &&
      a.fillOpacity === b.fillOpacity &&
      a.stroke === b.stroke &&
      a.strokeToken === b.strokeToken &&
      a.strokeWidth === b.strokeWidth &&
      a.borderRadius === b.borderRadius &&
      a.padding === b.padding)
  )
}

export function applySectionChanges(
  current: readonly CanvasSection[],
  changes: readonly SectionChange[],
): CanvasSection[] | null {
  const inserts: { index: number; section: CanvasSection }[] = []
  const next = new Map(current.map((section) => [section.id, section]))
  for (const { before, after, index } of changes) {
    const id = before?.id ?? after?.id
    if (!id || !sameSection(next.get(id) ?? null, before)) return null
    if (!before && after && index !== undefined) inserts.push({ index, section: after })
    else if (after) next.set(id, after)
    else next.delete(id)
  }
  const result = [...next.values()]
  for (const { index, section } of inserts.sort((a, b) => a.index - b.index)) result.splice(index, 0, section)
  return result
}
