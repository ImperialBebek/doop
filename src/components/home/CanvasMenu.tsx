import type { CanvasMeta } from '../../../shared/types'
import { useT } from '../../lib/i18n'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { IconButton } from '../ui/icon-button'
import { BuildingIcon, CopyIcon, EditIcon, FolderIcon, MoreHorizontalIcon, ShareIcon, TrashIcon } from '../ui/icons'

export interface CanvasActions {
  duplicating: boolean
  onShare: () => void
  onDuplicate: () => void
  onRename: () => void
  onMove?: () => void
  /** file it in a folder of its workspace */
  onMoveToFolder?: () => void
  onDelete?: () => void
}

/** A canvas's ⋯ menu, over its tile or (`compact`) at the end of its row. */
export function CanvasMenu({
  canvas,
  compact = false,
  duplicating,
  onShare,
  onDuplicate,
  onRename,
  onMove,
  onMoveToFolder,
  onDelete,
}: CanvasActions & {
  canvas: CanvasMeta
  compact?: boolean
}) {
  const t = useT()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          aria-label={t('home.actionsFor', { name: canvas.name })}
          variant={compact ? 'quiet' : 'frosted'}
          shape={compact ? 'round' : 'square'}
          className={
            compact
              ? 'text-ink-faint focus-visible:ring-brand'
              : /* the frosted chip over the preview, revealed by the tile's hover */
                'absolute right-2 top-2 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100'
          }
        >
          <MoreHorizontalIcon className="size-4" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent width="md">
        <DropdownMenuItem onSelect={onShare}>
          <ShareIcon className="size-4" /> {t('home.share')}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={duplicating} onSelect={onDuplicate}>
          <CopyIcon className="size-4" /> {duplicating ? t('home.duplicating') : t('home.duplicate')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onRename}>
          <EditIcon className="size-4" /> {t('home.rename')}
        </DropdownMenuItem>
        {onMove && (
          <DropdownMenuItem onSelect={onMove}>
            <BuildingIcon className="size-4" /> {canvas.workspaceId ? t('home.move') : t('home.moveToWorkspace')}
          </DropdownMenuItem>
        )}
        {onMoveToFolder && (
          <DropdownMenuItem onSelect={onMoveToFolder}>
            <FolderIcon className="size-4" /> {t('folders.moveToFolder')}
          </DropdownMenuItem>
        )}
        {onDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem tone="danger" onSelect={onDelete}>
              <TrashIcon className="size-4" /> {t('common.delete')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
