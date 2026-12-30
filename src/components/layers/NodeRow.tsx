import { useMemo, type PointerEvent as ReactPointerEvent } from 'react'
import type { WireComponentDef } from '../../../shared/components'
import type { Frame } from '../../../shared/types'
import { renameComponent } from '../../lib/components'
import {
  isLayerLocked,
  renameFrame,
  renameLayer,
  setFrameHidden,
  setFramesLocked,
  setLayerHidden,
  setLayerLocked,
} from '../../lib/layerEdits'
import { componentRowName, rootPartKey } from '../../lib/layers'
import { canEditOpenCanvas, pickedSelectors, useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { ElementContextMenu } from '../ElementContextMenu'
import { LayerIcon } from '../LayerKindIcon'
import { useContextMenu } from '../ui/context-menu'
import type { Drop } from './layerDrop'
import { Caret, Row } from './Row'
import { useItemRename } from './useItemRename'
import type { PickMode } from './useLayerTree'
import type { NodeVisibleRow } from './visibleRows'

/* A standalone main can have a separate frame name. Keep the two renames in order without adding an undo step. */
async function renameMain(def: WireComponentDef, frame: Frame, standalone: boolean, value: string) {
  const saved = await renameComponent(def, value)
  if (saved && standalone) renameFrame(frame.id, saved, { record: false })
}

export function NodeRow({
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
  onActivate: (mode?: PickMode) => void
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
