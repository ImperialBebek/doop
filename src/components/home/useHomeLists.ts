import { useEffect, useRef, useState } from 'react'
import type { FolderSummary } from '../../../shared/folders'
import type { CanvasMeta, WorkspaceSummary } from '../../../shared/types'
import { useUserEvents } from '../../hooks/use-user-events'
import { api } from '../../lib/api'
import { pruneTabs } from '../../lib/desktop'

export type HomeLists = ReturnType<typeof useHomeLists>

/** The canvases and workspaces Home lists, and the folders of the workspace in view. */
export function useHomeLists(scopedWorkspace: string | undefined) {
  const [canvases, setCanvases] = useState<CanvasMeta[] | null>(null)
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([])
  /* an empty list is an answer too: someone removed from their last workspace */
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false)
  const [folders, setFolders] = useState<{ workspaceId: string; list: FolderSummary[] } | null>(null)

  /* pings can start overlapping reloads; a response older than one already
     shown is dropped, or an invite's slow answer would bring back a canvas
     removed after it */
  const reloadSeq = useRef(0)
  const shown = useRef({ canvases: 0, workspaces: 0 })

  function reload() {
    const seq = ++reloadSeq.current
    api
      .listCanvases()
      .then((list) => {
        if (seq < shown.current.canvases) return
        shown.current.canvases = seq
        setCanvases(list)
        /* every fresh list is a chance to drop tabs for canvases that are
           gone — deleted here, in another session, or by someone else */
        pruneTabs(new Set(list.map((c) => c.id)))
      })
      .catch(console.error)
    api
      .listWorkspaces()
      .then((res) => {
        if (seq < shown.current.workspaces) return
        shown.current.workspaces = seq
        setWorkspaces(res.workspaces)
        setWorkspacesLoaded(true)
      })
      .catch(console.error)
  }

  function loadFolders(workspaceId: string) {
    api
      .listFolders(workspaceId)
      /* kept under its workspace: another workspace in view by then does not show it */
      .then((res) => setFolders({ workspaceId, list: res.folders }))
      .catch(console.error)
  }

  /** Put a folder just made or renamed in the list at once, ahead of the reload. */
  function keepFolder(folder: FolderSummary) {
    setFolders((prev) => {
      const list = prev?.workspaceId === folder.workspaceId ? prev.list : []
      const known = list.some((f) => f.id === folder.id)
      return {
        workspaceId: folder.workspaceId,
        list: known ? list.map((f) => (f.id === folder.id ? folder : f)) : [...list, folder],
      }
    })
  }

  function addWorkspace(workspace: WorkspaceSummary) {
    /* listed before it is picked, or the vanished-scope check would
       send the view back to all until the reload lands */
    setWorkspaces((list) => (list.some((w) => w.id === workspace.id) ? list : [...list, workspace]))
    reload()
    /* only the list just asked for counts: one still in flight from
       before predates the workspace and would take it away again */
    shown.current.workspaces = reloadSeq.current
  }

  function nameCanvas(id: string, name: string) {
    setCanvases((list) => list?.map((c) => (c.id === id ? { ...c, name } : c)) ?? list)
  }

  useEffect(() => {
    reload()
  }, [])

  /* a canvas shared with (or taken from) this account, elsewhere: refetch so
     "Shared with me" follows without a reload */
  useUserEvents((event) => {
    if (event.type !== 'canvases') return
    reload()
    /* a folder shared with them, or taken away */
    if (scopedWorkspace) loadFolders(scopedWorkspace)
  })

  /* the workspace in view brings its folders */
  useEffect(() => {
    if (!scopedWorkspace) return
    let live = true
    api
      .listFolders(scopedWorkspace)
      .then((res) => live && setFolders({ workspaceId: scopedWorkspace, list: res.folders }))
      .catch(console.error)
    return () => {
      live = false
    }
  }, [scopedWorkspace])

  return {
    canvases,
    workspaces,
    workspacesLoaded,
    /* null until they load: another workspace's are not shown meanwhile */
    folders: folders && folders.workspaceId === scopedWorkspace ? folders.list : null,
    reload,
    loadFolders,
    keepFolder,
    addWorkspace,
    nameCanvas,
  }
}
