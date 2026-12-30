import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import type { Frame } from '../../../shared/types'
import { layerPlacement } from '../../lib/frameBridge'
import {
  detachLayer,
  dropLayer,
  dropLayers,
  isLayerLocked,
  isStackLocked,
  restackFrame,
  restackFrames,
  stackRoom,
  standaloneSelector,
  transferLayer,
  transferLayers,
} from '../../lib/layerEdits'
import { outermostSelectors } from '../../lib/layers'
import { currentPageCanvas } from '../../lib/pages'
import { canEditOpenCanvas, pickedSelectors, useStore } from '../../lib/store'
import { dropAt, groupSlot, stackSlot, targetOf, type DragGroup, type Drop } from './layerDrop'
import { isRoot, rowKey, type NodeVisibleRow, type VisibleRow } from './visibleRows'

const DRAG_THRESHOLD = 4

/** What moves with the pressed row: the other selected rows of its kind, or null when it moves alone. */
function dragGroup(rows: VisibleRow[], row: VisibleRow): DragGroup | null {
  const s = useStore.getState()
  if (isRoot(row) && s.selectedIds.includes(row.frame.id)) {
    const members = rows.filter((r) => isRoot(r) && s.selectedIds.includes(r.frame.id))
    if (members.length > 1)
      return {
        kind: 'roots',
        ids: members.map((r) => r.frame.id),
        keys: new Set(members.map((r) => r.key)),
        standalone: members.every((r) => standaloneSelector(r.frame) !== null),
      }
  } else if (row.kind === 'node' && s.selectedElement?.frameId === row.frame.id) {
    const picked = pickedSelectors(s)
    if (picked.length > 1 && picked.includes(row.node.selector) && !picked.some((sel) => isLayerLocked(row.frame, sel)))
      return {
        kind: 'nodes',
        selectors: picked,
        doc: outermostSelectors(row.frame.html, picked) ?? picked,
        keys: new Set(picked.map((sel) => rowKey(row.frame.id, sel))),
        nodes: rows
          .filter(
            (r): r is NodeVisibleRow =>
              r.kind === 'node' && r.frame.id === row.frame.id && picked.includes(r.node.selector),
          )
          .map((r) => r.node),
      }
  }
  return null
}

/** Makes the edit a drop stands for. */
function land(rows: VisibleRow[], row: VisibleRow, group: DragGroup | null, target: Drop) {
  const over = rows.find((r) => r.key === target.key)
  if (group?.kind === 'roots') {
    if (target.place === 'root') {
      const stacked = currentPageCanvas()?.frames ?? []
      const ids = new Set(group.ids)
      const others = stacked.filter((f) => !ids.has(f.id))
      restackFrames(stacked, group.ids, groupSlot(rows, target, others))
    } else if (group.standalone && over) {
      /* Insert the frontmost shape last so it stays on top. */
      const stacked = currentPageCanvas()?.frames ?? []
      const sources = [...group.ids]
        .reverse()
        .map((id) => stacked.find((f) => f.id === id))
        .filter((f): f is Frame => !!f && !isStackLocked(f))
        .flatMap((f) => {
          const shape = standaloneSelector(f)
          return shape ? [{ pressed: f, selectors: [shape] }] : []
        })
      if (sources.length) transferLayers(sources, over.frame, targetOf(over, target.place))
    }
    return
  }
  if (group?.kind === 'nodes') {
    if (target.place !== 'root' && over) {
      if (over.frame.id === row.frame.id) {
        const to = targetOf(over, target.place)
        void Promise.all(group.selectors.map((sel) => layerPlacement(row.frame.id, sel, to))).then((flows) =>
          dropLayers(row.frame, group.selectors, to, new Map(group.selectors.map((sel, i) => [sel, flows[i]]))),
        )
      } else {
        transferLayers([{ pressed: row.frame, selectors: group.doc }], over.frame, targetOf(over, target.place))
      }
    }
    return
  }
  if (target.place === 'root') {
    const stacked = currentPageCanvas()?.frames ?? []
    if (isRoot(row)) {
      const others = stacked.filter((f) => f.id !== row.frame.id)
      restackFrame(stacked, row.frame.id, stackSlot(rows, target, others))
    } else if (row.kind === 'node') {
      const slot = stackSlot(rows, target, stacked)
      void stackRoom(stacked, slot).then((room) => {
        if (room) return detachLayer(row.frame, row.node.selector, room)
      })
    }
    return
  }
  if (!over || row.kind !== 'node') return
  if (over.frame.id === row.frame.id) {
    const to = targetOf(over, target.place)
    void layerPlacement(row.frame.id, row.node.selector, to).then((flow) =>
      dropLayer(row.frame, row.node.selector, to, flow),
    )
  } else transferLayer(row.frame, row.node.selector, over.frame, targetOf(over, target.place))
}

/** Dragging rows of the layer tree to restack, nest or move them between frames. */
export function useLayerDrag(rows: VisibleRow[]) {
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  /** the rows on the move, null when nothing is dragged */
  const [dragKeys, setDragKeys] = useState<ReadonlySet<string> | null>(null)
  const [drop, setDrop] = useState<Drop | null>(null)
  /* the window's listeners outlive the render they were added in */
  const rowsRef = useRef<VisibleRow[]>([])
  useEffect(() => {
    rowsRef.current = rows
  }, [rows])
  const didDrag = useRef(false)
  /* Find and the other tabs take the list's place: a drag has nowhere to land then */
  const stopRef = useRef<(() => void) | null>(null)
  useEffect(() => () => stopRef.current?.(), [])

  function onRowPointerDown(e: ReactPointerEvent<HTMLDivElement>, row: VisibleRow) {
    if (e.button !== 0 || readOnly) return
    if (isRoot(row) && isStackLocked(row.frame)) return
    const group = dragGroup(rows, row)
    const start = { x: e.clientX, y: e.clientY }
    const body = e.currentTarget.closest<HTMLElement>('[data-slot="panel-body"]')
    let active = false
    const finish = () => {
      stopRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setDragKeys(null)
      setDrop(null)
    }
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD) return
        active = true
        didDrag.current = true
        setDragKeys(group?.keys ?? new Set([row.key]))
      }
      if (body) {
        const rect = body.getBoundingClientRect()
        if (ev.clientY < rect.top + 24) body.scrollBy(0, -8)
        else if (ev.clientY > rect.bottom - 24) body.scrollBy(0, 8)
      }
      setDrop(dropAt(rowsRef.current, row, group, ev.clientX, ev.clientY))
    }
    const onUp = (ev: PointerEvent) => {
      const wasActive = active
      finish()
      if (!wasActive) return
      const target = dropAt(rowsRef.current, row, group, ev.clientX, ev.clientY)
      if (target) land(rowsRef.current, row, group, target)
    }
    const onCancel = () => finish()
    stopRef.current = finish
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  /* the click that ends a drag picks nothing */
  function onClickCapture(e: ReactMouseEvent) {
    if (!didDrag.current) return
    didDrag.current = false
    e.stopPropagation()
  }

  return { dragKeys, drop, onRowPointerDown, onClickCapture }
}
