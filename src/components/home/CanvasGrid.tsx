import type { CanvasMeta } from '../../../shared/types'
import { api } from '../../lib/api'
import { useT } from '../../lib/i18n'
import { timeAgo } from '../../lib/time'
import { AgentTile } from '../AgentIcon'
import { FramePreview } from '../FramePreview'
import { Badge } from '../ui/badge'
import { BuildingIcon, PlusIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'
import { Skeleton } from '../ui/skeleton'
import { MetaLine, Tile, TileBody, TileCover } from '../ui/tile'
import { CanvasMenu, type CanvasActions } from './CanvasMenu'
import { openCanvas } from './openCanvas'
import { PeopleStack } from './PeopleStack'

export function CanvasGrid({
  canvases,
  loading,
  actionsOf,
  workspaceName,
  onClaim,
  onCreate,
}: {
  canvases: CanvasMeta[]
  loading: boolean
  actionsOf: (canvas: CanvasMeta) => CanvasActions
  /** the workspace a tile names; none while that workspace is the one in view */
  workspaceName: (canvas: CanvasMeta) => string | undefined
  onClaim: () => void
  onCreate: () => void
}) {
  const t = useT()
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-3.5 xs:grid-cols-[repeat(auto-fill,minmax(230px,1fr))] md:gap-[18px]">
      {loading && [0, 1, 2, 3].map((i) => <Skeleton key={i} index={i} shape="tile" aspect="5/3" />)}
      {canvases.map((c) => (
        <Tile key={c.id}>
          <Pressable onClick={() => openCanvas(c.id, c.name)}>
            <TileCover aspect="5/3">
              <FramePreview frameId={c.previewFrameId} fit={c.fitPreview} />
              <AgentStack canvas={c} />
            </TileCover>
            <TileBody className="flex items-center gap-2.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-body font-medium">{c.name}</div>
                <Meta canvas={c} onClaim={onClaim} workspace={workspaceName(c)} />
              </div>
              <PeopleStack canvas={c} />
            </TileBody>
          </Pressable>
          <CanvasMenu canvas={c} {...actionsOf(c)} />
        </Tile>
      ))}
      {!loading && (
        <Pressable
          className="grid min-h-[132px] place-items-center content-center gap-2.5 rounded-panel border border-dashed border-line p-6 text-body text-ink-faint transition-colors hover:border-ink-faint hover:text-ink xs:min-h-full"
          aria-label={t('home.createNewCanvasAria')}
          onClick={onCreate}
        >
          <span className="grid size-7 place-items-center rounded-full bg-surface text-ink-soft shadow-ring">
            <PlusIcon width={14} height={14} />
          </span>
          {t('home.newCanvas')}
        </Pressable>
      )}
    </div>
  )
}

/** who has worked here, over the preview — the canvas's multiplayer at a glance */
function AgentStack({ canvas }: { canvas: CanvasMeta }) {
  const agents = (canvas.agents ?? []).slice(0, 3)
  if (!agents.length) return null
  return (
    <span className="absolute left-2 top-2 flex gap-1">
      {agents.map((a) => (
        <i key={a.name} className="flex" title={a.name}>
          <AgentTile name={a.name} size={20} />
        </i>
      ))}
    </span>
  )
}

function Meta({ canvas: c, onClaim, workspace }: { canvas: CanvasMeta; onClaim: () => void; workspace?: string }) {
  const owner = c.people?.[0]
  const t = useT()
  return (
    <MetaLine
      className="mt-[3px]"
      trailing={
        !c.ownerId && (
          <Badge
            tone="accent"
            interactive
            title={t('home.claimTitle')}
            onClick={async (e) => {
              e.stopPropagation()
              await api.claimCanvas(c.id).catch(console.error)
              onClaim()
            }}
          >
            {t('home.claimBadge')}
          </Badge>
        )
      }
    >
      {c.shared && !workspace && !c.workspaceId && owner ? (
        <span title={t('home.sharedByTitle')}>{t('home.sharedBy', { name: owner.name })}</span>
      ) : (
        <span>{t('home.edited', { time: timeAgo(c.updatedAt) })}</span>
      )}
      {workspace && (
        <span className="inline-flex min-w-0 items-center gap-1 truncate" title={t('home.inWorkspace', { workspace })}>
          <BuildingIcon width={11} height={11} aria-hidden /> {workspace}
        </span>
      )}
    </MetaLine>
  )
}
