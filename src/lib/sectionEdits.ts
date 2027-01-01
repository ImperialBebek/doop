import { create } from 'zustand'
import { isTokenName } from '../../shared/designTokens'
import { isRecord } from '../../shared/isRecord'
import { canvasPages, framePageId } from '../../shared/pages'
import { MAX_SECTIONS, applySectionChanges, type SectionChange } from '../../shared/sectionWrites'
import type { SectionFrameMove } from '../../shared/sectionMoves'
import type { CanvasPageInfo, CanvasSection, Frame, WireCanvas } from '../../shared/types'
import { api, ApiError } from './api'
import { beginMutation } from './editorMutation'
import { editorSession } from './editorSession'
import type { Command } from './history/entries'
import { push } from './history/push'
import { t } from './i18n'
import { reservePlacement } from './saveOrder'
import type { SnapGuide } from './snap'
import { tellEditFailed } from './tellEditFailed'
import { canEditOpenCanvas, useStore, type State } from './store'

export function pageSections(s: State, pageId = s.activePageId) {
  return s.canvas?.pages?.find((p) => p.id === pageId)?.sections
}

export function selectedSection(s: State) {
  return s.selectedSectionId ? pageSections(s)?.find((section) => section.id === s.selectedSectionId) : undefined
}

type Edit = Command<'sections'>

function inverse(edit: Edit): Edit {
  return {
    ...edit,
    changes: edit.changes.map((change) => ({ ...change, before: change.after, after: change.before })),
    frames: edit.frames.map(({ id, before, after }) => ({ id, before: after, after: before })),
  }
}

function positionFrames(
  moves: SectionFrameMove[],
  pageId: string,
  { reverse, guides }: { reverse?: boolean; guides?: SnapGuide[] } = {},
) {
  const s = useStore.getState()
  if (!moves.length) {
    if (guides) s.setSnapGuides(guides)
    return true
  }
  const canvas = s.canvas
  if (!canvas) return false
  const byId = new Map(canvas.frames.map((f) => [f.id, f]))
  const patches: Record<string, { x: number; y: number }> = {}
  let complete = true
  for (const move of moves) {
    const frame = byId.get(move.id)
    const from = reverse ? move.after : move.before
    if (
      !frame ||
      (!reverse && frame.locked) ||
      framePageId(canvas, frame) !== pageId ||
      frame.x !== from.x ||
      frame.y !== from.y
    ) {
      complete = false
      continue
    }
    patches[move.id] = reverse ? move.before : move.after
  }
  if (complete || reverse) s.patchFramesLocal(patches, guides)
  return complete
}

function applyLocal({ canvasId, pageId, changes, frames }: Edit) {
  const state = useStore.getState()
  if (state.canvas?.id !== canvasId || !canEditOpenCanvas(state)) return false
  const page = canvasPages(state.canvas).find((p) => p.id === pageId)
  const sections = page && applySectionChanges(page.sections ?? [], changes)
  if (!sections || !positionFrames(frames, pageId)) return false
  state.setSectionsLocal(pageId, sections)
  return true
}

type FrameDrag = { frames: readonly Frame[]; copy: boolean }
export const useFrameSectionDrag = create<FrameDrag | null>(() => null)

export function beginFrameSectionDrag(frames: readonly Frame[]) {
  if (!pageSections(useStore.getState())?.length) return
  const modes = { move: { frames, copy: false }, copy: { frames, copy: true }, embed: null }
  return {
    update(mode: keyof typeof modes) {
      useFrameSectionDrag.setState(modes[mode], true)
    },
    clear() {
      if (useFrameSectionDrag.getState()?.frames === frames) useFrameSectionDrag.setState(null, true)
    },
  }
}

type PreviewStep = {
  frames: SectionFrameMove[]
  changes: { after: CanvasSection }[]
  guides?: SnapGuide[]
}

export type SectionDraft = {
  original: State['canvas']
  sections: ReadonlyMap<string, CanvasSection>
  frames: readonly SectionFrameMove[]
}
export const useSectionDraft = create<SectionDraft | null>(() => null)

