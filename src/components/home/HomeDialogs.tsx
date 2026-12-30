import type { FolderSummary } from '../../../shared/folders'
import type { HomeScope } from '../../../shared/homeScope'
import type { WorkspaceSummary } from '../../../shared/types'
import { api, errorMessage } from '../../lib/api'
import { closeTab, renameTab } from '../../lib/desktop'
import { useT } from '../../lib/i18n'
import { posthog } from '../../lib/posthog'
import { scopeParts } from '../AppRail'
import { ConnectModal } from '../ConnectModal'
import { FolderNameModal, FolderShareModal, MoveToFolderModal } from '../FolderModals'
import { SourcePicker } from '../ImportSources'
import { importSources } from '../importSourceList'
import { ShareModal } from '../ShareModal'
import { ConfirmDialog } from '../ui/alert-dialog'
import { Modal } from '../ui/modal'
import { CreateWorkspaceModal, MoveCanvasModal, UpgradeModal } from '../WorkspaceModals'
import { RenameCanvasModal } from './RenameCanvasModal'
import type { HomeDialogsState } from './useHomeDialogs'
import type { HomeLists } from './useHomeLists'

/** Every dialog Home can open (useHomeDialogs says which are). */
export function HomeDialogs({
  dialogs: { open, show, changeShared },
  lists: { workspaces, reload, loadFolders, keepFolder, addWorkspace, nameCanvas },
  scope,
  setScope,
  workspace: currentWorkspace,
  folderPath: path,
  onImport,
  showToast,
}: {
  dialogs: HomeDialogsState
  lists: HomeLists
  scope: HomeScope
  setScope: (scope: HomeScope, options?: { replace?: boolean }) => void
  /** the workspace in view */
  workspace: WorkspaceSummary | undefined
  /** the folder in view, below the ones it is in */
  folderPath: FolderSummary[]
  onImport: (source: string) => void
  showToast: (message: string) => void
}) {
  const t = useT()
  const { moveToFolder, nameFolder } = open
  const moveWorkspace = moveToFolder ? workspaces.find((w) => w.id === moveToFolder.workspaceId) : undefined

  async function removeFolder(folder: FolderSummary) {
    try {
      await api.deleteFolder(folder.workspaceId, folder.id)
      posthog.capture('folder_deleted')
      showToast(t('folders.deleted'))
      if (scopeParts(scope).folderId === folder.id)
        setScope(folder.parentId ? `ws:${folder.workspaceId}/${folder.parentId}` : `ws:${folder.workspaceId}`, {
          replace: true,
        })
      loadFolders(folder.workspaceId)
    } catch (error) {
      showToast(errorMessage(error, t('folders.deleteFailed')))
    }
  }

  async function removeCanvas(id: string) {
    try {
      await api.deleteCanvas(id)
      posthog.capture('canvas_deleted')
      /* a deleted canvas has no tab to come back to (desktop shell) */
      closeTab(id, location.pathname)
    } catch (error) {
      console.error(error)
      showToast(t('home.deleteFailed'))
    }
    reload()
  }

  return (
    <>
      {open.connect && <ConnectModal onClose={() => show({ connect: false })} />}
      {open.import && (
        <Modal size="lg" showClose onClose={() => show({ import: false })}>
          <SourcePicker sources={importSources()} onPick={onImport} />
        </Modal>
      )}
      {open.share && (
        <ShareModal
          key={open.share.id}
          canvas={open.share}
          onChange={changeShared}
          onClose={() => show({ share: null })}
          onCopied={() => {
            show({ share: null })
            showToast(t('home.linkCopied'))
          }}
        />
      )}
      {open.createWorkspace && (
        <CreateWorkspaceModal
          onClose={() => show({ createWorkspace: false })}
          onCreated={(ws) => {
            show({ createWorkspace: false })
            addWorkspace(ws)
            setScope(`ws:${ws.id}`)
            /* a workspace that cannot grow yet goes straight to the plan picker */
            if (!ws.active)
              show({ upgrade: { workspaceId: ws.id, reason: t('home.reasonWorkspaceReady', { name: ws.name }) } })
          }}
        />
      )}
      {open.upgrade && (
        <UpgradeModal
          workspaceId={open.upgrade.workspaceId}
          reason={open.upgrade.reason}
          onClose={() => {
            show({ upgrade: null })
            reload()
          }}
        />
      )}
      {open.rename && (
        <RenameCanvasModal
          key={open.rename.id}
          canvas={open.rename}
          onClose={() => show({ rename: null })}
          onRenamed={(id, name) => {
            show({ rename: null })
            nameCanvas(id, name)
            renameTab(id, name)
          }}
        />
      )}
      {open.move && (
        <MoveCanvasModal
          canvas={open.move}
          workspaces={workspaces}
          onClose={() => show({ move: null })}
          onMoved={(workspaceId) => {
            show({ move: null })
            showToast(
              workspaceId
                ? t('home.movedTo', {
                    name: workspaces.find((w) => w.id === workspaceId)?.name ?? t('home.movedToFallback'),
                  })
                : t('home.movedToPersonal'),
            )
            reload()
          }}
          onPaywall={(workspaceId) => {
            show({ move: null, upgrade: { workspaceId, reason: t('home.reasonMoveCanvas') } })
          }}
        />
      )}
      {nameFolder && currentWorkspace && (
        <FolderNameModal
          workspaceId={currentWorkspace.id}
          parent={nameFolder.parent}
          folder={nameFolder.folder}
          onClose={() => show({ nameFolder: null })}
          onSaved={(folder) => {
            show({ nameFolder: null })
            /* in the list before the view opens it: a folder the list does not know drops the view */
            keepFolder(folder)
            loadFolders(folder.workspaceId)
            if (!nameFolder.folder) setScope(`ws:${folder.workspaceId}/${folder.id}`)
          }}
        />
      )}
      {open.shareFolder && currentWorkspace && (
        <FolderShareModal
          key={open.shareFolder.id}
          workspace={currentWorkspace}
          folder={open.shareFolder}
          parent={open.shareFolder.parentId ? path[0] : undefined}
          onClose={() => show({ shareFolder: null })}
          onChanged={() => loadFolders(currentWorkspace.id)}
        />
      )}
      {moveToFolder && moveWorkspace && (
        <MoveToFolderModal
          canvas={moveToFolder}
          workspace={moveWorkspace}
          onClose={() => show({ moveToFolder: null })}
          onMoved={(folder) => {
            show({ moveToFolder: null })
            showToast(folder ? t('folders.movedTo', { name: folder.name }) : t('folders.movedToTop'))
            reload()
            loadFolders(moveWorkspace.id)
          }}
        />
      )}
      <ConfirmDialog
        open={!!open.deleteFolder}
        onOpenChange={(shown) => !shown && show({ deleteFolder: null })}
        title={t('folders.deleteTitle', { name: open.deleteFolder?.name ?? '' })}
        description={t('folders.deleteDescription')}
        confirmLabel={t('folders.deleteConfirm')}
        destructive
        onConfirm={() => {
          if (open.deleteFolder) void removeFolder(open.deleteFolder)
          show({ deleteFolder: null })
        }}
      />
      <ConfirmDialog
        open={!!open.deleteCanvas}
        onOpenChange={(shown) => !shown && show({ deleteCanvas: null })}
        title={t('home.deleteTitle', { name: open.deleteCanvas?.name ?? t('home.deleteFallbackName') })}
        description={t('home.deleteDescription')}
        confirmLabel={t('home.deleteConfirm')}
        destructive
        onConfirm={() => {
          if (open.deleteCanvas) void removeCanvas(open.deleteCanvas.id)
          show({ deleteCanvas: null })
        }}
      />
    </>
  )
}
