import type { KeyboardEvent } from 'react'
import { useT } from '../../lib/i18n'
import { deleteLayers, deleteSelection, shiftFrame, shiftLayer } from '../../lib/layerEdits'
import { usePageLoading } from '../../lib/pages'
import { canEditOpenCanvas, pickedSelectors, useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { sectionHeading } from '../PagesPanel'
import { Button } from '../ui/button'
import { ContextMenuArea } from '../ui/context-menu'
import { CollapseAllIcon, PlusIcon } from '../ui/icons'
import { PanelBody } from '../ui/panel'
import { Tooltip } from '../ui/tooltip'
import { FrameRow } from './FrameRow'
import { ROOT_KEY } from './layerDrop'
import { NodeRow } from './NodeRow'
import { useLayerDrag } from './useLayerDrag'
import type { LayerTreeState } from './useLayerTree'
import { isRoot } from './visibleRows'

const sectionBtn = 'size-5 rounded-tag text-ink-faint hover:bg-paper-deep hover:text-ink'

/** The active page's frames and their layers, under the section's heading. */
export function LayerTree({ tree, onAddFrame }: { tree: LayerTreeState; onAddFrame: () => void }) {
  const { frames, rows, setOpen, collapseAll, currentKey, isSelected, selectedId, activate } = tree
  const t = useT()
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const pageLoading = usePageLoading()
  const { dragKeys, drop, onRowPointerDown, onClickCapture } = useLayerDrag(rows)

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
    <>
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
              onClick={collapseAll}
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
          className={cn('px-2 pb-2 outline-none', dragKeys && 'cursor-grabbing')}
          role="tree"
          tabIndex={0}
          onKeyDown={onKeyDown}
          onClickCapture={onClickCapture}
        >
          {!pageLoading && frames.length === 0 && (
            <div className="px-3 py-6 text-center text-label text-ink-faint">{t('panels.layersEmpty')}</div>
          )}
          {rows.map((row) =>
            row.kind === 'frame' ? (
              <FrameRow
                key={row.key}
                row={row}
                selected={isSelected(row)}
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
                selected={isSelected(row)}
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
  )
}
