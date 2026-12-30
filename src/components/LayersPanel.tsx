import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { Frame } from '../../shared/types'
import type { WireComponentDef } from '../../shared/components'
import { canEditOpenCanvas, pickedSelectors, useStore, type State } from '../lib/store'
import { layerPlacement } from '../lib/frameBridge'
import { currentPageCanvas, usePageFramesIgnoringBoxes, usePageLoading } from '../lib/pages'
import { PagesPanel, sectionHeading } from './PagesPanel'
import { FindPanel } from './FindPanel'
import { getIdentity } from '../lib/identity'
import { renameComponent } from '../lib/components'
import {
  ancestorsOf,
  componentRowName,
  holdingLayerTrees,
  holdsChildren,
  layerTreeOf,
  outermostSelectors,
  releaseLayerTrees,
  type DropPlace,
  type DropTarget,
  type LayerNode,
  rootPartKey,
} from '../lib/layers'
import {
  deleteLayers,
  deleteSelection,
  renameFrame,
  renameLayer,
  dropLayer,
  dropLayers,
  setFrameHidden,
  setFramesLocked,
  setLayerHidden,
  setLayerLocked,
  detachLayer,
  isStackLocked,
  isLayerLocked,
  restackFrame,
  restackFrames,
  stackRoom,
  shiftFrame,
  shiftLayer,
  standaloneSelector,
  takesLayers,
  transferLayer,
  transferLayers,
} from '../lib/layerEdits'
import { cn } from '@/lib/utils'
import { AgentIcon } from './AgentIcon'
import { LayerIcon } from './LayerKindIcon'
import { ComponentsPanel } from './ComponentsPanel'
import { FrameContextMenu } from './FrameContextMenu'
import { FrameApprovalBadge } from './FrameApproval'
import {
  Panel,
  PanelBody,
  PanelClose,
  PanelHeader,
  PanelIconTab,
  PanelTabs,
  PanelTabsRoot,
  type PanelResize,
  type PanelSurface,
} from './ui/panel'
import { TokensSection } from './TokensPanel'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Pressable } from './ui/pressable'
import { Tooltip } from './ui/tooltip'
import { Toolbar, ToolbarControl } from './ui/toolbar'
import { ContextMenuArea, useContextMenu } from './ui/context-menu'
import { ElementContextMenu } from './ElementContextMenu'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CollapseAllIcon,
  EyeClosedIcon,
  EyeIcon,
  FrameIcon,
  LayersIcon,
  ComponentIcon,
  BracesIcon,
  LockIcon,
  LockOpenIcon,
  PanelCollapseIcon,
  PlusIcon,
} from './ui/icons'
import { useT } from '@/lib/i18n'
import { libraryAttention, useCanvasLibrary } from '../lib/library'
import { Dot } from './ui/dot'

const INDENT = 16

const sectionBtn = 'size-5 rounded-tag text-ink-faint hover:bg-paper-deep hover:text-ink'
const editorChip =
  'inline-flex h-4 flex-none items-center gap-[3px] rounded-full px-1.5 text-micro font-medium leading-none text-white'

function rowKey(frameId: string, selector: string) {
  return `${frameId}|${selector}`
}

/** Keep the visible tree flat so keyboard navigation and range selection follow the same order. */
type VisibleRow =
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
type NodeVisibleRow = Extract<VisibleRow, { kind: 'node' }>

function isRoot(row: VisibleRow): boolean {
  return row.kind === 'frame' || !!row.standalone
}

type Drop = { key: string; place: DropPlace | 'root' }
const ROOT_KEY = ''

type DragGroup =
  | { kind: 'roots'; ids: string[]; keys: Set<string>; standalone: boolean }
  | { kind: 'nodes'; selectors: string[]; doc: string[]; keys: Set<string>; nodes: LayerNode[] }

const DRAG_THRESHOLD = 4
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

function targetOf(row: VisibleRow, place: DropPlace): DropTarget {
  return { selector: row.kind === 'frame' ? 'body' : row.node.selector, place }
}

