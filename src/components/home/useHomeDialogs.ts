import { useCallback, useEffect, useState } from 'react'
import type { FolderSummary } from '../../../shared/folders'
import type { CanvasMeta, ClientCanvas } from '../../../shared/types'

/** Which of Home's dialogs are open, and what each opened on. */
interface OpenDialogs {
  connect: boolean
  import: boolean
  createWorkspace: boolean
  /** the upgrade wall, aimed at one workspace, with what they were doing */
  upgrade: { workspaceId: string; reason?: string } | null
  share: ClientCanvas | null
  rename: CanvasMeta | null
  move: CanvasMeta | null
  moveToFolder: CanvasMeta | null
  deleteCanvas: CanvasMeta | null
  /** naming a folder: a new one (in `parent`, when set) or a rename */
  nameFolder: { parent?: FolderSummary; folder?: FolderSummary } | null
  shareFolder: FolderSummary | null
  deleteFolder: FolderSummary | null
}

export interface HomeDialogsState {
  open: OpenDialogs
  show: (change: Partial<OpenDialogs>) => void
  changeShared: (patch: Partial<ClientCanvas>) => void
}

const fromUrl = (): OpenDialogs => ({
  connect: false,
  import: false,
  createWorkspace: new URLSearchParams(location.search).get('workspace') === 'new',
  upgrade: null,
  share: null,
  rename: null,
  move: null,
  moveToFolder: null,
  deleteCanvas: null,
  nameFolder: null,
  shareFolder: null,
  deleteFolder: null,
})

/** Home's dialogs (HomeDialogs draws them), the new workspace one open from the start when the link asks for it. */
export function useHomeDialogs(): HomeDialogsState {
  const [open, setOpen] = useState(fromUrl)
  const show = useCallback((change: Partial<OpenDialogs>) => setOpen((now) => ({ ...now, ...change })), [])

  useEffect(() => {
    /* Only the request to create a workspace is a one-off. */
    const url = new URL(location.href)
    if (url.searchParams.get('workspace') === 'new') {
      url.searchParams.delete('workspace')
      history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
    }
  }, [])

  return {
    open,
    show,
    changeShared: (patch) => setOpen((now) => ({ ...now, share: now.share && { ...now.share, ...patch } })),
  }
}
