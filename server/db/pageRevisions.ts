import type { CanvasPageInfo } from '../../shared/types.ts'

/** Actor cursors belong in snapshots and Postgres, but never in pages sent to clients. */
const revisions = new WeakMap<CanvasPageInfo, number>()

export function sectionRevision(page: CanvasPageInfo) {
  return revisions.get(page) ?? 0
}

export function markSectionRevision(page: CanvasPageInfo, revision: number | undefined) {
  if (revision) revisions.set(page, revision)
  return page
}

export function storedPage(page: CanvasPageInfo) {
  const revision = sectionRevision(page)
  return revision ? { ...page, sectionRevision: revision } : page
}

export function readPage({ sectionRevision, ...page }: CanvasPageInfo & { sectionRevision?: number }) {
  return markSectionRevision(page, sectionRevision)
}