/** Show the frontmost frame first, reversing page paint order. */
function visibleRows(frames: Frame[], expanded: Set<string>): VisibleRow[] {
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

export function LayersPanel({
  onAddFrame,
  surface = 'floating',
  onClose,
  resize,
}: {
  onAddFrame: () => void
  surface?: PanelSurface
  onClose?: () => void
  resize?: PanelResize
}) {
  /* Removing the panel under the pointer skips pointerleave. */
  useEffect(() => () => useStore.getState().setHoveredLayer(null), [])
  const tab = useStore((s) => s.layersTab)
  const setTab = useStore((s) => s.setLayersTab)
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const canvasId = useStore((s) => s.canvas?.id)
  const library = useCanvasLibrary(canvasId, !readOnly, tab === 'components')
  const attention = libraryAttention(library.status)
  const libraryWaits = !readOnly && attention.unpublished + attention.updates > 0
  /* Ignore frame geometry changes so dragging does not rebuild the tree. */
  const frames = usePageFramesIgnoringBoxes()
  const pageLoading = usePageLoading()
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
  function collapsePanel(restoreFocus: boolean) {
    useStore.getState().setLayersOpen(false)
    if (restoreFocus) {
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-layers-shortcut="${tab}"]`)?.focus())
    }
  }
  const t = useT()
  const finding = useStore((s) => !!s.find)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [drag, setDrag] = useState<VisibleRow | null>(null)
  const [dragKeys, setDragKeys] = useState<ReadonlySet<string> | null>(null)
  const [drop, setDrop] = useState<Drop | null>(null)
  const rowsRef = useRef<VisibleRow[]>([])
  const didDrag = useRef(false)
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
  useEffect(() => {
    rowsRef.current = rows
  }, [rows])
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

  function activate(row: VisibleRow, mode?: 'toggle' | 'range') {
    /* Fall back to toggling when no single range can represent the selection. */
    if (mode === 'range') {
      if (range(row)) return
      pick(row, true)
      return
    }
    anchorKey.current = row.key
    pick(row, mode === 'toggle')
  }

  function rootDropAfter(root: VisibleRow): Drop {
    const roots = rowsRef.current.filter(isRoot)
    const next = roots[roots.indexOf(root) + 1]
    return { key: next?.key ?? ROOT_KEY, place: 'root' }
  }

  function restackAt(
    dragged: VisibleRow,
    group: DragGroup | null,
    row: VisibleRow | undefined,
    fraction: number,
  ): Drop | null {
    const roots = rowsRef.current.filter(isRoot)
    const keys = group?.keys ?? new Set([dragged.key])
    const root = row && roots.find((r) => r.frame.id === row.frame.id)
    const drop: Drop = !root
      ? { key: ROOT_KEY, place: 'root' }
      : row === root && fraction < 0.5
        ? { key: root.key, place: 'root' }
        : rootDropAfter(root)
    /* Dropping immediately before or after the moving group leaves the order unchanged. */
    const rest = roots.filter((r) => !keys.has(r.key))
    const members = roots.filter((r) => keys.has(r.key))
    const at = roots.findIndex((r) => r.key === drop.key)
    const pos = at === -1 ? rest.length : rest.filter((r) => roots.indexOf(r) < at).length
    const spliced = [...rest.slice(0, pos), ...members, ...rest.slice(pos)]
    if (spliced.every((r, i) => r === roots[i])) return null
    return drop
  }

  function dropAt(dragged: VisibleRow, group: DragGroup | null, x: number, y: number): Drop | null {
    const under = document.elementFromPoint(x, y)
    const el = under?.closest<HTMLElement>('[data-row-key]')
    const row = el ? rowsRef.current.find((r) => r.key === el.dataset.rowKey) : undefined
    const inList = !!under?.closest('[data-slot="panel-body"]')
    const fraction = el ? (y - el.getBoundingClientRect().top) / el.getBoundingClientRect().height : 0
    /* Only a group made entirely of standalone shapes can enter a frame. */
    if (dragged.kind === 'frame' || group?.kind === 'roots') {
      if (group?.kind === 'roots' && group.standalone && row) {
        const member = group.keys.has(row.key) || group.ids.includes(row.frame.id)
        if (member || (row.kind === 'node' && !!row.standalone)) return restackAt(dragged, group, row, fraction)
        if (row.kind === 'frame' && fraction < EDGE_BAND) return restackAt(dragged, group, row, 0)
        if (row.kind === 'frame' && !row.open && fraction > 1 - EDGE_BAND) return restackAt(dragged, group, row, 1)
        if (!takesLayers(row.frame, layerTreeOf(row.frame).length > 0)) return null
        return { key: row.key, place: dropOver(row, fraction) }
      }
      return row || inList ? restackAt(dragged, group, row, fraction) : null
    }
    /* Dropping in the empty tail moves a layer out onto the canvas. */
    if (!row || !el) {
      if (!inList || group) return null
      return dragged.standalone ? restackAt(dragged, null, undefined, 0) : { key: ROOT_KEY, place: 'root' }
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
      if (standalone || row.frame.id === dragged.frame.id) return restackAt(dragged, null, row, fraction)
      if (row.kind === 'frame' && fraction < EDGE_BAND) return restackAt(dragged, null, row, 0)
      if (row.kind === 'frame' && !row.open && fraction > 1 - EDGE_BAND) return restackAt(dragged, null, row, 1)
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
  function stackSlot(target: Drop, list: Frame[]): number {
    const roots = rowsRef.current.filter(isRoot)
    const index = (row: VisibleRow | undefined) => (row ? list.findIndex((f) => f.id === row.frame.id) : -1)
    if (target.key === ROOT_KEY) return Math.max(0, index(roots[roots.length - 1]))
    return index(roots.find((r) => r.key === target.key)) + 1
  }

  /* The line can refer to a moving row. Count only the rows that stay behind. */
  function groupSlot(target: Drop, rest: Frame[]): number {
    const ids = new Set(rest.map((f) => f.id))
    const roots = rowsRef.current.filter(isRoot)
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

  function onRowPointerDown(e: ReactPointerEvent<HTMLDivElement>, row: VisibleRow) {
    if (e.button !== 0 || readOnly) return
    if (isRoot(row) && isStackLocked(row.frame)) return
    const s = useStore.getState()
    let group: DragGroup | null = null
    if (isRoot(row) && s.selectedIds.includes(row.frame.id)) {
      const members = rows.filter((r) => isRoot(r) && s.selectedIds.includes(r.frame.id))
      if (members.length > 1)
        group = {
          kind: 'roots',
          ids: members.map((r) => r.frame.id),
          keys: new Set(members.map((r) => r.key)),
          standalone: members.every((r) => standaloneSelector(r.frame) !== null),
        }
    } else if (row.kind === 'node' && s.selectedElement?.frameId === row.frame.id) {
      const picked = pickedSelectors(s)
      if (
        picked.length > 1 &&
        picked.includes(row.node.selector) &&
        !picked.some((sel) => isLayerLocked(row.frame, sel))
      )
        group = {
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
    const start = { x: e.clientX, y: e.clientY }
    const body = e.currentTarget.closest<HTMLElement>('[data-slot="panel-body"]')
    let active = false
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      setDrag(null)
      setDragKeys(null)
      setDrop(null)
    }
    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD) return
        active = true
        didDrag.current = true
        setDrag(row)
        setDragKeys(group?.keys ?? new Set([row.key]))
      }
      if (body) {
        const rect = body.getBoundingClientRect()
        if (ev.clientY < rect.top + 24) body.scrollBy(0, -8)
        else if (ev.clientY > rect.bottom - 24) body.scrollBy(0, 8)
      }
      setDrop(dropAt(row, group, ev.clientX, ev.clientY))
    }
    const onUp = (ev: PointerEvent) => {
      const wasActive = active
      finish()
      if (!wasActive) return
      const target = dropAt(row, group, ev.clientX, ev.clientY)
      const over = target && rowsRef.current.find((r) => r.key === target.key)
      if (!target) return
      if (group?.kind === 'roots') {
        if (target.place === 'root') {
          const stacked = currentPageCanvas()?.frames ?? []
          const ids = new Set(group.ids)
          const others = stacked.filter((f) => !ids.has(f.id))
          restackFrames(stacked, group.ids, groupSlot(target, others))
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
          restackFrame(stacked, row.frame.id, stackSlot(target, others))
        } else if (row.kind === 'node') {
          const slot = stackSlot(target, stacked)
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
    const onCancel = () => finish()
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).tagName === 'INPUT') return
    const index = rows.findIndex((r) => r.key === currentKey)
    const row = index >= 0 ? rows[index] : undefined
    const step = (dir: 1 | -1) => {
      const next = rows[index < 0 ? (dir === 1 ? 0 : rows.length - 1) : index + dir]
      if (next) activate(next)
    }
    const shift = (dir: 1 | -1) => {
      if (!row || readOnly) return
      /* The list runs opposite to the stacking order. */
      if (isRoot(row)) shiftFrame(frames, row.frame.id, dir)
      else if (row.kind === 'node') shiftLayer(row.frame, row.node.selector, dir)
    }
    switch (e.key) {
      case 'ArrowDown':
        if (e.altKey) shift(1)
        else step(1)
        break
      case 'ArrowUp':
        if (e.altKey) shift(-1)
        else step(-1)
        break
      case 'ArrowRight':
        if (row && !row.open) setOpen(row.key, true)
        else step(1)
        break
      case 'ArrowLeft':
        if (row?.open) setOpen(row.key, false)
        else if (row?.kind === 'node') {
          const parent = rows.find((r) => r.key === row.parentKey)
          if (parent) activate(parent)
        }
        break
      case 'Enter':
        if (row) useStore.getState().requestFlyTo(row.frame.id)
        break
      case 'Backspace':
      case 'Delete':
        /* A repeated Delete could remove the frame after its last selected layer disappears. */
        if (e.repeat || readOnly) break
        if (row && !useStore.getState().selectedElement) deleteSelection()
        else if (row) deleteLayers(row.frame, pickedSelectors(useStore.getState()))
        break
      default:
        return
    }
    e.preventDefault()
    /* Stop handled keys before the window listener can delete the selected frame. */
    e.stopPropagation()
  }

  return (
    <Panel
      surface={surface}
      resize={resize}
      className={cn(
        surface === 'floating' && 'top-2.5 bottom-3.5 left-3.5 w-[264px]',
        surface === 'docked' && 'left-0 w-[264px] border-r',
      )}
    >
      {/* The tabs take the place of the shortcuts above the drawing tools. */}
      <PanelTabsRoot value={tab} onValueChange={(next) => setTab(next as typeof tab)} className="flex-none">
        <PanelHeader
          className="h-10 pl-2"
          onKeyDown={(event) => {
            if (surface === 'inline' || event.key !== 'Escape' || event.defaultPrevented) return
            event.preventDefault()
            event.stopPropagation()
            collapsePanel(true)
          }}
        >
          <PanelTabs data-layers-tabs aria-label={t('panels.layersTabsAria')}>
            <PanelIconTab value="layers" icon={<LayersIcon />} title={t('panels.layersTitle')}>
              {t('panels.layersTitle')}
            </PanelIconTab>
            <PanelIconTab
              value="components"
              icon={<ComponentIcon />}
              title={libraryWaits ? t('components.libraryTabWaiting') : t('components.title')}
              badge={
                libraryWaits ? (
                  <Dot size="sm" className="absolute top-0.5 right-0.5 text-brand" data-library-dot />
                ) : undefined
              }
            >
              {t('components.title')}
            </PanelIconTab>
            <PanelIconTab value="tokens" icon={<BracesIcon />} title={t('panels.layersTabTokens')}>
              {t('panels.layersTabTokens')}
            </PanelIconTab>
          </PanelTabs>
          {surface === 'inline' ? (
            <PanelClose label={t('common.close')} onClick={onClose} />
          ) : (
            <Tooltip label={t('panels.layersCollapsePanel')} side="bottom" align="end">
              <Button
                variant="bare"
                size="icon-sm"
                className="size-7 shrink-0 rounded-row text-ink-faint hover:bg-paper-deep hover:text-ink"
                aria-label={t('panels.layersCollapsePanel')}
                onClick={(event) => collapsePanel(event.detail === 0)}
              >
                <PanelCollapseIcon className="size-3.5" />
              </Button>
            </Tooltip>
          )}
        </PanelHeader>
      </PanelTabsRoot>
      {tab === 'components' && <ComponentsPanel shared={library} />}
      {tab === 'tokens' && (
        <PanelBody className="flex flex-col pb-2">
          <TokensSection />
        </PanelBody>
      )}
      {tab === 'layers' && finding && canvasId && <FindPanel key={canvasId} canvasId={canvasId} />}
      {tab === 'layers' && !(finding && canvasId) && (
        <>
          {/* Figma's order: the pages at the top, the frames of the active page
          under them */}
          {canvasId && (
            <PagesPanel key={canvasId} canvasId={canvasId} onFind={() => useStore.getState().openFind('find')} />
          )}
          <div className={cn('mt-1.5 flex h-6 flex-none items-center justify-between pr-2.5 pl-3.5', sectionHeading)}>
            <span data-slot="frame-section-heading" className={sectionHeading}>
              {t('panels.layersTitle')}
            </span>
            <span className="flex gap-1">
              <Tooltip label={t('panels.layersCollapseAll')} side="bottom">
                <Button
                  variant="bare"
                  size="icon-sm"
                  className={sectionBtn}
                  aria-label={t('panels.layersCollapseAll')}
                  onClick={() => setExpanded(new Set())}
                >
                  <CollapseAllIcon className="size-3.5" />
                </Button>
              </Tooltip>
              {!readOnly && (
                <Tooltip label={t('panels.layersNewFrame')} side="bottom" align="end">
                  <Button
                    variant="bare"
                    size="icon-sm"
                    className={sectionBtn}
                    aria-label={t('panels.layersNewFrame')}
                    disabled={pageLoading}
                    onClick={onAddFrame}
                  >
                    <PlusIcon className="size-3.5" />
                  </Button>
                </Tooltip>
              )}
            </span>
          </div>
          {/* one menu for every row in the tree (useContextMenu) */}
          <ContextMenuArea>
            <PanelBody
              className={cn('px-2 pb-2 outline-none', drag && 'cursor-grabbing')}
              role="tree"
              tabIndex={0}
              onKeyDown={onKeyDown}
              onClickCapture={(e) => {
                if (!didDrag.current) return
                didDrag.current = false
                e.stopPropagation()
              }}
            >
              {!pageLoading && frames.length === 0 && (
                <div className="px-3 py-6 text-center text-label text-ink-faint">{t('panels.layersEmpty')}</div>
              )}
              {rows.map((row) =>
                row.kind === 'frame' ? (
                  <FrameRow
                    key={row.key}
                    row={row}
                    selected={selectedIds.includes(row.frame.id) && !selectedElement}
                    current={row.frame.id === selectedId}
                    reveal={row.key === currentKey}
                    dragging={dragKeys?.has(row.key) ?? false}
                    drop={drop?.key === row.key ? drop.place : undefined}
                    onToggle={() => setOpen(row.key, !row.open)}
                    onActivate={(mode) => activate(row, mode)}
                    onPointerDown={(e) => onRowPointerDown(e, row)}
                  />
                ) : (
                  <NodeRow
                    key={row.key}
                    row={row}
                    selected={
                      pickedRows.has(row.key) ||
                      (!!row.standalone && !selectedElement && selectedIds.includes(row.frame.id))
                    }
                    reveal={row.key === currentKey}
                    dragging={dragKeys?.has(row.key) ?? false}
                    drop={drop?.key === row.key ? drop.place : undefined}
                    onToggle={() => setOpen(row.key, !row.open)}
                    onActivate={(mode) => activate(row, mode)}
                    onPointerDown={(e) => onRowPointerDown(e, row)}
                  />
                ),
              )}
              {drop?.key === ROOT_KEY && (
                <div aria-hidden className="pointer-events-none mx-1.5 h-0.5 rounded-full bg-brand" />
              )}
            </PanelBody>
          </ContextMenuArea>
        </>
      )}
    </Panel>
  )
}

export function LayersRailToggle({ docked = false }: { docked?: boolean }) {
  const count = usePageFramesIgnoringBoxes().length
  const t = useT()
  function openTab(tab: State['layersTab'], event: ReactMouseEvent) {
    const s = useStore.getState()
    s.setLayersTab(tab)
    s.setLayersOpen(true)
    /* Keyboard focus follows the shortcut into the header and back on collapse. */
    if (event.detail === 0) {
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('[data-layers-tabs] [aria-selected="true"]')?.focus(),
      )
    }
  }
  return (
    <Toolbar
      aria-label={t('panels.layersRailAria')}
      orientation="vertical"
      className={cn('shrink-0', docked && 'rounded-none border-r border-b border-line-soft shadow-none')}
    >
      <ToolbarControl
        data-layers-shortcut="layers"
        label={t('panels.layersRailCount', { count })}
        side="right"
        onClick={(e) => openTab('layers', e)}
      >
        <LayersIcon />
      </ToolbarControl>
      <ToolbarControl
        data-layers-shortcut="components"
        label={t('components.title')}
        side="right"
        onClick={(e) => openTab('components', e)}
      >
        <ComponentIcon />
      </ToolbarControl>
      <ToolbarControl
        data-layers-shortcut="tokens"
        label={t('panels.layersTabTokens')}
        side="right"
        onClick={(e) => openTab('tokens', e)}
      >
        <BracesIcon />
      </ToolbarControl>
    </Toolbar>
  )
}

/** The editor owns its keys and pointer gestures while a name is being typed. */
function ItemNameInput({
  name,
  onCommit,
  onDone,
}: {
  name: string
  onCommit: (value: string) => void
  onDone: () => void
}) {
  const t = useT()
  const finished = useRef(false)
  function finish(input: HTMLInputElement, save: boolean) {
    if (finished.current) return
    finished.current = true
    if (save && input.value.trim() !== name) onCommit(input.value)
    onDone()
  }
  return (
    <Input
      autoFocus
      aria-label={t('panels.layersName')}
      variant="bare"
      inputSize="auto"
      className="h-5 w-full bg-surface px-1 text-ink shadow-elevation-1-focus desktop:text-body"
      defaultValue={name}
      onFocus={(e) => e.target.select()}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onBlur={(e) => finish(e.currentTarget, true)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return
        e.preventDefault()
        const tree = e.currentTarget.closest<HTMLElement>('[role="tree"]')
        finish(e.currentTarget, e.key === 'Enter')
        tree?.focus()
      }}
    />
  )
}

/* A standalone main can have a separate frame name. Keep the two renames in order without adding an undo step. */
async function renameMain(def: WireComponentDef, frame: Frame, standalone: boolean, value: string) {
  const saved = await renameComponent(def, value)
  if (saved && standalone) renameFrame(frame.id, saved, { record: false })
}

function useItemRename(name: string, allowed: boolean, onCommit: (value: string) => void) {
  const [renaming, setRenaming] = useState(false)
  return {
    label:
      renaming && allowed ? <ItemNameInput name={name} onCommit={onCommit} onDone={() => setRenaming(false)} /> : name,
    startRename: () => {
      if (allowed) setRenaming(true)
    },
  }
}

function FrameRow({
  row,
  selected,
  current,
  reveal,
  dragging,
  drop,
  onToggle,
  onActivate,
  onPointerDown,
}: {
  row: Extract<VisibleRow, { kind: 'frame' }>
  selected: boolean
  current: boolean
  reveal: boolean
  dragging: boolean
  drop?: Drop['place']
  onToggle: () => void
  onActivate: (mode?: 'toggle' | 'range') => void
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
}) {
  const { frame } = row
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const { label, startRename } = useItemRename(frame.name, !readOnly && !frame.locked, (value) =>
    renameFrame(frame.id, value),
  )
  const stream = useStore((s) => s.streams[frame.id])
  const presences = useStore((s) => s.presences)
  const me = getIdentity().clientId
  const editors = Object.values(presences).filter(
    (p) => p.activeFrameId === frame.id && p.clientId !== me && p.name !== stream?.name,
  )
  /* Paste from this menu lands mid-stage rather than under the rail */
  const pasteAt = useRef({ x: 0, y: 0 })
  const t = useT()
  const openMenu = useContextMenu(() => <FrameContextMenu frame={frame} at={pasteAt} />)
  return (
    <>
      <Row
        data-row-key={row.key}
        depth={0}
        drop={row.empty && drop === 'inside' ? undefined : drop}
        caret={<Caret open={row.open} present />}
        onCaret={onToggle}
        icon={<FrameIcon className="size-3.5" />}
        label={label}
        className={cn(current && !selected && 'text-ink', dragging && 'opacity-40')}
        selected={selected}
        reveal={reveal}
        hidden={!!frame.hidden}
        dimmed={!!frame.hidden}
        onToggleHidden={readOnly ? undefined : () => setFrameHidden(frame, !frame.hidden)}
        locked={!!frame.locked}
        onToggleLocked={readOnly ? undefined : () => setFramesLocked([frame], !frame.locked)}
        onClick={(e) => onActivate(e.shiftKey ? 'range' : e.metaKey || e.ctrlKey ? 'toggle' : undefined)}
        onDoubleClick={startRename}
        onContextMenu={(e) => {
          if (readOnly) return
          pasteAt.current = { x: window.innerWidth / 2, y: window.innerHeight / 2 }
          if (!useStore.getState().selectedIds.includes(frame.id)) onActivate()
          openMenu(e)
        }}
        onPointerDown={onPointerDown}
        trailing={
          <>
            <FrameApprovalBadge frame={frame} compact />
            {stream && (
              <span className={editorChip} style={{ background: stream.color }}>
                <AgentIcon name={stream.name} size={8} color="#fff" />
                {t('panels.layersDesigning')}
              </span>
            )}
            {/* who else is in the frame right now: a color dot each, no
                    names — the presence pill in the bar says who is who */}
            {editors.map((p) => (
              <span
                key={p.clientId}
                title={p.name}
                className="size-2 flex-none rounded-full"
                style={{ background: p.color }}
              />
            ))}
          </>
        }
      />
      {/* the caption stands in for the frame's body, so a layer dragged
          onto it lands in the frame as a drop on the frame row would; the
          drop is drawn as one line between the row and the caption, at the
          indent the layer will take */}
      {row.empty && (
        <div data-row-key={row.key} className="relative rounded-row py-1 pl-[46px] text-caption text-ink-faint">
          {drop === 'inside' && (
            <span
              aria-hidden
              className="pointer-events-none absolute -top-px right-1 z-[1] h-0.5 rounded-full bg-brand"
              style={{ left: 6 + INDENT }}
            />
          )}
          {t('panels.layersEmptyFrame')}
        </div>
      )}
    </>
  )
}

function NodeRow({
  row,
  selected,
  reveal,
  dragging,
  drop,
  onToggle,
  onActivate,
  onPointerDown,
}: {
  row: NodeVisibleRow
  selected: boolean
  reveal: boolean
  dragging: boolean
  drop?: Drop['place']
  onToggle: () => void
  onActivate: (mode?: 'toggle' | 'range') => void
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void
}) {
  const { frame, node } = row
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const internal = useStore((s) => !!s.canvas?.propertyWriter && !!node.internal)
  const hasChildren = node.children.length > 0
  const component = useStore((s) =>
    node.componentId ? s.canvas?.components?.find((def) => def.id === node.componentId) : undefined,
  )
  const componentName = component?.name
  /* A standalone layer also represents its frame. */
  const standalone = !!row.standalone
  /* Renaming a main changes the component. An instance rename stays local to the layer. */
  const main = node.component === 'main' ? component : undefined
  const rootKey = useMemo(() => (component ? rootPartKey(component) : undefined), [component])
  const { label, startRename } = useItemRename(
    standalone ? frame.name : component ? componentRowName(node, component, rootKey) : node.label,
    !readOnly && !internal && !frame.locked && !node.locked,
    (value) => {
      if (main) void renameMain(main, frame, standalone, value)
      else if (standalone) renameFrame(frame.id, value)
      else renameLayer(frame.id, node.selector, value)
    },
  )
  const openMenu = useContextMenu(() => <ElementContextMenu frame={frame} selector={node.selector} />)
  return (
    <Row
      data-row-key={row.key}
      depth={row.depth}
      drop={drop}
      caret={<Caret open={row.open} present={hasChildren} />}
      onCaret={hasChildren ? onToggle : undefined}
      icon={<LayerIcon node={node} />}
      label={label}
      detail={standalone || componentName ? undefined : node.detail}
      selected={selected}
      reveal={reveal}
      hidden={standalone ? !!frame.hidden || node.hidden : node.hidden}
      dimmed={row.dim || node.hidden}
      onToggleHidden={
        readOnly || internal
          ? undefined
          : standalone
            ? () => {
                if (frame.hidden || node.hidden) {
                  if (node.hidden) setLayerHidden(frame, node.selector, false)
                  if (frame.hidden) setFrameHidden(frame, false)
                } else setFrameHidden(frame, true)
              }
            : () => setLayerHidden(frame, node.selector, !node.hidden)
      }
      locked={standalone ? !!frame.locked || node.locked : node.locked}
      onToggleLocked={
        readOnly || (internal && !node.locked)
          ? undefined
          : standalone
            ? () => {
                if (frame.locked || node.locked) {
                  if (node.locked) setLayerLocked(frame, node.selector, false)
                  if (frame.locked) setFramesLocked([frame], false)
                } else setFramesLocked([frame], true)
              }
            : () => setLayerLocked(frame, node.selector, !node.locked)
      }
      className={cn(dragging && 'opacity-40')}
      onClick={(e) => onActivate(e.shiftKey ? 'range' : e.metaKey || e.ctrlKey ? 'toggle' : undefined)}
      onDoubleClick={() => {
        if (!isLayerLocked(frame, node.selector)) startRename()
      }}
      onContextMenu={(e) => {
        if (readOnly) return
        openMenu(e)
        /* Keep a multi-selection when opening its context menu. */
        const s = useStore.getState()
        const kept = standalone ? s.selectedIds.length > 1 && s.selectedIds.includes(frame.id) : selected
        if (!kept) return onActivate()
        if (standalone) return
        const picked = pickedSelectors(s)
        s.pickElements(frame.id, [...picked.filter((sel) => sel !== node.selector), node.selector])
      }}
      onPointerDown={internal ? undefined : onPointerDown}
      onPointerEnter={() => useStore.getState().setHoveredLayer({ frameId: frame.id, selector: node.selector })}
      onPointerLeave={() => {
        const s = useStore.getState()
        if (s.hoveredLayer?.frameId === frame.id && s.hoveredLayer.selector === node.selector) s.setHoveredLayer(null)
      }}
    />
  )
}

type RowProps = Omit<HTMLAttributes<HTMLDivElement>, 'onClick'> & {
  depth: number
  caret: ReactNode
  onCaret?: () => void
  icon: ReactNode
  label: ReactNode
  detail?: string
  selected: boolean
  /** Scroll only the primary row into view when selecting a range. */
  reveal?: boolean
  drop?: Drop['place']
  trailing?: ReactNode
  hidden?: boolean
  dimmed?: boolean
  onToggleHidden?: () => void
  locked?: boolean
  onToggleLocked?: () => void
  onClick: (e: ReactMouseEvent<HTMLDivElement>) => void
}

function Row({
  depth,
  caret,
  onCaret,
  icon,
  label,
  detail,
  selected,
  reveal,
  drop,
  className,
  trailing,
  hidden,
  dimmed,
  onToggleHidden,
  locked,
  onToggleLocked,
  onClick,
  ...rest
}: RowProps) {
  const ref = useRef<HTMLDivElement>(null)
  const t = useT()
  useEffect(() => {
    if (selected && reveal) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected, reveal])
  return (
    <div
      {...rest}
      ref={ref}
      role="treeitem"
      aria-selected={selected}
      className={cn(
        'group relative flex h-7 cursor-default select-none items-center gap-[5px] whitespace-nowrap rounded-row pr-1.5 text-label text-ink-soft hover:bg-sub',
        selected && 'bg-paper-deep font-medium text-ink hover:bg-paper-deep [&_[data-icon]]:text-ink',
        /* Reserve the full control strip so it cannot cover a label or badge. */
        (onToggleHidden || onToggleLocked) &&
          (hidden || locked ? 'pr-[56px]' : 'focus-within:pr-[56px] hover:pr-[56px]'),
        drop === 'inside' && 'shadow-[inset_0_0_0_1.5px_var(--brand)]',
        className,
      )}
      style={{ ...rest.style, paddingLeft: 6 + depth * INDENT }}
      onClick={onClick}
    >
      {(drop === 'before' || drop === 'after' || drop === 'root') && (
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute right-1 z-[1] h-0.5 rounded-full bg-brand',
            drop === 'after' ? '-bottom-px' : '-top-px',
          )}
          style={{ left: drop === 'root' ? 6 : 6 + depth * INDENT }}
        />
      )}
      <span
        data-icon
        className={cn('grid size-3 flex-none place-items-center text-ink-faint', onCaret && 'cursor-pointer')}
        onDoubleClick={(e) => e.stopPropagation()}
        onClick={(e) => {
          if (!onCaret) return
          e.stopPropagation()
          onCaret()
        }}
      >
        {caret}
      </span>
      <span data-icon className={cn('grid size-4 flex-none place-items-center text-ink-faint', dimmed && 'opacity-50')}>
        {icon}
      </span>
      <span className={cn('min-w-0 flex-1 overflow-hidden text-ellipsis', dimmed && 'opacity-50')}>{label}</span>
      {/* the class or id that names the element, as a quiet right-hand tag */}
      {detail && (
        <span className="min-w-0 max-w-[45%] flex-none truncate text-caption font-normal text-ink-faint group-hover:hidden">
          {detail.replace(/^\./, '')}
        </span>
      )}
      {trailing && <span className="flex flex-none items-center gap-1">{trailing}</span>}
      {(onToggleHidden || onToggleLocked) && (
        /* Overlay controls so hover cannot move the row or its tooltip anchor. */
        <span
          className={cn(
            'absolute top-0 right-0 flex h-full flex-none items-center gap-0.5 rounded-r-row bg-inherit pr-1.5 pl-2',
            !hidden && !locked && 'invisible group-focus-within:visible group-hover:visible',
          )}
        >
          {onToggleHidden && (
            <RowToggle
              label={hidden ? t('panels.layersShow') : t('panels.layersHide')}
              on={!!hidden}
              selected={selected}
              onToggle={onToggleHidden}
              icon={hidden ? <EyeClosedIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
            />
          )}
          {onToggleLocked && (
            <RowToggle
              label={locked ? t('panels.layersUnlock') : t('panels.layersLock')}
              on={!!locked}
              selected={selected}
              onToggle={onToggleLocked}
              icon={locked ? <LockIcon className="size-3" /> : <LockOpenIcon className="size-3" />}
            />
          )}
        </span>
      )}
    </div>
  )
}

function RowToggle({
  label,
  on,
  selected,
  icon,
  onToggle,
}: {
  label: string
  on: boolean
  selected: boolean
  icon: ReactNode
  onToggle: () => void
}) {
  return (
    <Pressable
      layout="inline"
      focus="ring"
      aria-label={label}
      aria-pressed={on}
      className={cn(
        'grid size-5 flex-none place-items-center rounded-tag text-ink-faint opacity-0 hover:bg-ink/10 hover:text-ink focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100',
        on && 'opacity-100',
        selected && 'text-ink-soft',
      )}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
      }}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
    >
      {icon}
    </Pressable>
  )
}

function Caret({ open, present }: { open: boolean; present: boolean }) {
  if (!present) return null
  return open ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />
}
