import { useEffect } from 'react'
import { setActionHost, type ActionHost } from '../../lib/actions/registry'
import { api, createCanvasBeside } from '../../lib/api'
import { claimNewCanvas, openExternal } from '../../lib/desktop'
import { hideUiHinted } from '../../lib/hideUi'
import { t as translate } from '../../lib/i18n'
import { MOD_KEY } from '../../lib/keys'
import { navigate } from '../../lib/navigate'
import { openSupportChat, posthog } from '../../lib/posthog'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import type { CanvasDialogsState } from './useCanvasDialogs'

/** Lends the action registry what only the canvas page holds (its dialogs and panels), and answers the desktop app's ⌘N. */
export function useCanvasCommands({
  canvasId,
  guest,
  dialogs,
  placeImage,
  onFind,
  showToast,
}: {
  canvasId: string
  guest: boolean
  dialogs: CanvasDialogsState
  placeImage: () => void
  /** Find opened in the Layers tab */
  onFind: () => void
  showToast: (message: string) => void
}) {
  const { show } = dialogs
  const presenting = !!dialogs.open.presenting

  /* File → New canvas, and ⌘N in the desktop app */
  async function newCanvas() {
    try {
      const made = await createCanvasBeside(useStore.getState().canvas?.workspaceId)
      posthog.capture('canvas_created', { workspace: !!made.workspaceId })
      navigate(`/c/${made.id}`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    }
  }

  /* ⌘. and View > Show/Hide UI: the first hide in a browser says how to undo it */
  function toggleHideUi() {
    useStore.getState().toggleUiHidden()
    if (useStore.getState().uiHidden && !hideUiHinted()) showToast(translate('canvas.uiHidden', { key: MOD_KEY }))
  }

  /* the agent's composer: ⌘/ (and / outside a field) opens the side panel on
     the Agents tab and puts the keyboard there. Asking for the composer ends
     ⌘. hide-UI — a field under `hidden` cannot take focus. */
  function openAgent() {
    const state = useStore.getState()
    /* the composer is an editor's: readers (and guests) have none */
    if (guest || !state.canvas || !canEditOpenCanvas(state)) return
    state.setAgentsOpen(true)
    if (state.uiHidden) state.toggleUiHidden()
    state.setPanelTab('tasks')
    state.requestComposerFocus()
  }

  /* ⌘F: Find lives in the Layers tab, so it opens that panel (a phone's sheet) and ends ⌘. hide-UI, since a field
     under `hidden` cannot take focus */
  function openFind(mode: 'find' | 'replace') {
    const state = useStore.getState()
    if (state.uiHidden) state.toggleUiHidden()
    state.openFind(mode)
    onFind()
  }

  /* fresh every render */
  useEffect(() => {
    const host: ActionHost = {
      canvasId,
      guest,
      presenting,
      openPalette: () => show({ palette: true }),
      openAgent,
      openShortcuts: () => show({ shortcuts: true }),
      goToFiles: () => navigate('/'),
      openDocs: () => {
        /* the desktop shell drops window.open, so it hands the page to the system browser */
        if (!openExternal(`${location.origin}/docs`)) window.open('/docs', '_blank', 'noopener,noreferrer')
      },
      contactSupport: () => void openSupportChat(),
      openFind,
      findStep: (dir) => {
        const state = useStore.getState()
        if (state.find) state.requestFindStep(dir)
        else openFind('find')
      },
      openExport: dialogs.openExport,
      openImport: () => show({ import: true }),
      openVersionHistory: () => {
        const s = useStore.getState()
        show({ history: s.canvas?.frames.find((f) => f.id === s.selectedId) ?? null })
      },
      openLink: () => show({ link: true }),
      placeImage,
      newCanvas: () => void newCanvas(),
      duplicateCanvas: () => {
        api
          .duplicateCanvas(canvasId)
          .then((made) => navigate(`/c/${made.id}`))
          .catch((err: unknown) =>
            showToast(err instanceof Error && err.message ? err.message : translate('home.duplicateFailed')),
          )
      },
      present: dialogs.present,
      toggleHideUi,
    }
    setActionHost(host)
  })
  useEffect(() => () => setActionHost(null), [])

  /* the desktop app's ⌘N is File → New canvas here, claimed again on every
     render. Not for a guest, who has no account to file a canvas under, and
     nothing while presenting, when the canvas keyboard runs no command */
  useEffect(() => {
    if (guest) return
    return claimNewCanvas(() => (presenting ? undefined : newCanvas()))
  })

  return { openAgent, toggleHideUi }
}
