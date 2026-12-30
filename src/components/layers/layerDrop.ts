import type { Frame } from '../../../shared/types'
import { takesLayers } from '../../lib/layerEdits'
import { holdsChildren, layerTreeOf, type DropPlace, type DropTarget, type LayerNode } from '../../lib/layers'
import { isRoot, type VisibleRow } from './visibleRows'

/** Where a drag would land: the row the line is drawn at, and which side of it. `root` is between top-level rows. */
export type Drop = { key: string; place: DropPlace | 'root' }
/** The line below the last row. */
export const ROOT_KEY = ''

/** The rows that move together when the pressed row is one of several selected. */
export type DragGroup =
  | { kind: 'roots'; ids: string[]; keys: Set<string>; standalone: boolean }
  | { kind: 'nodes'; selectors: string[]; doc: string[]; keys: Set<string>; nodes: LayerNode[] }

const EDGE_BAND = 0.3

function holds(node: LayerNode, selector: string): boolean {
  return node.children.some((c) => c.selector === selector || holds(c, selector))
}

/** The line below an expanded container means its first child. A sibling would go after the subtree. */
function dropOver(row: VisibleRow, fraction: number): DropPlace {
  if (row.kind === 'frame') return 'inside'
  if (row.node.kind !== 'box' || !holdsChildren(row.node.tag)) return fraction < 0.5 ? 'before' : 'after'
  if (fraction < EDGE_BAND) return 'before'
  if (!row.open && fraction > 1 - EDGE_BAND) return 'after'
  return 'inside'
}

export function targetOf(row: VisibleRow, place: DropPlace): DropTarget {
  return { selector: row.kind === 'frame' ? 'body' : row.node.selector, place }
}

function rootDropAfter(roots: VisibleRow[], root: VisibleRow): Drop {
  const next = roots[roots.indexOf(root) + 1]
  return { key: next?.key ?? ROOT_KEY, place: 'root' }
}

function restackAt(
  rows: VisibleRow[],
  dragged: VisibleRow,
  group: DragGroup | null,
  row: VisibleRow | undefined,
  fraction: number,
): Drop | null {
  const roots = rows.filter(isRoot)
  const keys = group?.keys ?? new Set([dragged.key])
  const root = row && roots.find((r) => r.frame.id === row.frame.id)
  const drop: Drop = !root
    ? { key: ROOT_KEY, place: 'root' }
    : row === root && fraction < 0.5
      ? { key: root.key, place: 'root' }
      : rootDropAfter(roots, root)
  /* Dropping immediately before or after the moving group leaves the order unchanged. */
  const rest = roots.filter((r) => !keys.has(r.key))
  const members = roots.filter((r) => keys.has(r.key))
  const at = roots.findIndex((r) => r.key === drop.key)
  const pos = at === -1 ? rest.length : rest.filter((r) => roots.indexOf(r) < at).length
  const spliced = [...rest.slice(0, pos), ...members, ...rest.slice(pos)]
  if (spliced.every((r, i) => r === roots[i])) return null
  return drop
}

/** Where letting go at a screen point would put what is dragged, or null where it can't go. */
export function dropAt(
  rows: VisibleRow[],
  dragged: VisibleRow,
  group: DragGroup | null,
  x: number,
  y: number,
): Drop | null {
  const under = document.elementFromPoint(x, y)
  const el = under?.closest<HTMLElement>('[data-row-key]')
  const row = el ? rows.find((r) => r.key === el.dataset.rowKey) : undefined
  const inList = !!under?.closest('[data-slot="panel-body"]')
  const fraction = el ? (y - el.getBoundingClientRect().top) / el.getBoundingClientRect().height : 0
  /* Only a group made entirely of standalone shapes can enter a frame. */
  if (dragged.kind === 'frame' || group?.kind === 'roots') {
    if (group?.kind === 'roots' && group.standalone && row) {
      const member = group.keys.has(row.key) || group.ids.includes(row.frame.id)
      if (member || (row.kind === 'node' && !!row.standalone)) return restackAt(rows, dragged, group, row, fraction)
      if (row.kind === 'frame' && fraction < EDGE_BAND) return restackAt(rows, dragged, group, row, 0)
      if (row.kind === 'frame' && !row.open && fraction > 1 - EDGE_BAND) return restackAt(rows, dragged, group, row, 1)
      if (!takesLayers(row.frame, layerTreeOf(row.frame).length > 0)) return null
      return { key: row.key, place: dropOver(row, fraction) }
    }
    return row || inList ? restackAt(rows, dragged, group, row, fraction) : null
  }
  /* Dropping in the empty tail moves a layer out onto the canvas. */
  if (!row || !el) {
    if (!inList || group) return null
    return dragged.standalone ? restackAt(rows, dragged, null, undefined, 0) : { key: ROOT_KEY, place: 'root' }
  }
  if (row.key === dragged.key) return null
  if (group) {
    if (row.kind === 'node' && !!row.standalone) return null
    if (row.frame.id !== dragged.frame.id && !takesLayers(row.frame, layerTreeOf(row.frame).length > 0)) return null
    if (
      row.kind === 'node' &&
      row.frame.id === dragged.frame.id &&
      (group.keys.has(row.key) || group.nodes.some((n) => holds(n, row.node.selector)))
    )
      return null
    return { key: row.key, place: dropOver(row, fraction) }
  }
  const standalone = row.kind === 'node' && !!row.standalone
  if (dragged.standalone) {
    if (standalone || row.frame.id === dragged.frame.id) return restackAt(rows, dragged, null, row, fraction)
    if (row.kind === 'frame' && fraction < EDGE_BAND) return restackAt(rows, dragged, null, row, 0)
    if (row.kind === 'frame' && !row.open && fraction > 1 - EDGE_BAND) return restackAt(rows, dragged, null, row, 1)
  } else if ((row.kind === 'frame' || standalone) && fraction < EDGE_BAND)
    /* Include the source frame so even the first row offers a drop at the root. */
    return { key: row.key, place: 'root' }
  /* A standalone shape cannot contain other layers. */
  if (standalone) return null
  if (row.frame.id !== dragged.frame.id && !takesLayers(row.frame, layerTreeOf(row.frame).length > 0)) return null
  if (row.kind === 'node' && row.frame.id === dragged.frame.id && holds(dragged.node, row.node.selector)) return null
  return { key: row.key, place: dropOver(row, fraction) }
}

/* Translate the drop line from front-to-back display order to back-to-front stacking order. */
export function stackSlot(rows: VisibleRow[], target: Drop, list: Frame[]): number {
  const roots = rows.filter(isRoot)
  const index = (row: VisibleRow | undefined) => (row ? list.findIndex((f) => f.id === row.frame.id) : -1)
  if (target.key === ROOT_KEY) return Math.max(0, index(roots[roots.length - 1]))
  return index(roots.find((r) => r.key === target.key)) + 1
}

/* The line can refer to a moving row. Count only the rows that stay behind. */
export function groupSlot(rows: VisibleRow[], target: Drop, rest: Frame[]): number {
  const ids = new Set(rest.map((f) => f.id))
  const roots = rows.filter(isRoot)
  /* Filtering can hide frames beyond the last visible row. */
  if (target.key === ROOT_KEY) {
    const last = roots.filter((r) => ids.has(r.frame.id)).at(-1)
    return last
      ? Math.max(
          0,
          rest.findIndex((f) => f.id === last.frame.id),
        )
      : 0
  }
  const at = roots.findIndex((r) => r.key === target.key)
  if (at === -1) return rest.length
  return roots.slice(at).filter((r) => ids.has(r.frame.id)).length
}
