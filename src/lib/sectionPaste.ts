import type { Box } from '../../shared/bounds'
import { rotatedBounds } from '../../shared/frameRotation'
import { pageFrames } from '../../shared/pages'
import { sectionParent } from '../../shared/sectionGeometry'
import type { CanvasSection, Frame } from '../../shared/types'
import { ApiError } from './api'
import type { Command, SectionPaste } from './history/entries'
import { t } from './i18n'
import { canEditOpenCanvas, useStore } from './store'

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

export function pasteObstacles(parent: CanvasSection, sections: CanvasSection[], frames: Frame[]) {
  return [
    ...sections.filter((s) => s.id !== parent.id && !sectionParent(parent, [s])),
    ...frames.map((f) => rotatedBounds(f, f.rotation ?? 0)),
  ].filter((box) => overlaps(box, parent))
}

export function pasteTarget({ pageId, parent, placement }: SectionPaste, created: Frame[] = []) {
  const state = useStore.getState()
  const { canvas } = state
  const current = canvas?.pages?.find((p) => p.id === pageId)?.sections ?? []
  const target = current.find((s) => s.id === parent.id)
  if (
    !canvas ||
    !canEditOpenCanvas(state) ||
    state.stalePages[pageId] ||
    !target ||
    target.x !== parent.x ||
    target.y !== parent.y ||
    target.width !== parent.width ||
    target.height !== parent.height
  )
    throw new ApiError(409, t('stage.sectionConflict'))
  const pasted = new Set(created.map((f) => f.id))
  const others = pageFrames(canvas, pageId).filter((f) => !pasted.has(f.id))
  if (pasteObstacles(target, current, others).some((b) => overlaps(b, placement)))
    throw new ApiError(409, t('stage.sectionConflict'))
  return target
}

export function checkPaste(edit: Command<'sections'> | undefined, paste: SectionPaste | undefined, created: Frame[]) {
  if (!paste) return edit
  const parent = pasteTarget(paste, created)
  if (edit?.changes.length) return { ...edit, changes: [{ before: parent, after: parent }, ...edit.changes] }
}
