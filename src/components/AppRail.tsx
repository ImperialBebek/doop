import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import type { CanvasMeta, WorkspaceSummary } from '../../shared/types'
import type { FolderSummary } from '../../shared/folders'
import { api } from '../lib/api'
import { authClient } from '../lib/auth'
import { navigate } from '../lib/navigate'
import type { HomeScope } from '../../shared/homeScope'
import { useRailDrawer } from '../lib/railDrawer'
import { timeAgo } from '../lib/time'
import { openCanvasTab } from '../lib/desktop'
import { useT } from '../lib/i18n'
import { MOBILE_QUERY } from '../hooks/use-mobile'
import { cn } from '@/lib/utils'
import { AgentTile } from './AgentIcon'
import { AccountMenu } from './DashShell'
import { offersUpgrade, useMe } from '../lib/me'
import { openUpgrade } from '../lib/upgrade'
import { offersFeedback, openFeedback } from '../lib/feedback'
import { CanvasSearchModal } from './CanvasSearchModal'
import { ConnectModal } from './ConnectModal'
import { NativeAppCard } from './NativeAppPromo'
import { DashNavItem, DashSection, DashSidebar, DashSidebarBrand } from './ui/dash'
import { Dot } from './ui/dot'
import { IconButton } from './ui/icon-button'
import { Button } from './ui/button'
import { Sheet, SheetContent, SheetTitle } from './ui/sheet'
import { pressedKey } from '../lib/keys'
import {
  BlocksIcon,
  BuildingIcon,
  CirclePlusIcon,
  CreditCardIcon,
  FolderIcon,
  FolderPlusIcon,
  GearIcon,
  GridIcon,
  GroupIcon,
  LockIcon,
  PanelCollapseIcon,
  PanelExpandIcon,
  SearchIcon,
  TextIcon,
  BotIcon,
  BookOpenIcon,
  UserIcon,
  UsersIcon,
  WebIcon,
  WorkflowIcon,
  MegaphoneIcon,
  RocketIcon,
} from './ui/icons'

/** which row is lit: a home scope, a workspace or folder, or one of the other pages */
export type RailActive = HomeScope | 'automations' | 'integrations' | 'community' | null

/** The workspace a scope is in, and the folder, when it names one. */
export function scopeParts(scope: RailActive): { workspaceId?: string; folderId?: string } {
  if (!scope?.startsWith('ws:')) return {}
  const [workspaceId, folderId] = scope.slice(3).split('/')
  return { workspaceId, ...(folderId ? { folderId } : {}) }
}

/** the Workspace page's panes, in the order the rail lists them */
export type WorkspacePane = 'members' | 'groups' | 'fonts' | 'agents' | 'libraries' | 'billing' | 'general'

const WORKSPACE_PANES: readonly WorkspacePane[] = [
  'members',
  'groups',
  'fonts',
  'agents',
  'libraries',
  'billing',
  'general',
]

/** the panes a workspace role may open: groups, billing and settings are for its owner and admins */
export function workspacePanesFor(role: WorkspaceSummary['role'] | undefined): WorkspacePane[] {
  return WORKSPACE_PANES.filter((p) => role !== 'member' || (p !== 'billing' && p !== 'general' && p !== 'groups'))
}

/* the open workspace's folders the last rail drew: a remount starts from them */
const lastFolders = new Map<string, FolderSummary[]>()

/** an agent that worked this recently is treated as still at the desk */
const LIVE_WINDOW = 5 * 60 * 1000
const RAIL_STORAGE_KEY = 'doop-rail'

type RailLists = { canvases: CanvasMeta[]; workspaces: WorkspaceSummary[] }

/* Keep lists across rail remounts to avoid flashing an empty navigation panel. */
let lastLists: RailLists | null = null

function readRailOpen(): boolean {
  try {
    return localStorage.getItem(RAIL_STORAGE_KEY) !== 'narrow'
  } catch {
    return true
  }
}

