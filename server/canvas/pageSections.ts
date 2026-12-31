import { nextVersion } from '../../shared/frameFields.ts'
import { sectionHandoffRevision } from '../../shared/sectionHandoff.ts'
import type { CanvasPageInfo, CanvasSection } from '../../shared/types.ts'

// Undo can reuse an ID in the same millisecond as a clear, after its last revision left the page.
let lastRevision = 0

export function nextHandoffRevision(previous = 0) {
  lastRevision = nextVersion(Date.now(), Math.max(previous, lastRevision))
  return lastRevision
}

export function withSections(page: CanvasPageInfo, sections: CanvasSection[]): CanvasPageInfo {
  const { sections: before, sectionHandoffs, sectionHandoffRevisions: _revisions, ...rest } = page
  if (!sections.length) return rest
  const existing = new Set(before?.map(({ id }) => id))
  const ids = new Set(sections.map(({ id }) => id))
  const kept = sectionHandoffs?.filter(({ sectionId }) => ids.has(sectionId))
  let created: number | undefined
  const revisions = sections.map(({ id }): [string, number] => [
    id,
    existing.has(id) ? sectionHandoffRevision(page, id) : (created ??= nextHandoffRevision()),
  ])
  return {
    ...rest,
    sections,
    ...(kept?.length && { sectionHandoffs: kept }),
    sectionHandoffRevisions: Object.fromEntries(revisions),
  }
}
