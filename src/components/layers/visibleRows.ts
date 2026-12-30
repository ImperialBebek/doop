import type { Frame } from '../../../shared/types'
import { standaloneSelector } from '../../lib/layerEdits'
import { layerTreeOf, type LayerNode } from '../../lib/layers'

export function rowKey(frameId: string, selector: string) {
  return `${frameId}|${selector}`
}

/** Keep the visible tree flat so keyboard navigation and range selection follow the same order. */
export type VisibleRow =
  | { kind: 'frame'; key: string; frame: Frame; open: boolean; empty: boolean }
  | {
      kind: 'node'
      key: string
      frame: Frame
      node: LayerNode
      depth: number
      open: boolean
      parentKey: string
      /** the frame or an ancestor element is hidden */
      dim: boolean
      /** A standalone shape appears as one top-level layer without a separate frame row. */
      standalone?: boolean
    }
export type FrameVisibleRow = Extract<VisibleRow, { kind: 'frame' }>
export type NodeVisibleRow = Extract<VisibleRow, { kind: 'node' }>

export function isRoot(row: VisibleRow): boolean {
  return row.kind === 'frame' || !!row.standalone
}

/** Show the frontmost frame first, reversing page paint order. */
export function visibleRows(frames: Frame[], expanded: Set<string>): VisibleRow[] {
  const rows: VisibleRow[] = []
  for (const frame of [...frames].reverse()) {
    const walk = (list: LayerNode[], depth: number, parentKey: string, dim: boolean) => {
      for (const node of list) {
        const key = rowKey(frame.id, node.selector)
        const nodeOpen = node.children.length > 0 && expanded.has(key)
        rows.push({ kind: 'node', key, frame, node, depth, open: nodeOpen, parentKey, dim })
        if (nodeOpen) walk(node.children, depth + 1, key, dim || node.hidden)
      }
    }
    const standalone = standaloneSelector(frame)
    const shape = standalone ? layerTreeOf(frame).find((n) => n.selector === standalone) : undefined
    if (standalone && shape) {
      const key = rowKey(frame.id, shape.selector)
      const open = shape.children.length > 0 && expanded.has(key)
      rows.push({
        kind: 'node',
        key,
        frame,
        node: shape,
        depth: 0,
        open,
        parentKey: '',
        dim: !!frame.hidden,
        standalone: true,
      })
      if (open) walk(shape.children, 1, key, !!frame.hidden || shape.hidden)
      continue
    }
    const open = expanded.has(frame.id)
    const nodes = open ? layerTreeOf(frame) : []
    rows.push({ kind: 'frame', key: frame.id, frame, open, empty: open && nodes.length === 0 })
    walk(nodes, 1, frame.id, !!frame.hidden)
  }
  return rows
}
