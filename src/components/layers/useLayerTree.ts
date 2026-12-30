import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ancestorsOf, holdingLayerTrees, layerTreeOf, releaseLayerTrees } from '../../lib/layers'
import { usePageFramesIgnoringBoxes } from '../../lib/pages'
import { pickedSelectors, useStore } from '../../lib/store'
import { isRoot, rowKey, visibleRows, type NodeVisibleRow, type VisibleRow } from './visibleRows'

/** A click adds or removes one row, or extends the selection to it. */
export type PickMode = 'toggle' | 'range'

/** The rows the Layers tab shows, which branches are open, and what a pick selects. The panel
 *  holds it, so open branches and the start of a range outlast a look at another tab. */
export function useLayerTree() {
  /* Ignore frame geometry changes so dragging does not rebuild the tree. */
  const frames = usePageFramesIgnoringBoxes()
  const selectedId = useStore((s) => s.selectedId)
  const selectedIds = useStore((s) => s.selectedIds)
  const selectedElement = useStore((s) => s.selectedElement)
  /* Keep the selection key stable across unrelated store updates. */
  const pickedKeys = useStore((s) =>
    s.selectedElement
      ? pickedSelectors(s)
          .map((selector) => rowKey(s.selectedElement!.frameId, selector))
          .join('\n')
      : '',
  )
  const pickedRows = useMemo(() => new Set(pickedKeys.split('\n')), [pickedKeys])
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  /* Extending a range must leave its anchor in place. */
  const anchorKey = useRef<string | null>(null)

  const [seenFrame, setSeenFrame] = useState(selectedId)
  if (seenFrame !== selectedId) {
    setSeenFrame(selectedId)
    if (selectedId) setExpanded((prev) => new Set(prev).add(selectedId))
  }
  const [seenElement, setSeenElement] = useState(selectedElement)
  if (seenElement !== selectedElement) {
    setSeenElement(selectedElement)
    if (selectedElement) {
      const { frameId, selector } = selectedElement
      const frame = frames.find((f) => f.id === frameId)
      const above = frame ? (ancestorsOf(layerTreeOf(frame), selector) ?? []) : []
      setExpanded((prev) => {
        const next = new Set(prev).add(frameId)
        for (const node of above) next.add(rowKey(frameId, node.selector))
        return next
      })
    }
  }

  const collapseAt = useStore((s) => s.layersCollapseAt)
  const [seenCollapse, setSeenCollapse] = useState(collapseAt)
  if (seenCollapse !== collapseAt) {
    setSeenCollapse(collapseAt)
    setExpanded(new Set())
  }

  function setOpen(key: string, open: boolean) {
    setExpanded((prev) => {
      if (prev.has(key) === open) return prev
      const next = new Set(prev)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  }

  /* Keep the visible trees alive until the panel finishes reading them. */
  const holder = useId()
  const rows = useMemo(() => holdingLayerTrees(holder, () => visibleRows(frames, expanded)), [holder, frames, expanded])
  useEffect(() => () => releaseLayerTrees(holder), [holder])
  /* Selecting the whole shape should highlight its single layer. */
  const currentKey = selectedElement
    ? rowKey(selectedElement.frameId, selectedElement.selector)
    : (rows.find((r) => isRoot(r) && r.frame.id === selectedId)?.key ?? selectedId)

  function pick(row: VisibleRow, toggle = false) {
    const s = useStore.getState()
    if (toggle && isRoot(row)) {
      s.toggleSelect(row.frame.id, { keepInspector: row.kind === 'frame' })
      return
    }
    if (toggle && row.kind === 'node' && s.selectedElement?.frameId === row.frame.id) {
      s.toggleElement({ frameId: row.frame.id, selector: row.node.selector })
      return
    }
    s.select(row.frame.id, { keepInspector: row.kind === 'frame' })
    s.pickElement(row.kind === 'node' ? { frameId: row.frame.id, selector: row.node.selector } : null, true)
  }

  /* Ranges can span top-level rows or layers in one frame. Return false for a mixed range. */
  function range(row: VisibleRow): boolean {
    const s = useStore.getState()
    /* Filtering or collapsing a branch can hide the anchor. */
    const anchor = rows.find((r) => r.key === anchorKey.current) ?? rows.find((r) => r.key === currentKey)
    if (!anchor) return false
    anchorKey.current = anchor.key
    const lo = Math.min(rows.indexOf(anchor), rows.indexOf(row))
    const hi = Math.max(rows.indexOf(anchor), rows.indexOf(row))
    const between = rows.slice(lo, hi + 1)
    if (isRoot(anchor) && isRoot(row)) {
      /* Skip expanded descendants between top-level rows. */
      const ids = between.filter(isRoot).map((r) => r.frame.id)
      s.selectMany([...ids.filter((id) => id !== row.frame.id), row.frame.id], { keepInspector: row.kind === 'frame' })
      s.pickElement(null, true)
      return true
    }
    if (anchor.kind === 'node' && row.kind === 'node' && anchor.frame.id === row.frame.id) {
      const selectors = between
        .filter((r): r is NodeVisibleRow => r.kind === 'node' && r.frame.id === row.frame.id)
        .map((r) => r.node.selector)
      s.select(row.frame.id)
      s.pickElements(row.frame.id, [...selectors.filter((x) => x !== row.node.selector), row.node.selector])
      return true
    }
    return false
  }

  function activate(row: VisibleRow, mode?: PickMode) {
    /* Fall back to toggling when no single range can represent the selection. */
    if (mode === 'range') {
      if (range(row)) return
      pick(row, true)
      return
    }
    anchorKey.current = row.key
    pick(row, mode === 'toggle')
  }

  return {
    frames,
    rows,
    setOpen,
    collapseAll: () => setExpanded(new Set()),
    /** the row the arrow keys start from */
    currentKey,
    isSelected: (row: VisibleRow) =>
      pickedRows.has(row.key) || (isRoot(row) && !selectedElement && selectedIds.includes(row.frame.id)),
    selectedId,
    activate,
  }
}

export type LayerTreeState = ReturnType<typeof useLayerTree>
