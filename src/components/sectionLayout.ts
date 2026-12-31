import { alignSectionContents, type SectionAlignment } from '../../shared/sectionGeometry'
import { t } from '../lib/i18n'
import { useStore } from '../lib/store'
import { editSections } from '../lib/sectionEdits'
import type { contentsOf } from '../lib/sections'
import {
  AlignCenterHorizontalIcon,
  AlignCenterVerticalIcon,
  AlignEndHorizontalIcon,
  AlignEndVerticalIcon,
  AlignStartHorizontalIcon,
  AlignStartVerticalIcon,
} from './ui/icons'

export const ALIGNMENTS = [
  ['left', 'actions.alignLeft', AlignStartVerticalIcon],
  ['center', 'actions.alignHorizontalCenters', AlignCenterVerticalIcon],
  ['right', 'actions.alignRight', AlignEndVerticalIcon],
  ['top', 'actions.alignTop', AlignStartHorizontalIcon],
  ['middle', 'actions.alignVerticalCenters', AlignCenterHorizontalIcon],
  ['bottom', 'actions.alignBottom', AlignEndHorizontalIcon],
] as const

export function sectionLayout(contents: ReturnType<typeof contentsOf>) {
  const nested = contents.children.length > 0
  const canAlign = nested || contents.frames.some((f) => !f.locked)
  const canWrap = nested || !!contents.frames.length
  function align(direction: SectionAlignment) {
    const move = alignSectionContents(contents, direction)
    if (move === 'conflict') return useStore.getState().pushNotice(t('stage.sectionAlignConflict'))
    editSections(move.changes, move.frames)
  }
  return { canAlign, canWrap, align }
}
