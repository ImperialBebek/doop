import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { folderRoleAllows } from '../../shared/folders'
import { isHomeScope } from '../../shared/homeScope'
import type { CanvasMeta } from '../../shared/types'
import { AppRail, railLayout, scopeParts } from '../components/AppRail'
import { folderPath } from '../components/FolderModals'
import { CanvasGrid } from '../components/home/CanvasGrid'
import { CanvasRows } from '../components/home/CanvasRows'
import { FolderTiles } from '../components/home/FolderTiles'
import { HomeDialogs } from '../components/home/HomeDialogs'
import { HomeListHeader, type HomeView } from '../components/home/HomeListHeader'
import { canvasesInView, type Sort } from '../components/home/homeView'
import { useCanvasActions } from '../components/home/useCanvasActions'
import { useHomeDialogs } from '../components/home/useHomeDialogs'
import { useHomeLists } from '../components/home/useHomeLists'
import { useNewCanvas } from '../components/home/useNewCanvas'
import { HomeHero } from '../components/HomeHero'
import { LoadFailed } from '../components/LoadFailed'
import { IosAppPrompt } from '../components/NativeAppPromo'
import { StarCard } from '../components/StarCard'
import { Button } from '../components/ui/button'
import { Callout } from '../components/ui/callout'
import { DashContent, DashHeader, DashLayout, DashMain } from '../components/ui/dash'
import { EmptyState } from '../components/ui/empty-state'
import { PlusIcon, UploadIcon } from '../components/ui/icons'
import { Toast } from '../components/ui/toast'
import { useOnboardingAsk } from '../hooks/use-onboarding'
import { useUrlParam } from '../hooks/use-url-param'
import { api, errorMessage } from '../lib/api'
import { authClient } from '../lib/auth'
import { useT } from '../lib/i18n'
import { pressedKey } from '../lib/keys'
import { navigate } from '../lib/navigate'
import { justRead, routeQuery } from '../lib/queries'

