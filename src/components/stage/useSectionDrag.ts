import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import type { CanvasSection } from '../../../shared/types'
import { boundsOf } from '../../../shared/bounds'
import { translateSection } from '../../../shared/sectionGeometry'
import { sameSection } from '../../../shared/sectionWrites'
import { useCamera } from '../../lib/camera'
import type { ResizeHandle } from '../../lib/elementResize'
import { canvasSnapTargets, spacingPeers } from '../../lib/canvasSnap'
import { keepRatioAfterSnap, resizeFrameRect } from '../../lib/frameResize'
import { snapGuidesFor } from '../../lib/guides'
import { ARROW_NUDGE, replayWithKeys, snapBypassHeld } from '../../lib/keys'
import { snapDrawing, snapFrame, type SnapGuide } from '../../lib/snap'
import { gesture } from '../../lib/gesture'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { createSection, selectedBranch, selectedSections } from '../../lib/sections'
import { duplicateSections } from '../../lib/sectionClipboard'
import { beginSectionPreview, editSections } from '../../lib/sectionEdits'
import type { WorldBox } from '../../lib/viewFit'
import { usePointerGesture } from './usePointerGesture'

type Draft = { guides: SnapGuide[] } & (
  | { drawing: WorldBox }
  | { copy: { x: number; y: number } }
  | ReturnType<typeof translateSection>
)

function point(stage: HTMLElement, e: Pick<PointerEvent, 'clientX' | 'clientY'>) {
  const rect = stage.getBoundingClientRect()
  const { x, y, zoom } = useCamera.getState().viewport
  return { x: Math.round((e.clientX - rect.left - x) / zoom), y: Math.round((e.clientY - rect.top - y) / zoom) }
}

