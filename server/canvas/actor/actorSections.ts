import type { SectionCursor, SectionSnapshot } from '../../../actors/actor.ts'
import { canvasPages } from '../../../shared/pages.ts'
import { restoredSections } from '../../../shared/sectionSchemas.ts'
import type { Canvas } from '../../../shared/types.ts'
import { sectionRevision } from '../../db/pageRevisions.ts'

export function sectionCursors(canvas: Canvas): SectionCursor[] {
  return canvasPages(canvas).map((page) => ({ pageId: page.id, revision: sectionRevision(page) }))
}

export function readSectionMove({ pageId, revision, sections }: SectionSnapshot) {
  return { pageId, revision, sections: restoredSections.parse(JSON.parse(sections)) }
}