export function Home() {
  const [scope, setScope] = useUrlParam('scope', { defaultValue: 'all', validate: isHomeScope })
  const { workspaceId: scopedWorkspace, folderId: scopedFolder } = scopeParts(scope)
  const [sort, setSort] = useState<Sort>('updated')
  const [view, setView] = useState<HomeView>('grid')
  const [toast, setToast] = useState<string | null>(null)
  /* the rail's "Ask Doop" and ⌘/ hand the keyboard to the composer */
  const [composerFocusAt, setComposerFocusAt] = useState(0)
  const { data: session } = authClient.useSession()
  const onboarding = useOnboardingAsk(session?.user.id)
  const t = useT()

  const lists = useHomeLists(scopedWorkspace)
  const canvases = lists.canvases.data
  const workspaces = lists.workspaces.data?.workspaces ?? []
  const folderList = lists.folders.data?.folders
  const currentWorkspace = scopedWorkspace ? workspaces.find((w) => w.id === scopedWorkspace) : undefined
  const currentFolder = scopedFolder ? folderList?.find((f) => f.id === scopedFolder) : undefined
  const path = folderList && scopedFolder ? folderPath(folderList, scopedFolder) : []

  const dialogs = useHomeDialogs()
  const { show } = dialogs
  const { starting, createCanvas, promptCanvas, importInto } = useNewCanvas({
    workspaceId: scopedWorkspace,
    folderId: currentFolder && folderRoleAllows(currentFolder.role, 'edit') ? currentFolder.id : undefined,
    show,
    showToast,
  })
  const actionsOf = useCanvasActions({ workspaces, show, showToast })
  const claim = useMutation({
    mutationFn: (canvas: CanvasMeta) => api.claimCanvas(canvas.id),
    onError: (error) => showToast(errorMessage(error, t('home.claimFailed'))),
  })

  function showToast(message: string) {
    setToast(message)
    window.setTimeout(() => setToast(null), 2400)
  }

  /* ⌘/ hands the keyboard to the composer; ⌘K opens the rail's search */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (pressedKey(e) === '/' && (e.metaKey || e.ctrlKey) && !e.altKey) {
        e.preventDefault()
        setComposerFocusAt(Date.now())
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /* its settings are one rail row away: have them ready to draw */
  const queries = useQueryClient()
  const currentWorkspaceId = currentWorkspace?.id
  useEffect(() => {
    if (currentWorkspaceId)
      void queries.prefetchQuery(routeQuery('GET /api/workspaces/:id', { id: currentWorkspaceId }))
  }, [queries, currentWorkspaceId])

  /* a link to what is gone falls back to what is there. Back must not reopen a vanished folder. */
  const workspaceGone = !!scopedWorkspace && !currentWorkspace && justRead(lists.workspaces)
  const folderGone = !!scopedFolder && !currentFolder && justRead(lists.folders)
  useEffect(() => {
    if (workspaceGone) setScope('all', { replace: true })
    else if (folderGone) setScope(`ws:${scopedWorkspace}`, { replace: true })
  }, [workspaceGone, folderGone, scopedWorkspace, setScope])

  const visible = useMemo(
    () => canvasesInView(canvases ?? [], scope, folderList, sort),
    [canvases, scope, sort, folderList],
  )
  /* the folders shown above the canvases: the workspace's top-level ones, or the one in view's own */
  const shownFolders = scopedWorkspace ? (folderList ?? []).filter((f) => f.parentId === scopedFolder) : []

  return (
    <DashLayout className={railLayout}>
      <AppRail active={scope} onScope={setScope} onCreateWorkspace={() => show({ createWorkspace: true })} />
      <DashMain className="[background:var(--paper)]">
        <DashHeader variant="bare">
          <span className="flex-1" />
          <Button variant="default" size="bar" disabled={starting} onClick={() => show({ import: true })}>
            <UploadIcon width={15} height={15} className="text-ink-soft" /> {t('home.import')}
          </Button>
          <Button variant="primary" size="bar" onClick={createCanvas}>
            <PlusIcon width={15} height={15} strokeWidth={1.75} />
            <span className="max-md:hidden">{t('home.newCanvas')}</span>
            <span className="hidden max-md:inline">{t('home.newShort')}</span>
          </Button>
        </DashHeader>

        <DashContent className="px-0 pt-0 md:px-0 md:pt-0">
          <HomeHero
            firstName={session?.user.name?.split(' ')[0]}
            busy={starting}
            focusAt={composerFocusAt}
            skillScope={scopedWorkspace ? { workspaceId: scopedWorkspace } : { personal: true }}
            actions={{
              onPrompt: promptCanvas,
              onImport: () => show({ import: true }),
              onConnectAgents: () => show({ connect: true }),
              onAutomations: () => navigate('/automations'),
              onIntegrations: () => navigate('/integrations'),
              onCommunity: () => navigate('/community'),
            }}
          />

          <div className="px-4 pt-8 md:px-8 md:pt-10">
            {currentWorkspace && !currentWorkspace.active && (
              <Callout className="mb-5 flex max-w-[760px] flex-col gap-2 sm:flex-row sm:items-center">
                <span className="flex-1">
                  <b>{t('home.noPlanTitle', { name: currentWorkspace.name })}</b>{' '}
                  {currentWorkspace.role !== 'owner' ? t('home.noPlanAskOwner') : t('home.noPlanChoose')}
                </span>
                {currentWorkspace.role === 'owner' && (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => show({ upgrade: { workspaceId: currentWorkspace.id } })}
                  >
                    {t('home.choosePlan')}
                  </Button>
                )}
              </Callout>
            )}

            <HomeListHeader
              workspace={currentWorkspace}
              folder={currentFolder}
              folderPath={path}
              setScope={setScope}
              sort={sort}
              setSort={setSort}
              view={view}
              setView={setView}
              show={show}
            />

            <LoadFailed
              queries={[lists.canvases, lists.workspaces, lists.folders]}
              fallback={t('home.loadFailed')}
              className="mt-4"
            />

            {shownFolders.length > 0 && (
              <FolderTiles
                folders={shownFolders}
                onOpen={(folder) => setScope(`ws:${folder.workspaceId}/${folder.id}`)}
              />
            )}

            {lists.canvases.isLoadingError ? null : canvases?.length === 0 ? (
              <EmptyState
                className="mt-5"
                title={t('home.emptyTitle')}
                description={t('home.emptyDescription')}
                action={
                  <Button variant="primary" onClick={createCanvas}>
                    {t('home.createCanvas')}
                  </Button>
                }
              />
            ) : canvases && visible.length === 0 ? (
              shownFolders.length ? null : (
                <p className="mt-7 text-copy text-ink-soft">
                  {currentFolder ? t('folders.emptyFolder') : t('home.nothingHere')}
                </p>
              )
            ) : view === 'grid' ? (
              <CanvasGrid
                canvases={visible}
                loading={!canvases}
                actionsOf={actionsOf}
                workspaceName={(canvas) =>
                  scopedWorkspace ? undefined : workspaces.find((w) => w.id === canvas.workspaceId)?.name
                }
                onClaim={claim.mutate}
                onCreate={createCanvas}
              />
            ) : (
              <CanvasRows canvases={visible} actionsOf={actionsOf} />
            )}
          </div>
        </DashContent>
      </DashMain>
      {onboarding.survey}
      <HomeDialogs
        dialogs={dialogs}
        workspaces={workspaces}
        scope={scope}
        setScope={setScope}
        workspace={currentWorkspace}
        folderPath={path}
        onImport={importInto}
        showToast={showToast}
      />
      {toast && <Toast>{toast}</Toast>}
      <IosAppPrompt held={onboarding.pending || !!onboarding.survey} />
      <StarCard held={onboarding.pending || !!onboarding.survey} />
    </DashLayout>
  )
}
