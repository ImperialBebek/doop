import { useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { useT } from '../../lib/i18n'
import { getIdentity } from '../../lib/identity'
import { renameFrame, setFrameHidden, setFramesLocked } from '../../lib/layerEdits'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { AgentIcon } from '../AgentIcon'
import { FrameApprovalBadge } from '../FrameApproval'
import { FrameContextMenu } from '../FrameContextMenu'
import { useContextMenu } from '../ui/context-menu'
import { FrameIcon } from '../ui/icons'
import type { Drop } from './layerDrop'
import { Caret, INDENT, Row } from './Row'
import { useItemRename } from './useItemRename'
import type { PickMode } from './useLayerTree'
import type { FrameVisibleRow } from './visibleRows'

const editorChip =
  'inline-flex h-4 flex-none items-center gap-[3px] rounded-full px-1.5 text-micro font-medium leading-none text-white'

export function FrameRow({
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
  row: FrameVisibleRow
  selected: boolean
  current: boolean
  reveal: boolean
  dragging: boolean
  drop?: Drop['place']
  onToggle: () => void
  onActivate: (mode?: PickMode) => void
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
