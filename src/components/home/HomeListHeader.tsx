import { folderRoleAllows, type FolderSummary } from '../../../shared/folders'
import type { HomeScope } from '../../../shared/homeScope'
import type { WorkspaceSummary } from '../../../shared/types'
import { useT } from '../../lib/i18n'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { IconButton } from '../ui/icon-button'
import { EditIcon, FolderPlusIcon, GridIcon, ListIcon, MoreHorizontalIcon, ShareIcon, TrashIcon } from '../ui/icons'
import { MenuButton } from '../ui/menu-button'
import { SegmentedIconItem, SegmentedIcons } from '../ui/segmented'
import { FolderPath } from './FolderPath'
import { SORT_LABELS, isSort, type Sort } from './homeView'
import type { HomeDialogsState } from './useHomeDialogs'

export type HomeView = 'grid' | 'list'

/** The list's own header: what is listed, and the controls that narrow it. */
export function HomeListHeader({
  workspace: currentWorkspace,
  folder: currentFolder,
  folderPath: path,
  setScope,
  sort,
  setSort,
  view,
  setView,
  show,
}: {
  workspace: WorkspaceSummary | undefined
  folder: FolderSummary | undefined
  folderPath: FolderSummary[]
  setScope: (scope: HomeScope) => void
  sort: Sort
  setSort: (sort: Sort) => void
  view: HomeView
  setView: (view: HomeView) => void
  show: HomeDialogsState['show']
}) {
  const t = useT()
  /* a new folder goes where the person is, if they may add there */
  const mayAddFolder = !!currentWorkspace && (!currentFolder || folderRoleAllows(currentFolder.role, 'edit'))
  return (
    <div className="flex flex-wrap items-center gap-2 md:flex-nowrap">
      {currentWorkspace && currentFolder ? (
        <FolderPath workspace={currentWorkspace} path={path} folder={currentFolder} setScope={setScope} />
      ) : (
        <h2 className="min-w-0 flex-1 truncate text-body font-medium text-ink">
          {currentWorkspace?.name}
          {currentWorkspace && (
            <span className="ml-2 font-normal text-ink-faint">
              {t('home.people', { count: currentWorkspace.memberCount })} ·{' '}
              {currentWorkspace.plan === 'team' && currentWorkspace.active
                ? t('home.teamPlan')
                : currentWorkspace.active
                  ? t('home.sharedWorkspace')
                  : t('home.noPlanYet')}
            </span>
          )}
        </h2>
      )}
      {mayAddFolder && (
        <Button size="sm" onClick={() => show({ nameFolder: currentFolder ? { parent: currentFolder } : {} })}>
          <FolderPlusIcon width={14} height={14} className="text-ink-soft" /> {t('folders.newFolder')}
        </Button>
      )}
      {currentFolder && (
        <Button size="sm" onClick={() => show({ shareFolder: currentFolder })}>
          <ShareIcon width={14} height={14} className="text-ink-soft" /> {t('folders.share')}
        </Button>
      )}
      {currentFolder?.manage && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="md" variant="quiet" aria-label={t('folders.actionsAria', { name: currentFolder.name })}>
              <MoreHorizontalIcon className="size-4" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" width="sm">
            <DropdownMenuItem onSelect={() => show({ nameFolder: { folder: currentFolder } })}>
              <EditIcon className="size-4" /> {t('folders.rename')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem tone="danger" onSelect={() => show({ deleteFolder: currentFolder })}>
              <TrashIcon className="size-4" /> {t('folders.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <MenuButton aria-label={t('home.sortAria', { label: t(SORT_LABELS[sort]) })}>
            {t(SORT_LABELS[sort])}
          </MenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" width="sm">
          <DropdownMenuRadioGroup value={sort} onValueChange={(next) => isSort(next) && setSort(next)}>
            {(Object.keys(SORT_LABELS) as Sort[]).map((key) => (
              <DropdownMenuRadioItem key={key} value={key}>
                {t(SORT_LABELS[key])}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <SegmentedIcons
        className="flex-none"
        aria-label={t('home.viewAria')}
        value={view}
        onValueChange={(next) => setView(next as HomeView)}
      >
        <SegmentedIconItem value="grid" aria-label={t('home.gridView')}>
          <GridIcon width={14} height={14} />
        </SegmentedIconItem>
        <SegmentedIconItem value="list" aria-label={t('home.listView')}>
          <ListIcon width={14} height={14} />
        </SegmentedIconItem>
      </SegmentedIcons>
    </div>
  )
}
