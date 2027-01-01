import { nanoid } from 'nanoid'
import { boundsOf, type Box } from '../../shared/bounds'
import { rotatedBounds } from '../../shared/frameRotation'
import { frontOf, sortByStack } from '../../shared/frameStack'
import { copyPageName, pageFrames } from '../../shared/pages'
import { remapFrameTargets } from '../../shared/prototype'
import { DEFAULT_SECTION_PADDING, frameSection, sectionHierarchy, sectionParent } from '../../shared/sectionGeometry'
import { MAX_SECTIONS } from '../../shared/sectionWrites'
import type { CanvasGuide, CanvasSection, Frame } from '../../shared/types'
import { useCamera } from './camera'
import { writeCanvasClipboard } from './canvasClipboard'
import { ELEMENT_CLIP_KEY, FRAME_CLIP_KEY, SECTION_CLIP_KEY } from './clipboardKeys'
import { clientToWorld, type Point } from './commentMove'
import { createFrameCopies, discardCopies } from './copiedFrames'
import { beginMutation } from './editorMutation'
import { isClipFrame, readFrameClip } from './frameClipboard'
import { frameCenterPosition, stageViewportSize } from './framePlacement'
import { putFrameGuides } from './guides'
import { dropEntry, recordCreates, recordSectionCopy } from './history'
import type { Command, Entry } from './history/entries'
import { t } from './i18n'
import { pageHtmlReady } from './pages'
import { reservePlacement } from './saveOrder'
import { isSectionList, saveSections } from './sectionEdits'
import { checkPaste, pasteObstacles } from './sectionPaste'
import { selectedBranch } from './sections'
import { canEditOpenCanvas, useStore } from './store'
import { tellEditFailed } from './tellEditFailed'

type Screen = ReturnType<typeof readFrameClip>[number] & Pick<Frame, 'hidden' | 'locked'> & { guides?: CanvasGuide[] }
type Clip = { pageId?: string; sections: CanvasSection[]; frames: Screen[] }
const GAP = 40
const EPSILON = 1e-6

function snapshot(): Clip | undefined {
  const state = useStore.getState()
  if (!state.activePageId || !state.selectedSectionId) return
  if (!pageHtmlReady(state, state.activePageId)) {
    state.pushNotice(t('stage.pageLoading'))
    return
  }
  const { sections, frames } = selectedBranch()
  if (!sections.length) return
  return {
    pageId: state.activePageId,
    sections,
    frames: sortByStack(frames).map(({ id, name, html, x, y, width, height, rotation, hidden, locked }) => ({
      id,
      name,
      html,
      x,
      y,
      width,
      height,
      rotation,
      hidden,
      locked,
      guides: state.canvas?.guides?.filter((guide) => guide.frameId === id),
    })),
  }
}

export function copySections(data?: DataTransfer) {
  const clip = snapshot()
  return (
    !!clip &&
    writeCanvasClipboard(() => {
      localStorage.setItem(SECTION_CLIP_KEY, JSON.stringify(clip))
      localStorage.removeItem(FRAME_CLIP_KEY)
      localStorage.removeItem(ELEMENT_CLIP_KEY)
    }, data)
  )
}

export function hasSectionClip() {
  return !!localStorage.getItem(SECTION_CLIP_KEY)
}

const frameBox = (f: Screen) => rotatedBounds(f, f.rotation ?? 0)

function freePosition(box: Box, sections: readonly CanvasSection[], frames: readonly Frame[]) {
  let x = box.x
  const candidates = [...sections.filter((s) => !sectionParent(box, [s])), ...frames.map(frameBox)].sort(
    (a, b) => a.x - b.x,
  )
  for (const obstacle of candidates) {
    if (obstacle.x >= x + box.width) break
    if (obstacle.y + obstacle.height <= box.y || obstacle.y >= box.y + box.height) continue
    if (obstacle.x + obstacle.width > x) x = obstacle.x + obstacle.width + GAP
  }
  return { x, y: box.y }
}

