import type { FolderSummary } from '../../../shared/folders'
import { useT } from '../../lib/i18n'
import { FolderIcon, LockIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'

export function FolderTiles({
  folders,
  onOpen,
}: {
  folders: FolderSummary[]
  onOpen: (folder: FolderSummary) => void
}) {
  const t = useT()
  return (
    <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-2.5 xs:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]">
      {folders.map((folder) => (
        <Pressable
          key={folder.id}
          className="flex min-w-0 items-center gap-2.5 rounded-card bg-surface px-3.5 py-3 shadow-ring transition-shadow hover:shadow-ring-hover"
          onClick={() => onOpen(folder)}
        >
          <FolderIcon size="rail" className="flex-none text-ink-soft" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-body font-medium text-ink">{folder.name}</span>
            <span className="block truncate text-caption text-ink-faint">
              {t('folders.canvasCount', { count: folder.canvasCount })}
            </span>
          </span>
          {folder.access === 'none' && (
            <LockIcon width={12} height={12} className="flex-none text-ink-faint" aria-label={t('folders.private')} />
          )}
        </Pressable>
      ))}
    </div>
  )
}
