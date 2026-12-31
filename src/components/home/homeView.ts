import type { FolderSummary } from '../../../shared/folders'
import type { HomeScope } from '../../../shared/homeScope'
import type { CanvasMeta } from '../../../shared/types'
import type { PlainMessageKey } from '../../lib/i18n'
import { scopeParts } from '../AppRail'

/** how the list is ordered; the default is what the server already sends */
export type Sort = 'updated' | 'name' | 'created'
export const SORT_LABELS: Record<Sort, PlainMessageKey> = {
  updated: 'home.sortUpdated',
  name: 'home.sortName',
  created: 'home.sortCreated',
}
export const isSort = (value: string): value is Sort => Object.hasOwn(SORT_LABELS, value)

/** The canvases a view of Home lists, in order. */
export function canvasesInView(
  canvases: CanvasMeta[],
  scope: HomeScope,
  folders: FolderSummary[] | undefined,
  sort: Sort,
): CanvasMeta[] {
  const { workspaceId: ws, folderId } = scopeParts(scope)
  /* a canvas in a folder this person cannot open (one they were invited to) shows on the top level */
  const known = new Set((folders ?? []).map((f) => f.id))
  const inView = (c: CanvasMeta) =>
    folderId ? c.folderId === folderId : c.workspaceId === ws && (!c.folderId || (!!folders && !known.has(c.folderId)))
  const list = canvases.filter((c) =>
    ws ? inView(c) : scope === 'mine' ? !c.shared : scope === 'shared' ? !!c.shared : true,
  )
  if (sort === 'name') return [...list].sort((a, b) => a.name.localeCompare(b.name))
  if (sort === 'created') return [...list].sort((a, b) => b.createdAt - a.createdAt)
  return list
}
