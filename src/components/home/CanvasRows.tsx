import type { CanvasMeta } from '../../../shared/types'
import { timeAgo } from '../../lib/time'
import { AgentTile } from '../AgentIcon'
import { FrameThumb } from '../FramePreview'
import { Pressable } from '../ui/pressable'
import { CanvasMenu, type CanvasActions } from './CanvasMenu'
import { openCanvas } from './openCanvas'
import { PeopleStack } from './PeopleStack'

export function CanvasRows({
  canvases,
  actionsOf,
}: {
  canvases: CanvasMeta[]
  actionsOf: (canvas: CanvasMeta) => CanvasActions
}) {
  return (
    <div className="mt-4 overflow-hidden rounded-panel border border-line bg-surface shadow-card">
      {canvases.map((c) => (
        <div
          key={c.id}
          className="group flex w-full items-center border-b border-line-soft transition-colors last:border-b-0 hover:bg-paper"
        >
          <Pressable
            className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 md:gap-[13px] md:px-3.5 md:py-[9px]"
            onClick={() => openCanvas(c.id, c.name)}
          >
            <FrameThumb frameId={c.previewFrameId} fit={c.fitPreview} />
            <span className="min-w-0 flex-1 truncate text-body font-medium">{c.name}</span>
            <span className="hidden w-[72px] flex-none xs:flex">
              <PeopleStack canvas={c} />
            </span>
            <span className="hidden w-[62px] flex-none gap-[3px] xs:flex">
              {(c.agents ?? []).slice(0, 3).map((a) => (
                <AgentTile key={a.name} name={a.name} size={14} />
              ))}
            </span>
            <span className="w-auto flex-none text-right text-caption text-ink-faint md:w-[66px]">
              {timeAgo(c.updatedAt)}
            </span>
          </Pressable>
          <div className="mr-3 flex-none md:mr-3.5">
            <CanvasMenu canvas={c} compact {...actionsOf(c)} />
          </div>
        </div>
      ))}
    </div>
  )
}