export function beginSectionPreview(pageId: string, cancel: () => void) {
  const session = editorSession()
  session.sectionPreview?.cancel()
  const original = useStore.getState().canvas
  const draft = { pageId, frames: [] as SectionFrameMove[], cancel }
  session.sectionPreview = draft
  function reset() {
    if (session.sectionPreview !== draft) return
    const frames = draft.frames
    draft.frames = []
    useSectionDraft.setState(null, true)
    if (useStore.getState().canvas?.id === original?.id) positionFrames(frames, pageId, { reverse: true })
  }
  return {
    reset,
    move({ frames, changes, guides }: PreviewStep) {
      if (session.sectionPreview !== draft) return false
      const step = frames.map((move, i) => ({ ...move, before: draft.frames[i]?.after ?? move.before }))
      if (!positionFrames(step, pageId, { guides })) return false
      draft.frames = frames
      useSectionDraft.setState(
        { original, frames, sections: new Map(changes.map(({ after }) => [after.id, after])) },
        true,
      )
      return true
    },
    clear() {
      if (session.sectionPreview !== draft) return
      reset()
      session.sectionPreview = undefined
    },
  }
}

export function withPendingSections(pages: CanvasPageInfo[]) {
  const { sectionEdits } = editorSession()
  if (!sectionEdits.size) return pages
  return pages.map((page) => {
    let sections = page.sections
    for (const edit of sectionEdits) {
      if (page.id !== edit.pageId) continue
      sections = applySectionChanges(sections ?? [], edit.changes) ?? sections
    }
    return sections === page.sections ? page : { ...page, sections }
  })
}

export function installSavedPages(canvasId: string, saved: CanvasPageInfo[], refreshFrom?: CanvasPageInfo[]) {
  const state = useStore.getState()
  if (state.canvas?.id !== canvasId) return
  const live = canvasPages(state.canvas)
  const pages = saved.map((page) => {
    const current = live.find((p) => p.id === page.id)
    if (!current) return page
    const previous = refreshFrom?.find((p) => p.id === page.id)
    if (
      previous &&
      current.sections === previous.sections &&
      current.sectionHandoffs === previous.sectionHandoffs &&
      current.sectionHandoffRevisions === previous.sectionHandoffRevisions
    )
      return page
    const { sections: _sections, sectionHandoffs: _handoffs, sectionHandoffRevisions: _revisions, ...rest } = page
    return {
      ...rest,
      ...(current.sections && { sections: current.sections }),
      ...(current.sectionHandoffs && { sectionHandoffs: current.sectionHandoffs }),
      ...(current.sectionHandoffRevisions && { sectionHandoffRevisions: current.sectionHandoffRevisions }),
    }
  })
  state.setPages(refreshFrom ? withPendingSections(pages) : pages, canvasId)
}

export function rejoinWithSections(canvas: WireCanvas): WireCanvas {
  const { sectionPreview, sectionEdits } = editorSession()
  sectionPreview?.cancel()
  if (!sectionEdits.size) return canvas
  return { ...canvas, pages: withPendingSections(canvasPages(canvas)) }
}

export function isSectionList(value: unknown): value is CanvasSection[] {
  if (!Array.isArray(value) || value.length > MAX_SECTIONS) return false
  const ids = new Set<string>()
  for (const section of value as unknown[]) {
    if (!isRecord(section)) return false
    const { id, name, x, y, width, height, color, stroke, fillOpacity, strokeWidth, borderRadius, padding } = section
    if (typeof id !== 'string' || !id || ids.has(id) || typeof name !== 'string') return false
    if (![x, y, width, height].every(Number.isFinite) || Number(width) <= 0 || Number(height) <= 0) return false
    if (![color, stroke].every((paint) => paint === undefined || typeof paint === 'string')) return false
    if (![section.colorToken, section.strokeToken].every((name) => name === undefined || isTokenName(name)))
      return false
    if (
      ![section.colorTokenOpacity, fillOpacity, strokeWidth, borderRadius, padding].every(
        (n) => n === undefined || Number.isFinite(n),
      )
    )
      return false
    ids.add(id)
  }
  return true
}

function refreshConflict(edit: Edit, error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 409 || !isSectionList(error.body.sections)) return
  const s = useStore.getState()
  const current = pageSections(s, edit.pageId) ?? []
  const saved = error.body.sections
  const changes = edit.changes
    .map(({ before, after }) => {
      const id = (before ?? after)!.id
      const index = saved.findIndex((section) => section.id === id)
      return { before, after: saved[index] ?? null, index }
    })
    .filter(({ before, after }) => before || after)
  const restored = applySectionChanges(current, changes)
  if (restored) s.setSectionsLocal(edit.pageId, restored)
  if (!Array.isArray(error.body.positions)) return
  const frames = new Map(s.canvas?.frames.map((frame) => [frame.id, frame]))
  const moves = new Map(edit.frames.map((move) => [move.id, move.before]))
  for (const position of error.body.positions as unknown[]) {
    if (!isRecord(position)) continue
    const { id, x, y, locked, pageId, updatedAt } = position
    if (typeof id !== 'string' || typeof x !== 'number' || typeof y !== 'number' || typeof updatedAt !== 'number')
      continue
    if (locked !== undefined && typeof locked !== 'boolean') continue
    if (pageId !== undefined && typeof pageId !== 'string') continue
    const frame = frames.get(id)
    const before = moves.get(id)
    if (frame && before && frame.updatedAt <= updatedAt && frame.x === before.x && frame.y === before.y)
      s.patchFrameLocal(id, { x, y, locked, pageId })
  }
}