function positionInside(parent: CanvasSection, box: Box, occupied: Box[]) {
  const dx = parent.width - box.width
  const dy = parent.height - box.height
  const padding = Math.max(0, Math.min(parent.padding ?? DEFAULT_SECTION_PADDING, dx / 2, dy / 2))
  const bottoms = [...new Set(occupied.map((b) => b.y + b.height))].sort((a, b) => a - b)
  occupied.sort((a, b) => a.x - b.x)
  for (const inset of new Set([padding, 0])) {
    for (const gap of [GAP, 0]) {
      const left = parent.x + inset
      const top = parent.y + inset
      const right = parent.x + dx - inset + EPSILON
      const bottom = parent.y + dy - inset + EPSILON
      for (const y of [top, ...bottoms.map((b) => b + gap)]) {
        if (y < top) continue
        if (y > bottom) break
        let x = left
        for (const b of occupied) {
          if (b.x >= x + box.width + gap || x > right) break
          if (b.y >= y + box.height + gap || b.y + b.height + gap <= y) continue
          x = Math.max(x, b.x + b.width + gap)
        }
        if (x <= right) return { x, y }
      }
    }
  }
}

function createCopy(clip: Clip, at: Point | { inside: string }, explicitDrag = false) {
  const initial = useStore.getState()
  const { canvas, activePageId: pageId } = initial
  if (!canvas || !pageId || !canEditOpenCanvas(initial)) return
  const canvasId = canvas.id
  const mutation = beginMutation(canvasId)
  const slot = reservePlacement(['section-copy:' + canvasId])
  async function save(pageId: string) {
    await slot.ready
    if (!mutation.current()) return
    const state = useStore.getState()
    const page = state.canvas?.pages?.find((p) => p.id === pageId)
    if (!state.canvas || !page || !canEditOpenCanvas(state)) return
    const existing = page.sections ?? []
    if (existing.length + clip.sections.length > MAX_SECTIONS) {
      state.pushNotice(t('stage.sectionLimit', { count: MAX_SECTIONS }))
      return
    }
    const bounds = boundsOf(clip.sections) ?? boundsOf(clip.frames.map(frameBox))!
    const frames = pageFrames(state.canvas, pageId)
    let parent: CanvasSection | undefined
    let dest: Point
    if ('inside' in at) {
      parent = existing.find((s) => s.id === at.inside)
      if (!parent) return state.pushNotice(t('stage.sectionConflict'))
      if (!pageHtmlReady(state, pageId)) return state.pushNotice(t('stage.pageLoading'))
      const position = positionInside(parent, bounds, pasteObstacles(parent, existing, frames))
      const area = parent.width * parent.height
      if (!position || clip.sections.some((s) => s.width * s.height >= area))
        return state.pushNotice(t('stage.sectionPasteNoRoom'))
      dest = position
    } else dest = explicitDrag ? at : freePosition({ ...bounds, ...at }, existing, frames)
    const offset = (box: Box) => ({ x: box.x + (dest.x - bounds.x), y: box.y + (dest.y - bounds.y) })
    const { parentById } = sectionHierarchy(clip.sections)
    const selected: string[] = []
    const names = existing.map((s) => s.name)
    const ids = new Map<string, string>()
    const sections = clip.sections.map((source) => {
      const copy = { ...source, id: nanoid(10), ...offset(source) }
      ids.set(source.id, copy.id)
      if (!parentById.has(source.id)) {
        selected.push(copy.id)
        if (names.includes(copy.name)) copy.name = copyPageName(copy.name, names)
        names.push(copy.name)
      }
      return copy
    })
    const targets = clip.pageId ? { fromPageId: clip.pageId, toPageId: pageId, ids } : undefined
    const z = frontOf(frames) ?? 0
    const { results, linkFailed } = await createFrameCopies(
      clip.frames.map(({ id, guides: _guides, ...frame }, i) => ({
        canvasId,
        sourceId: id,
        frame: {
          ...frame,
          ...offset(frame),
          pageId,
          z: z + i,
          html: targets ? remapFrameTargets(frame.html, new Map(), targets) : frame.html,
        },
      })),
      targets,
    )
    const created = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
    const edit: Command<'sections'> = {
      type: 'sections',
      canvasId,
      pageId,
      frames: [],
      changes: sections.map((after) => ({ before: null, after })),
    }
    let entry: Entry | undefined
    try {
      if (created.length !== clip.frames.length || linkFailed || !mutation.current())
        throw new Error(t('stage.sectionSaveFailed'))
      const paste = parent && { pageId, parent, placement: { ...bounds, ...dest } }
      const checked = checkPaste(edit, paste, created)
      entry = recordSectionCopy(edit, created, paste)
      if (checked) await saveSections(checked)
    } catch (error) {
      if (entry && mutation.current()) dropEntry(entry)
      const leftovers = await discardCopies(created)
      if (mutation.current() && leftovers.length) recordCreates(leftovers)
      throw error
    }
    if (!mutation.current()) return
    const live = useStore.getState()
    const received = new Set(live.canvas?.frames.map((f) => f.id))
    for (const frame of created) if (!received.has(frame.id)) live.upsertFrame(frame)
    /* Every copy succeeded, so `created` lines up with the clipboard's frames. */
    const guidesSaved = Promise.all(
      created.map((frame, i) => putFrameGuides(canvasId, clip.frames[i]?.guides ?? [], frame, frame.id, false)),
    )
    if (
      live.activePageId === pageId &&
      live.selectedSectionIds === initial.selectedSectionIds &&
      live.selectedIds === initial.selectedIds
    ) {
      if (selected.length) live.selectSections(selected)
      else live.selectMany(created.map((f) => f.id))
      if (!explicitDrag)
        useStore.setState({
          flyTo: {
            section: { ...(sections[0] ?? parent!), ...bounds, ...dest },
            reveal(before, after) {
              edit.reveal = { before, after }
            },
            at: Date.now(),
          },
        })
    }
    /* Inside the tracked save, so undo waits before it deletes the frames. */
    await guidesSaved
  }
  mutation.submit(save(pageId).finally(slot.finish), { failure: { what: t('stage.sectionSaveFailed') } })
}

