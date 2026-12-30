import type { FolderSummary } from '../../../shared/folders'
import type { HomeScope } from '../../../shared/homeScope'
import type { WorkspaceSummary } from '../../../shared/types'
import { useT } from '../../lib/i18n'
import { useAccessSummary } from '../FolderModals'
import { ChevronRightIcon, LockIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'

/** Where the folder in view sits: its workspace, the folders it is in, and who can open it. */
export function FolderPath({
  workspace,
  path,
  folder: currentFolder,
  setScope,
}: {
  workspace: WorkspaceSummary
  path: FolderSummary[]
  folder: FolderSummary
  setScope: (scope: HomeScope) => void
}) {
  const t = useT()
  const accessSummary = useAccessSummary()
  return (
    <nav aria-label={t('folders.pathAria')} className="flex min-w-0 flex-1 items-center gap-1 text-body">
      <Pressable
        layout="inline"
        focus="ring"
        className="min-w-0 shrink truncate text-ink-faint hover:text-ink"
        onClick={() => setScope(`ws:${workspace.id}`)}
      >
        <span className="truncate">{workspace.name}</span>
      </Pressable>
      {path.map((folder) => (
        <span key={folder.id} className="flex min-w-0 items-center gap-1">
          <ChevronRightIcon width={12} height={12} className="flex-none text-ink-faint" aria-hidden />
          {folder.id === currentFolder.id ? (
            <h2 className="truncate font-medium text-ink">{folder.name}</h2>
          ) : (
            <Pressable
              layout="inline"
              focus="ring"
              className="min-w-0 truncate text-ink-faint hover:text-ink"
              onClick={() => setScope(`ws:${workspace.id}/${folder.id}`)}
            >
              <span className="truncate">{folder.name}</span>
            </Pressable>
          )}
        </span>
      ))}
      <span className="ml-2 hidden flex-none items-center gap-1 text-ink-faint sm:flex">
        {currentFolder.access === 'none' && <LockIcon width={12} height={12} aria-hidden />}
        {accessSummary(currentFolder.access, workspace.name)}
      </span>
    </nav>
  )
}