export function AppRail({
  active,
  canvases,
  workspaces,
  folders,
  onScope,
  onCreateWorkspace,
  workspacePane,
  onWorkspacePane,
  searchShortcut = true,
  children,
}: {
  active: RailActive
  /** the lists the rail reads agents and the search palette from: fetched here when a page passes none
   *  (undefined); null while the page is still loading its own, which shows the last lists drawn */
  canvases?: CanvasMeta[] | null
  workspaces?: WorkspaceSummary[] | null
  /** the open workspace's folders, when the page has them (Home); fetched here otherwise */
  folders?: FolderSummary[] | null
  /** Home filters in place; any other page goes home with the scope in the URL */
  onScope?: (scope: HomeScope) => void
  onCreateWorkspace?: () => void
  /** the pane the Workspace page shows; unset elsewhere, where the workspace's canvases are in view */
  workspacePane?: WorkspacePane
  /** the Workspace page switches panes in place; any other page goes to it */
  onWorkspacePane?: (pane: WorkspacePane) => void
  /** off on a page whose own search owns ⌘K (the community gallery) */
  searchShortcut?: boolean
  children?: ReactNode
}) {
  const t = useT()
  const { feedback, upgrade } = useRailOffers()
  const [own, setOwn] = useState<RailLists | null>(() => lastLists)
  const needsOwn = canvases === undefined || workspaces === undefined
  useEffect(() => {
    if (!needsOwn) return
    Promise.all([api.listCanvases(), api.listWorkspaces()])
      .then(([c, w]) => setOwn({ canvases: c, workspaces: w.workspaces }))
      .catch(console.error)
  }, [needsOwn])
  const list = useMemo(() => canvases ?? own?.canvases ?? [], [canvases, own])
  const spaces = useMemo(() => workspaces ?? own?.workspaces ?? [], [workspaces, own])
  /* only real lists are kept: a page still loading passes null, never an empty stand-in */
  useEffect(() => {
    if ((canvases ?? own?.canvases) && (workspaces ?? own?.workspaces))
      lastLists = { canvases: list, workspaces: spaces }
  }, [canvases, workspaces, own, list, spaces])

  const [open, setOpen] = useState(readRailOpen)
  const drawer = useRailDrawer((s) => s.open)
  const setDrawer = useRailDrawer((s) => s.setOpen)
  const setMounted = useRailDrawer((s) => s.setMounted)
  /* tells DashHeader a rail is here to open; before paint, so the phone's
     brand row does not pop in a frame after the rest of the header */
  useLayoutEffect(() => {
    setMounted(true)
    return () => setMounted(false)
  }, [setMounted])
  /* widening past md hides the drawer panel but not its backdrop, so the
     drawer closes the moment the desktop rail takes over */
  useEffect(() => {
    const phone = window.matchMedia(MOBILE_QUERY)
    function onChange(e: MediaQueryListEvent) {
      if (!e.matches) setDrawer(false)
    }
    phone.addEventListener('change', onChange)
    return () => phone.removeEventListener('change', onChange)
  }, [setDrawer])
  const [searching, setSearching] = useState(false)
  const [connecting, setConnecting] = useState(false)
  /* a clock the render can read: an agent that just worked shows as live */
  const [now, setNow] = useState(0)
  useEffect(() => {
    const start = window.setTimeout(() => setNow(Date.now()), 0)
    const tick = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      window.clearTimeout(start)
      window.clearInterval(tick)
    }
  }, [])

  /* ⌘K opens the search palette from anywhere in the shell */
  useEffect(() => {
    if (!searchShortcut) return
    function onKey(e: KeyboardEvent) {
      if (pressedKey(e) === 'k' && (e.metaKey || e.ctrlKey) && !e.altKey) {
        e.preventDefault()
        setSearching(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [searchShortcut])

  /* the fade belongs to the collapse toggle, not to arriving on a page */
  const [toggled, setToggled] = useState(false)

  function setRail(next: boolean) {
    setOpen(next)
    setToggled(true)
    try {
      localStorage.setItem(RAIL_STORAGE_KEY, next ? 'wide' : 'narrow')
    } catch {
      /* private mode: the choice lives for this page only */
    }
  }

  /* every row that leads somewhere also puts the phone drawer away */
  function go(path: string) {
    setDrawer(false)
    navigate(path)
  }

  function scope(next: HomeScope) {
    setDrawer(false)
    if (onScope) onScope(next)
    else navigate(next === 'all' ? '/' : `/?scope=${encodeURIComponent(next)}`)
  }

  function createWorkspace() {
    setDrawer(false)
    if (onCreateWorkspace) onCreateWorkspace()
    else navigate('/?workspace=new')
  }

  function openPane(workspaceId: string, pane: WorkspacePane) {
    setDrawer(false)
    if (onWorkspacePane) onWorkspacePane(pane)
    else navigate(`/w/${workspaceId}?pane=${pane}`)
  }

  /* the workspace in view, which opens its rows under its own */
  const { workspaceId: openWorkspace = null, folderId: activeFolder } = scopeParts(active)
  const [fetchedFolders, setFetchedFolders] = useState<FolderSummary[] | null>(() =>
    openWorkspace ? (lastFolders.get(openWorkspace) ?? null) : null,
  )
  useEffect(() => {
    if (folders !== undefined || !openWorkspace) return
    let live = true
    api
      .listFolders(openWorkspace)
      .then((res) => {
        lastFolders.set(openWorkspace, res.folders)
        if (live) setFetchedFolders(res.folders)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [folders, openWorkspace])
  const openFolders = useMemo(() => folders ?? fetchedFolders ?? [], [folders, fetchedFolders])
  useEffect(() => {
    if (openWorkspace && folders) lastFolders.set(openWorkspace, folders)
  }, [openWorkspace, folders])
  /* the top-level folder the folder in view sits under, lit in the rail */
  const activeTop = useMemo(() => {
    let folder = openFolders.find((f) => f.id === activeFolder)
    for (let hops = 0; folder?.parentId && hops < 12; hops++) {
      const parent = folder.parentId
      folder = openFolders.find((f) => f.id === parent)
    }
    return folder?.id
  }, [openFolders, activeFolder])

  const paneRows = {
    members: { label: t('rail.workspacePeople'), icon: <UsersIcon size="rail" /> },
    groups: { label: t('rail.workspaceGroups'), icon: <GroupIcon size="rail" /> },
    fonts: { label: t('rail.workspaceFonts'), icon: <TextIcon size="rail" /> },
    agents: { label: t('rail.workspaceAgents'), icon: <BotIcon size="rail" /> },
    libraries: { label: t('rail.workspaceLibraries'), icon: <BookOpenIcon size="rail" /> },
    billing: { label: t('rail.workspaceBilling'), icon: <CreditCardIcon size="rail" /> },
    general: { label: t('rail.workspaceSettings'), icon: <GearIcon size="rail" /> },
  } satisfies Record<WorkspacePane, { label: string; icon: ReactNode }>

  function openSearch() {
    setDrawer(false)
    setSearching(true)
  }

  function connect() {
    setDrawer(false)
    setConnecting(true)
  }

  function openCanvas(c: CanvasMeta) {
    if (!openCanvasTab(c.id, c.name)) navigate(`/c/${c.id}`)
  }

  /* every agent that has worked on these canvases, aggregated across them */
  const agents = useMemo(() => {
    const map = new Map<string, { name: string; lastAt: number; canvases: number }>()
    for (const c of list) {
      for (const a of c.agents ?? []) {
        const e = map.get(a.name)
        if (e) {
          e.canvases += 1
          e.lastAt = Math.max(e.lastAt, a.lastAt ?? 0)
        } else map.set(a.name, { name: a.name, lastAt: a.lastAt ?? 0, canvases: 1 })
      }
    }
    return [...map.values()].sort((x, y) => y.lastAt - x.lastAt).slice(0, 5)
  }, [list])

  const modals = (
    <>
      {connecting && <ConnectModal onClose={() => setConnecting(false)} />}
      {searching && (
        <CanvasSearchModal
          canvases={list}
          onClose={() => setSearching(false)}
          onOpen={(c) => {
            setSearching(false)
            openCanvas(c)
          }}
        />
      )}
    </>
  )

  const narrow = (
    <div
      key="narrow"
      data-icon-motion
      className={cn(
        'flex min-h-full w-full flex-col items-center',
        toggled && 'animate-[fade-in_0.25s_ease] motion-reduce:animate-none',
      )}
    >
      <DashSidebarBrand onHome={() => go('/')} />
      <IconButton aria-label={t('rail.showSidebar')} onClick={() => setRail(true)}>
        <PanelExpandIcon width={15} height={15} />
      </IconButton>
      <IconButton aria-label={t('rail.searchCanvasesShortcut')} onClick={openSearch}>
        <SearchIcon width={15} height={15} />
      </IconButton>
      <Rule />
      <IconButton aria-label={t('rail.allCanvases')} on={active === 'all'} onClick={() => scope('all')}>
        <GridIcon size="rail" />
      </IconButton>
      <IconButton aria-label={t('rail.ownedByMe')} on={active === 'mine'} onClick={() => scope('mine')}>
        <UserIcon size="rail" />
      </IconButton>
      <IconButton aria-label={t('rail.sharedWithMe')} on={active === 'shared'} onClick={() => scope('shared')}>
        <UsersIcon size="rail" />
      </IconButton>
      <Rule />
      {spaces.map((w) => (
        <div key={w.id} className="contents">
          <IconButton
            aria-label={w.name}
            on={openWorkspace === w.id && !workspacePane}
            onClick={() => scope(`ws:${w.id}`)}
          >
            <BuildingIcon size="rail" />
          </IconButton>
          {openWorkspace === w.id &&
            workspacePanesFor(w.role).map((p) => (
              <IconButton
                key={p}
                aria-label={`${w.name}: ${paneRows[p].label}`}
                on={workspacePane === p}
                onClick={() => openPane(w.id, p)}
              >
                {paneRows[p].icon}
              </IconButton>
            ))}
        </div>
      ))}
      <IconButton aria-label={t('rail.newWorkspace')} onClick={createWorkspace}>
        <FolderPlusIcon size="rail" />
      </IconButton>
      <Rule />
      <IconButton aria-label={t('rail.community')} on={active === 'community'} onClick={() => go('/community')}>
        <WebIcon size="rail" />
      </IconButton>
      <IconButton aria-label={t('rail.automations')} on={active === 'automations'} onClick={() => go('/automations')}>
        <WorkflowIcon size="rail" />
      </IconButton>
      <IconButton
        aria-label={t('rail.integrations')}
        on={active === 'integrations'}
        onClick={() => go('/integrations')}
      >
        <BlocksIcon size="rail" />
      </IconButton>
      <Rule />
      {agents.map((a) => (
        <span key={a.name} className="grid size-8 place-items-center" title={a.name}>
          <AgentTile name={a.name} />
        </span>
      ))}
      <IconButton aria-label={t('rail.connectAgent')} onClick={connect}>
        <CirclePlusIcon size="rail" />
      </IconButton>
      {children ? (
        <>
          <Rule />
          {/* the page's own group, as glyphs: labels stay for screen readers */}
          <div data-rail="narrow" className="flex w-full flex-col items-center gap-0.5">
            {children}
          </div>
        </>
      ) : null}
      <div className="mt-auto flex flex-col items-center gap-2 pt-4">
        {feedback && (
          <IconButton aria-label={t('shell.sendFeedback')} title={t('shell.sendFeedback')} onClick={feedback}>
            <MegaphoneIcon size="rail" />
          </IconButton>
        )}
        {upgrade && (
          <IconButton aria-label={t('plans.upgradeToPro')} title={t('plans.upgradeToPro')} onClick={upgrade}>
            <RocketIcon size="rail" className="text-brand" />
          </IconButton>
        )}
        <AccountMenu face side="top" align="start" />
      </div>
    </div>
  )

  /* the full rail; in the phone drawer the hide control closes the drawer
     instead of narrowing the rail */
  const wide = (inDrawer: boolean) => (
    <div
      key="wide"
      data-icon-motion
      className={cn(
        'flex min-h-full w-full flex-col',
        toggled && 'animate-[fade-in_0.25s_ease] motion-reduce:animate-none',
      )}
    >
      <DashSidebarBrand onHome={() => go('/')}>
        <span className="ml-auto flex items-center gap-2.5 text-ink-soft">
          <IconButton size="sm" aria-label={t('rail.searchCanvasesShortcut')} onClick={openSearch}>
            <SearchIcon width={15} height={15} />
          </IconButton>
          <IconButton
            size="sm"
            aria-label={t('rail.hideSidebar')}
            onClick={() => (inDrawer ? setDrawer(false) : setRail(false))}
          >
            <PanelCollapseIcon width={15} height={15} />
          </IconButton>
        </span>
      </DashSidebarBrand>

      <nav className="flex flex-col gap-0.5">
        <DashNavItem
          density="rail"
          icon={<GridIcon size="rail" />}
          active={active === 'all'}
          onClick={() => scope('all')}
        >
          {t('rail.allCanvases')}
        </DashNavItem>
        <DashNavItem
          density="rail"
          icon={<UserIcon size="rail" />}
          active={active === 'mine'}
          onClick={() => scope('mine')}
        >
          {t('rail.ownedByMe')}
        </DashNavItem>
        <DashNavItem
          density="rail"
          icon={<UsersIcon size="rail" />}
          active={active === 'shared'}
          onClick={() => scope('shared')}
        >
          {t('rail.sharedWithMe')}
        </DashNavItem>
      </nav>

      <DashSection id="workspaces" label={t('rail.workspaces')}>
        <nav className="flex flex-col gap-0.5">
          {spaces.map((w) => (
            <div key={w.id} className="contents">
              <DashNavItem
                density="rail"
                icon={<BuildingIcon size="rail" />}
                count={
                  w.active ? undefined : (
                    <span className="inline-flex items-center gap-1" title={t('rail.noPlanYet')}>
                      <LockIcon width={12} height={12} aria-hidden />
                    </span>
                  )
                }
                active={active === `ws:${w.id}` && openWorkspace !== w.id}
                className={cn(openWorkspace === w.id && 'text-ink')}
                aria-expanded={openWorkspace === w.id}
                onClick={() => scope(`ws:${w.id}`)}
              >
                {w.name}
              </DashNavItem>
              {openWorkspace === w.id && (
                <div role="group" aria-label={w.name} className="flex flex-col gap-0.5 pl-[18px]">
                  <DashNavItem
                    density="rail"
                    icon={<GridIcon size="rail" />}
                    active={!workspacePane && !activeFolder}
                    onClick={() => scope(`ws:${w.id}`)}
                  >
                    {t('rail.workspaceCanvases')}
                  </DashNavItem>
                  {openFolders
                    .filter((f) => !f.parentId)
                    .map((f) => (
                      <DashNavItem
                        key={f.id}
                        density="rail"
                        icon={<FolderIcon size="rail" />}
                        active={!workspacePane && activeTop === f.id}
                        trailing={
                          f.access === 'none' ? (
                            <LockIcon width={12} height={12} className="text-ink-faint" aria-hidden />
                          ) : undefined
                        }
                        onClick={() => scope(`ws:${w.id}/${f.id}`)}
                      >
                        {f.name}
                      </DashNavItem>
                    ))}
                  {workspacePanesFor(w.role).map((p) => (
                    <DashNavItem
                      key={p}
                      density="rail"
                      icon={paneRows[p].icon}
                      active={workspacePane === p}
                      onClick={() => openPane(w.id, p)}
                    >
                      {paneRows[p].label}
                    </DashNavItem>
                  ))}
                </div>
              )}
            </div>
          ))}
          <DashNavItem density="rail" icon={<FolderPlusIcon size="rail" />} onClick={createWorkspace}>
            {spaces.length ? t('rail.newWorkspace') : t('rail.createWorkspace')}
          </DashNavItem>
        </nav>
      </DashSection>

      <DashSection id="explore" label={t('rail.explore')}>
        <nav className="flex flex-col gap-0.5">
          <DashNavItem
            density="rail"
            icon={<WebIcon size="rail" />}
            active={active === 'community'}
            onClick={() => go('/community')}
          >
            {t('rail.community')}
          </DashNavItem>
        </nav>
      </DashSection>

      <DashSection id="resources" label={t('rail.resources')}>
        <nav className="flex flex-col gap-0.5">
          <DashNavItem
            density="rail"
            icon={<WorkflowIcon size="rail" />}
            active={active === 'automations'}
            onClick={() => go('/automations')}
          >
            {t('rail.automations')}
          </DashNavItem>
          <DashNavItem
            density="rail"
            icon={<BlocksIcon size="rail" />}
            active={active === 'integrations'}
            onClick={() => go('/integrations')}
          >
            {t('rail.integrations')}
          </DashNavItem>
        </nav>
      </DashSection>

      {/* a page's own group keeps the drawer's contract: a pick puts it away */}
      <div
        className="contents"
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest('button, a')) setDrawer(false)
        }}
      >
        {children}
      </div>

      <DashSection id="agents" label={t('rail.agents')}>
        <div className="flex flex-col gap-0.5">
          {agents.map((a) => (
            <DashNavItem
              key={a.name}
              as="div"
              density="rail"
              title={t('rail.agentCanvases', { count: a.canvases })}
              icon={<AgentTile name={a.name} />}
              trailing={
                a.lastAt > 0 && now - a.lastAt < LIVE_WINDOW ? (
                  <Dot size="sm" className="bg-success" title={t('rail.workingNow')} />
                ) : (
                  <span className="text-caption text-ink-faint">{a.lastAt > 0 ? timeAgo(a.lastAt) : ''}</span>
                )
              }
            >
              {a.name}
            </DashNavItem>
          ))}
          <DashNavItem
            density="rail"
            icon={
              <span className="grid size-[18px] flex-none place-items-center">
                <CirclePlusIcon size="rail" />
              </span>
            }
            onClick={connect}
          >
            {t('rail.connectAgent')}
          </DashNavItem>
        </div>
      </DashSection>

      <RailFooter inDrawer={inDrawer} />
    </div>
  )

  return (
    <>
      {/* one aside whose width glides between the two sizes; the layout's
          column follows it (railLayout), and each state fades in over it */}
      <DashSidebar
        variant="rail"
        className={cn(
          'transition-[width] duration-normal ease-out-quad motion-reduce:transition-none',
          !open && 'px-2 md:w-14',
        )}
      >
        {open ? wide(false) : narrow}
      </DashSidebar>
      {/* on a phone the rail is a drawer over the page, opened from the header */}
      <Sheet open={drawer} onOpenChange={setDrawer}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className="w-[280px] max-w-[85vw] gap-0 overflow-y-auto bg-sub px-3 pb-3 pt-3.5 text-ink md:hidden"
        >
          <SheetTitle className="sr-only">{t('rail.navigation')}</SheetTitle>
          {wide(true)}
        </SheetContent>
      </Sheet>
      {modals}
    </>
  )
}

/* feedback and the way to Pro, each null when this account is not offered
   it; both put the phone drawer away before their modal opens */
function useRailOffers() {
  const { data: session } = authClient.useSession()
  const me = useMe(session?.user.id)
  const setDrawer = useRailDrawer((s) => s.setOpen)
  return {
    feedback: offersFeedback(me)
      ? () => {
          setDrawer(false)
          openFeedback()
        }
      : null,
    upgrade: offersUpgrade(me)
      ? () => {
          setDrawer(false)
          openUpgrade({ source: 'rail' })
        }
      : null,
  }
}

export function RailFooter({ inDrawer = false }: { inDrawer?: boolean }) {
  const t = useT()
  const { feedback, upgrade } = useRailOffers()
  return (
    <div className="mt-auto flex flex-col pt-4">
      {/* the desktop app, on a computer's browser only; the phone drawer
          leaves it to the App Store sheet */}
      {!inDrawer && <NativeAppCard className="mb-3" />}
      {feedback && (
        <DashNavItem density="rail" className="mb-3" icon={<MegaphoneIcon size="rail" />} onClick={feedback}>
          {t('shell.feedback')}
        </DashNavItem>
      )}
      {/* the one way to Pro that is always in view: people looked for it
          and found only "Create workspace" */}
      {upgrade && (
        <Button size="bar" className="mb-3 w-full justify-center" onClick={upgrade}>
          <RocketIcon size="rail" className="text-brand" /> {t('plans.upgradeToPro')}
        </Button>
      )}
      <AccountMenu named side="top" align="start" />
    </div>
  )
}

/** the DashLayout column spec that lets the rail set its own width */
export const railLayout = 'md:grid-cols-[auto_1fr]'

function Rule() {
  return <div className="my-2 h-px w-6 bg-line" />
}