export function duplicateSections(delta?: Point) {
  const clip = snapshot()
  if (!clip) return
  const box = boundsOf(clip.sections)!
  createCopy(clip, { x: box.x + (delta?.x ?? box.width + GAP), y: box.y + (delta?.y ?? 0) }, !!delta)
}

export function pasteSections(at?: Point) {
  const raw = localStorage.getItem(SECTION_CLIP_KEY)
  if (!raw) return
  try {
    const clip: unknown = JSON.parse(raw)
    if (!validLayout(clip, true)) return tellEditFailed(t('stage.sectionSaveFailed'))
    const position = at
      ? clientToWorld(at.x, at.y)
      : frameCenterPosition(useCamera.getState().viewport, stageViewportSize(), boundsOf(clip.sections)!)
    createCopy(clip, position)
  } catch {
    tellEditFailed(t('stage.sectionSaveFailed'))
  }
}

function isClipGuides(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    (value as Partial<CanvasGuide>[]).every((g) => (g?.axis === 'v' || g?.axis === 'h') && Number.isFinite(g.at))
  )
}

function validLayout(value: unknown, branch: boolean): value is Clip {
  if (!value || typeof value !== 'object' || !('sections' in value) || !('frames' in value)) return false
  const { sections, frames } = value
  if (!isSectionList(sections) || !Array.isArray(frames) || (branch ? !sections.length : !frames.length)) return false
  if ('pageId' in value && typeof value.pageId !== 'string') return false
  const ids = new Set<string>()
  for (const f of frames as unknown[]) {
    if (!isClipFrame(f) || f.width <= 0 || f.height <= 0) return false
    if ('hidden' in f && typeof f.hidden !== 'boolean') return false
    if ('locked' in f && typeof f.locked !== 'boolean') return false
    if ('guides' in f && !isClipGuides(f.guides)) return false
    if (f.id !== undefined) {
      if (!f.id || ids.has(f.id)) return false
      ids.add(f.id)
    }
    if (branch && !frameSection(f, sections)) return false
  }
  return true
}

export function pasteIntoSection(section: CanvasSection) {
  const state = useStore.getState()
  if (state.selectedSectionIds.length !== 1 || state.selectedSectionId !== section.id || !canEditOpenCanvas(state))
    return
  try {
    const raw = localStorage.getItem(SECTION_CLIP_KEY)
    const clip: unknown = raw ? JSON.parse(raw) : { sections: [], frames: readFrameClip() }
    if (!validLayout(clip, !!raw)) return tellEditFailed(t('stage.sectionSaveFailed'))
    createCopy(clip, { inside: section.id })
  } catch {
    tellEditFailed(t('stage.sectionSaveFailed'))
  }
}