function rollback(edit: Edit, error: unknown) {
  const { sectionEdits, sectionPreview } = editorSession()
  if (sectionPreview?.pageId === edit.pageId) sectionPreview.cancel()
  const queued = [...sectionEdits].filter((e) => e.pageId === edit.pageId)
  for (const item of [...queued].reverse()) {
    const s = useStore.getState()
    const restored = applySectionChanges(pageSections(s, item.pageId) ?? [], inverse(item).changes)
    if (restored) s.setSectionsLocal(item.pageId, restored)
    positionFrames(item.frames, item.pageId, { reverse: true })
  }
  refreshConflict(edit, error)
  for (const item of queued) {
    if (item !== edit && !applyLocal(item)) sectionEdits.delete(item)
  }
}

export function handoffRefused(error: unknown) {
  return error instanceof ApiError && error.body.code === 'section_handoff'
}

export function removesHandoff(edit: Edit | Command<'pages'>, undo = false) {
  const pages = useStore.getState().canvas?.pages
  if (edit.type === 'pages') {
    const from = undo ? edit.after : edit.before
    const to = undo ? edit.before : edit.after
    return pages?.some(
      (page) => page.sectionHandoffs?.length && from.some((p) => p.id === page.id) && !to.some((p) => p.id === page.id),
    )
  }
  const page = pages?.find((p) => p.id === edit.pageId)
  return page?.sectionHandoffs?.some((record) =>
    edit.changes.some(({ before, after }) =>
      undo ? !before && after?.id === record.sectionId : !after && before?.id === record.sectionId,
    ),
  )
}

export function saveSections(entry: Edit, undo = false) {
  const edit = undo ? inverse(entry) : entry
  if (!applyLocal(edit)) return Promise.reject(new ApiError(409, t('stage.sectionConflict')))
  const { canvasId, pageId, changes, frames } = edit
  const { current, track } = beginMutation(canvasId)
  const { sectionEditClientId, sectionEdits } = editorSession()
  sectionEdits.add(edit)
  const placement = reservePlacement(['sections:' + canvasId, ...frames.map((f) => f.id)])
  const task = (async () => {
    try {
      await placement.ready
      if (!sectionEdits.has(edit)) throw new ApiError(409, t('stage.sectionConflict'))
      await api.setSections(canvasId, pageId, changes, frames, sectionEditClientId)
    } catch (error) {
      if (current() && sectionEdits.has(edit)) rollback(edit, error)
      throw error
    } finally {
      sectionEdits.delete(edit)
      placement.finish()
    }
  })()
  return track(task)
}

export function editSections(changes: SectionChange[], frames: SectionFrameMove[] = []) {
  const { canvas, activePageId: pageId } = useStore.getState()
  if (!canvas || !pageId || !changes.length) return
  const entry: Edit = {
    type: 'sections',
    canvasId: canvas.id,
    pageId,
    frames,
    changes: changes.map((change) => {
      if (change.after) return change
      const index = pageSections(useStore.getState())?.findIndex((s) => s.id === change.before?.id)
      return { ...change, index }
    }),
  }
  if (removesHandoff(entry)) {
    useStore.getState().pushNotice(t('stage.sectionClearHandoff'))
    return
  }
  const session = editorSession()
  push(entry)
  void saveSections(entry).catch((error: unknown) => {
    if (!session.disposed) session.history.undo = session.history.undo.filter((item) => item !== entry)
    const says = handoffRefused(error)
      ? t('stage.sectionClearHandoff')
      : error instanceof ApiError && error.status === 409
        ? t('stage.sectionConflict')
        : t('stage.sectionSaveFailed')
    tellEditFailed(t('stage.sectionSaveFailed'), { error, canvasId: canvas.id, says, shown: !session.disposed })
  })
}