export function useSectionDrag(stage: RefObject<HTMLDivElement | null>) {
  const [drawing, setDrawing] = useState<WorldBox | null>(null)
  const [copy, setCopy] = useState<(ReturnType<typeof selectedBranch> & { x: number; y: number }) | null>(null)
  const watch = usePointerGesture()

  const start = useCallback(
    function start(e: ReactPointerEvent<HTMLElement | SVGElement>, section?: CanvasSection, handle?: ResizeHandle) {
      const state = useStore.getState()
      const { canvas, activePageId: pageId } = state
      const el = stage.current
      if (!canvas || !pageId || !el || !e.isPrimary || e.button !== 0 || state.panMode) return
      e.preventDefault()
      e.stopPropagation()
      const selected = section && state.selectedSectionIds.includes(section.id)
      const toggle = section && e.shiftKey && !handle
      if (section && !selected) {
        if (toggle) state.toggleSection(section.id)
        else state.selectSection(section.id)
      }
      if (!canEditOpenCanvas(state)) {
        if (toggle && selected) state.toggleSection(section.id)
        return
      }
      const grip = e.currentTarget
      grip.setPointerCapture(e.pointerId)
      const origin = point(el, e)
      const selection = useStore.getState().selectedSectionIds
      const contents = section && !handle ? selectedBranch() : null
      const bounds = contents && boundsOf(selectedSections())
      let copying = false
      const moving = {
        sections: new Set(contents?.sections.map((s) => s.id) ?? (section ? [section.id] : [])),
        frames: new Set(contents?.frames.filter((f) => !f.locked).map((f) => f.id)),
      }
      let last: PointerEvent | undefined
      const session = beginSectionPreview(pageId, () => cancel())

      function valid() {
        const s = useStore.getState()
        return (
          !gesture.pinching &&
          s.canvas?.id === canvas?.id &&
          s.activePageId === pageId &&
          s.selectedSectionIds === selection &&
          s.tool === (section ? 'select' : 'section') &&
          canEditOpenCanvas(s)
        )
      }

      function geometry(ev: PointerEvent): Draft {
        const p = point(el!, ev)
        const zoom = useCamera.getState().viewport.zoom
        const free =
          !useStore.getState().viewOptions.canvasSnapping || snapBypassHeld(ev) || (ev.altKey && (!section || !!handle))
        const targets = free ? null : canvasSnapTargets(moving, ev.altKey ? contents?.sections : undefined)
        const rulers = free ? [] : snapGuidesFor(null)
        if (!section) return snapDrawing(origin, p, targets?.all ?? [], zoom, rulers)

        const dx = p.x - origin.x
        const dy = p.y - origin.y
        if (handle) {
          const raw = resizeFrameRect(handle, section, { dx, dy }, { keepRatio: ev.shiftKey, fromCenter: ev.altKey })
          const snapped = snapFrame('resize', raw, targets?.all ?? [], zoom, rulers, handle)
          const { guides, ...rect } = ev.shiftKey ? keepRatioAfterSnap(handle, section, raw, snapped) : snapped
          return { changes: [{ before: section, after: { ...section, ...rect } }], frames: [], guides }
        }

        const axis = ev.shiftKey ? (Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y') : undefined
        const box = bounds ?? section
        const raw = { ...box, x: box.x + (axis === 'y' ? 0 : dx), y: box.y + (axis === 'x' ? 0 : dy) }
        const { x, y, guides } = snapFrame('move', raw, targets?.all ?? [], zoom, rulers, undefined, {
          moveAxis: axis,
          peers: targets ? spacingPeers(raw, targets, 'section') : undefined,
        })
        const delta = { x: x - box.x, y: y - box.y }
        if (ev.altKey) return { copy: delta, guides }
        return { ...translateSection(contents!, delta.x, delta.y), guides }
      }

      const isClick = (ev: PointerEvent) => !last && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3

      function move(ev: PointerEvent) {
        if (!valid()) return cancel()
        if (isClick(ev)) return
        last = ev
        const draft = geometry(ev)
        if (copying && !('copy' in draft)) {
          copying = false
          grip.style.cursor = ''
          setCopy(null)
        }
        if ('copy' in draft) {
          if (!copying) {
            session.reset()
            copying = true
            grip.style.cursor = 'copy'
          }
          useStore.getState().setSnapGuides(draft.guides)
          setCopy({ ...contents!, ...draft.copy })
        } else if ('drawing' in draft) {
          useStore.getState().setSnapGuides(draft.guides)
          setDrawing(draft.drawing)
        } else if (!session.move(draft)) cancel()
      }

      function onKey(ev: KeyboardEvent) {
        if (!last || ev.repeat || !['Control', 'Shift', 'Alt'].includes(ev.key)) return
        if (ev.key === 'Alt') ev.preventDefault()
        move(replayWithKeys(last, ev))
      }

      const cancel = watch(e.pointerId, {
        escape: true,
        move,
        cleanup() {
          unsubscribe()
          window.removeEventListener('keydown', onKey, true)
          window.removeEventListener('keyup', onKey, true)
          session.clear()
          if (copying) {
            grip.style.cursor = ''
            setCopy(null)
          }
          useStore.getState().setSnapGuides([])
          setDrawing(null)
        },
        release(ev) {
          if (!valid()) return
          if (isClick(ev)) {
            if (!section) createSection({ ...origin, width: 800, height: 600 })
            else if (toggle && selected) state.toggleSection(section.id)
            else if (!toggle && selection.length > 1) state.selectSection(section.id)
            return
          }
          const draft = geometry(ev)
          if ('drawing' in draft) return createSection(draft.drawing)
          if ('copy' in draft) {
            if (draft.copy.x || draft.copy.y) void duplicateSections(draft.copy)
            return
          }
          if (draft.changes.some(({ before, after }) => !sameSection(before, after)))
            editSections(draft.changes, draft.frames)
        },
      })
      const unsubscribe = useStore.subscribe(() => {
        if (!valid()) cancel()
      })
      window.addEventListener('keydown', onKey, true)
      window.addEventListener('keyup', onKey, true)
    },
    [stage, watch],
  )
  const stopNudge = useRef<(() => void) | null>(null)
  useEffect(() => () => stopNudge.current?.(), [])

  const nudge = useCallback(function nudge(event: KeyboardEvent, section: CanvasSection) {
    const pageId = useStore.getState().activePageId
    if (!ARROW_NUDGE[event.key] || !pageId || event.repeat) return false
    const contents = selectedBranch()
    const controller = new AbortController()
    const session = beginSectionPreview(pageId, () => finish(false))
    const options = { signal: controller.signal, capture: true }
    const held = new Set<string>()
    let dx = 0
    let dy = 0
    function finish(commit: boolean) {
      if (controller.signal.aborted) return
      controller.abort()
      stopNudge.current = null
      session.clear()
      const s = useStore.getState()
      if (
        !commit ||
        (!dx && !dy) ||
        s.activePageId !== pageId ||
        s.selectedSectionId !== section.id ||
        !canEditOpenCanvas(s)
      )
        return
      const move = translateSection(contents, dx, dy)
      editSections(move.changes, move.frames)
    }
    function step(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        return finish(false)
      }
      if (e.key === 'Shift') return
      const arrow = ARROW_NUDGE[e.key]
      if (!arrow || e.ctrlKey || e.altKey || e.metaKey) return finish(true)
      e.preventDefault()
      e.stopImmediatePropagation()
      held.add(e.key)
      const distance = e.shiftKey ? 10 : 1
      dx += arrow[0] * distance
      dy += arrow[1] * distance
      const move = translateSection(contents, dx, dy)
      if (!session.move(move)) return finish(false)
    }
    stopNudge.current = () => finish(false)
    window.addEventListener('keydown', step, options)
    window.addEventListener(
      'keyup',
      (e) => {
        if (held.delete(e.key) && !held.size) finish(true)
      },
      options,
    )
    window.addEventListener('pointerdown', () => finish(true), options)
    window.addEventListener('blur', () => finish(true), { signal: controller.signal })
    step(event)
    return true
  }, [])
  return { drawing, copy, start, nudge }
}
