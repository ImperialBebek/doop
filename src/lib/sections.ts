import { nanoid } from 'nanoid'
import {
  fitSectionContents,
  sectionBranches,
  insertSection,
  paddedBounds,
  sectionContents,
} from '../../shared/sectionGeometry'
import type { CanvasSection, Frame } from '../../shared/types'
import { MAX_SECTIONS, sameSection } from '../../shared/sectionWrites'
import { canEditOpenCanvas, useStore } from './store'
import { pageFrames } from '../../shared/pages'
import { editSections, pageSections } from './sectionEdits'
import type { WorldBox } from './viewFit'
import { t } from './i18n'
import { activePageFrames, pageHtmlReady } from './pages'

export function contentsOf(
  section: CanvasSection,
  canvas = useStore.getState().canvas,
  activePageId = useStore.getState().activePageId,
) {
  const frames = canvas && activePageId ? pageFrames(canvas, activePageId) : []
  return sectionContents(section, canvas?.pages?.find((page) => page.id === activePageId)?.sections ?? [], frames)
}

export function selectedSections(state = useStore.getState()) {
  return (pageSections(state) ?? []).filter((section) => state.selectedSectionIds.includes(section.id))
}

export function removeSelectedSections() {
  editSections(selectedSections().map((before) => ({ before, after: null })))
}

export function selectedBranch(state = useStore.getState()) {
  return sectionBranches(pageSections(state) ?? [], activePageFrames(state), state.selectedSectionIds)
}

export function sectionExportFrames() {
  const state = useStore.getState()
  if (!state.selectedSectionId) return null
  if (!state.activePageId || !pageHtmlReady(state, state.activePageId)) return 'loading'
  return selectedBranch(state).frames
}

export function focusSection(pageId: string, sectionId: string) {
  const state = useStore.getState()
  const section = pageSections(state, pageId)?.find((s) => s.id === sectionId)
  if (!section) return
  state.setActivePage(pageId)
  state.selectSection(sectionId)
  useStore.setState({ flyTo: { section, at: Date.now() } })
}

export function nextSectionName(sections: readonly CanvasSection[]) {
  const names = new Set(sections.map((s) => s.name))
  let n = 1
  while (names.has(t('stage.sectionName', { n }))) n++
  return t('stage.sectionName', { n })
}

export function createSection(box: WorldBox, frames?: readonly Frame[]) {
  const state = useStore.getState()
  if (!state.canvas || !state.activePageId || !canEditOpenCanvas(state)) return
  const sections = pageSections(state) ?? []
  if (sections.length >= MAX_SECTIONS) return state.pushNotice(t('stage.sectionLimit', { count: MAX_SECTIONS }))
  const section = { ...box, id: nanoid(10), name: nextSectionName(sections) }
  const changes = insertSection(
    section,
    sections,
    frames && { selected: frames, pageFrames: pageFrames(state.canvas, state.activePageId) },
  )
  if (changes === 'conflict') return state.pushNotice(t('stage.sectionFitConflict'))
  editSections(changes)
  state.selectSection(section.id)
  return section
}

export function wrapInSection(ids: readonly string[]) {
  const { canvas, activePageId } = useStore.getState()
  if (!canvas || !activePageId) return
  const selected = new Set(ids)
  const frames = pageFrames(canvas, activePageId).filter((f) => selected.has(f.id))
  const box = paddedBounds(frames)
  const section = box && createSection(box, frames)
  if (section) useStore.setState({ flyTo: { section, reveal: true, at: Date.now() } })
}

export function changeSection(section: CanvasSection, patch: Partial<CanvasSection> | null) {
  const after = patch && { ...section, ...patch }
  if (!sameSection(section, after)) editSections([{ before: section, after }])
}

export function sectionOpacity(section: CanvasSection) {
  return section.fillOpacity ?? (section.color ? 16 : 5)
}

export function commitSectionMove(move: NonNullable<ReturnType<typeof fitSectionContents>>) {
  if (move === 'conflict') return useStore.getState().pushNotice(t('stage.sectionFitConflict'))
  if (move.changes.some(({ before, after }) => !sameSection(before, after))) editSections(move.changes, move.frames)
}

export function fitSection(section: CanvasSection) {
  const move = fitSectionContents(contentsOf(section))
  if (move) commitSectionMove(move)
}

export function selectableFrameIds({ frames }: { frames: Frame[] }) {
  return frames.filter((f) => !f.hidden && !f.locked).map((f) => f.id)
}
