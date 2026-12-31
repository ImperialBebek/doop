import { useCallback, useEffect, useState } from 'react'
import { pageFrames } from '../../../shared/pages'
import type { SectionDestination } from '../../../shared/prototype'
import { t } from '../../lib/i18n'
import { pageHtmlReady } from '../../lib/pages'
import { sectionExportFrames } from '../../lib/sections'
import type { Frame } from '../../../shared/types'
import { posthog } from '../../lib/posthog'
import { presentStartFrame } from '../../lib/present'
import { useStore } from '../../lib/store'

/** Which of the canvas page's dialogs are open, and what each opened on. */
interface OpenDialogs {
  connect: boolean
  share: boolean
  rename: boolean
  palette: boolean
  shortcuts: boolean
  link: boolean
  import: boolean
  /** the signed pass a GitHub App install came back with: Import opens on the repo picker */
  installPass: string | null
  /** why that install failed, for Import to show */
  installError: string | null
  /** the source whose screen Import opens on; null for the picker itself */
  importSource: string | null
  /** the page's frames and the selection when Export opened: a snapshot,
   *  so canvas changes mid-flow don't swap what the checklist shows */
  exporting: { frames: Frame[]; selected: string[] } | null
  /** the frame whose version history shows */
  history: Frame | null
  /** the frame the player was launched on, while presenting */
  presenting: { frameId: string; startSection?: SectionDestination } | null
}

export interface CanvasDialogsState {
  open: OpenDialogs
  show: (change: Partial<OpenDialogs>) => void
  openConnect: () => void
  openExport: () => void
  present: () => void
}

/* What the URL asks for: `?connect=1` (the "connect your agent" email) the
   Connect AI dialog, `?import=<source>` (Home's Import picker, on the canvas it
   just made) Import on that source, `1` for the picker. A GitHub App install
   comes back with `?ghInstall=` or `?ghError=`, taken off the URL here; the
   other two come off once the page is up (below), as stripping them here loses
   them to the remount that follows the canvas load. */
function dialogsFromUrl(): OpenDialogs {
  const read = (name: string) => new URLSearchParams(location.search).get(name)
  const take = (name: string) => {
    const value = read(name)
    if (value) history.replaceState(null, '', location.pathname)
    return value
  }
  const connect = read('connect') === '1'
  const installPass = take('ghInstall')
  const installError = take('ghError')
  const source = read('import')
  return {
    connect,
    share: false,
    rename: false,
    palette: false,
    shortcuts: false,
    link: false,
    import: !!installPass || !!installError || !!source,
    installPass,
    installError,
    importSource: source && source !== '1' ? source : null,
    exporting: null,
    history: null,
    presenting: null,
  }
}

function dropFromUrl(name: string) {
  const url = new URL(location.href)
  url.searchParams.delete(name)
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

/** The canvas page's dialogs (CanvasDialogs draws them), the ones its link asks for open from the start. */
export function useCanvasDialogs(): CanvasDialogsState {
  const [open, setOpen] = useState(dialogsFromUrl)
  const show = useCallback((change: Partial<OpenDialogs>) => setOpen((now) => ({ ...now, ...change })), [])

  /* so a reload or a copied link does not open them again */
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    if (params.get('connect') === '1') dropFromUrl('connect')
    if (params.has('import')) dropFromUrl('import')
  }, [])

  return {
    open,
    show,
    openConnect: () => {
      posthog.capture('agent_connection_opened')
      show({ connect: true })
    },
    /* the page's frames, with the canvas selection pre-checked */
    openExport: () => {
      const s = useStore.getState()
      if (!s.canvas) return
      const branch = sectionExportFrames()
      if (branch === 'loading') return s.pushNotice(t('stage.pageLoading'))
      if (branch && !branch.length) return s.pushNotice(t('stage.sectionExportEmpty'))
      const frames = branch ?? (s.activePageId ? pageFrames(s.canvas, s.activePageId) : s.canvas.frames)
      show({ exporting: { frames, selected: s.selectedIds.filter((id) => frames.some((f) => f.id === id)) } })
    },
    present: () => {
      const s = useStore.getState()
      const { activePageId: pageId, selectedSectionId: sectionId } = s
      if (pageId && sectionId && !pageHtmlReady(s, pageId)) return s.pushNotice(t('stage.pageLoading'))
      const frameId = presentStartFrame(s.canvas, s.selectedId, pageId, s.selectedSectionIds)
      if (!frameId) {
        if (sectionId) s.pushNotice(t('panels.protoSectionUnavailable'))
        return
      }
      const startSection = sectionId && pageId && s.selectedSectionIds.length === 1 ? { sectionId, pageId } : undefined
      if (sectionId) s.selectSection(null)
      show({ presenting: { frameId, startSection } })
    },
  }
}
