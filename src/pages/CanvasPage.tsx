import { useCanvasKeyboard } from '../hooks/use-canvas-keyboard'
import { useCanvasClipboard } from '../hooks/use-canvas-clipboard'
import { useCanvasDrop } from '../hooks/use-canvas-drop'
import { clearCaptureStyles } from '../lib/captureStyleAssets'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { canEditOpenCanvas, roleOf, useStore } from '../lib/store'
import { followPageInUrl } from '../lib/pageUrl'
import { useCanvasDocumentTitle } from '../lib/canvasDocumentTitle'
import { takeSideButtons } from '../lib/sideButtons'
import { MOD_KEY } from '../lib/keys'
import { setActionHost, type ActionHost } from '../lib/actions/registry'
import { presentStartFrame } from '../lib/present'
import { hideUiHinted } from '../lib/hideUi'
import { connect, disconnect, sendWs } from '../lib/ws'
import { api, createCanvasBeside } from '../lib/api'
import { noteEditFailed, tellEditFailed } from '../lib/tellEditFailed'
import { navigate } from '../lib/navigate'
import { DoopMark } from '../components/Logo'
import { BarPill, TopBar, TopBarTitle, barPillIconBtn, barPrimaryBtn, barPrimaryCompactBtn } from '../components/TopBar'
import {
  CanvasActionPills,
  CanvasActionsMenu,
  CanvasActionsSheet,
  type CanvasAction,
} from '../components/CanvasActions'
import { LivePresence } from '../components/LivePresence'
import { claimNewCanvas, ensureTab, openExternal } from '../lib/desktop'
import { Stage } from '../components/Stage'
import { FrameTemplatesPanel } from '../components/FrameTemplatesPanel'
import { Inspector } from '../components/Inspector'
import { PagePanel } from '../components/PagePanel'
import { ElementPanel } from '../components/ElementPanel'
import { ActivityPanel } from '../components/ActivityPanel'
import { ConnectModal } from '../components/ConnectModal'
import { LimitWall } from '../components/TeamAllowance'
import { WorkingNow } from '../components/WorkingNow'
import { MobilePanelTabs, SideRail } from '../components/SideRail'
import { LayersPanel, LayersRailToggle } from '../components/LayersPanel'
import { MobileGuestSheet } from '../components/MobileGuestSheet'
import { useCanvasAppBanner } from '../lib/nativeApp'
import { noteActiveDay } from '../lib/githubStar'
import { Onboarding } from '../components/Onboarding'
import { ErrorBoundary } from '../components/ui/error-boundary'
import { useOnboardingAsk } from '../hooks/use-onboarding'
import { AccessBanner } from '../components/AccessBanner'
import { ShareModal } from '../components/ShareModal'
import { ExportModal } from '../components/ExportModal'
import { CardFailureNotices } from '../components/CardFailureNotices'
import type { Frame } from '../../shared/types'
import { pageFrames } from '../../shared/pages'
import { PresentMode } from '../components/PresentMode'
import { CommandPalette } from '../components/CommandPalette'
import { MainMenu } from '../components/MainMenu'
import { ShortcutsSheet } from '../components/ShortcutsSheet'
import { LinkDialog } from '../components/LinkDialog'
import { FrameHistoryModal } from '../components/FrameHistoryModal'
import { getIdentity, setName } from '../lib/identity'
import { hasIncoming, pasteFilesCentered, splitIncoming } from '../lib/frameClipboard'
import { openEditorSession } from '../lib/editorSession'
import { libraryResumeWaits } from '../lib/libraryResume'
import { authClient } from '../lib/auth'
import { avatarUrl } from '../../shared/avatar'
import { openSupportChat, posthog } from '../lib/posthog'
import { readCanvasLayout, subscribeCanvasLayout, useCanvasLayout } from '../hooks/use-mobile'
import { cn } from '@/lib/utils'
import { Button } from '../components/ui/button'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/sheet'
import { AuthCard, AuthCardText, AuthScreen } from '../components/ui/screen'
import {
  BrainIcon,
  CopyIcon,
  ExportIcon,
  ImportIcon,
  LinkIcon,
  PlayIcon,
  PlusIcon,
  ShareUpIcon,
  XIcon,
} from '../components/ui/icons'
import { Badge, badgeVariants } from '../components/ui/badge'
import { Pressable } from '../components/ui/pressable'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu'
import { Input } from '../components/ui/input'
import { Field } from '../components/ui/field'
import { Toast, ToastAction } from '../components/ui/toast'
import { NoticeToast } from '../components/NoticeToast'
import { Modal, ModalActions, ModalLede, ModalTitle } from '../components/ui/modal'
import { createCenteredFrame } from '../lib/framePlacement'
import { RULER_PX } from '../components/Rulers'
import { NO_CANVAS, onViewCommand, syncViewMenu } from '../lib/viewMenu'
import { AGENTS_MIN, LAYERS_MIN, fitPanelWidths } from '../lib/panelWidths'
import { loadCanvasFonts } from '../lib/customFonts'
import { t as translate, useT } from '../lib/i18n'
import { NO_INSETS, type StageInsets } from '../lib/viewFit'
import { usePanelLayout } from '../lib/panelLayout'
import { ImportModal } from '../components/import/ImportModal'

/* The floating chrome's geometry, in px from the canvas area's edges. The
   panels sit 14px in from the edge; on the right the resizable Agents panel
   always hugs the edge, the Inspector (244) opens to its left, and the icon
   islands (40) sit left of whatever is open. On the left the panel shortcuts
   sit above the tools. Opening a panel moves the tools to its right.
   --chrome-left/--chrome-right mark the open canvas for the zoom pill and toasts.
   With rulers on, the chrome layer starts RULER_PX further in on the top
   and left; --chrome-top and --rail-left include that, these offsets do not.
   Docked (Settings → Appearance → Canvas panels), the same pieces are
   columns flush with each other and the window's edges, and the stage
   itself fills the gap between them, rulers and all. */
const EDGE = 14
const LAYERS_W = 264
const RAIL_W = 40
const INSPECTOR_W = 244
/* the bar's height on desktop */
const BAR_H = 50
/* the docked bar is a flat strip, so it can sit a little tighter */
const DOCKED_BAR_H = 44
/* how far what floats over the canvas keeps from a docked column */
const FLOAT_GAP = 10
/* the narrowest stage docked panels squeeze it to, while their minimums allow */
const DOCKED_STAGE_MIN = 320
const AGENTS_W = 280
const PANEL_WIDTH_KEY = 'doop:canvas-panel-widths'

function readPanelWidths(): { layers: number; agents: number } {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PANEL_WIDTH_KEY) ?? 'null')
    if (saved && typeof saved === 'object' && 'layers' in saved && 'agents' in saved) {
      return {
        layers: typeof saved.layers === 'number' && Number.isFinite(saved.layers) ? saved.layers : LAYERS_W,
        agents: typeof saved.agents === 'number' && Number.isFinite(saved.agents) ? saved.agents : AGENTS_W,
      }
    }
  } catch {
    /* Unavailable or invalid storage must not prevent opening a canvas. */
  }
  return { layers: LAYERS_W, agents: AGENTS_W }
}

function chromeLayout({
  layersOpen,
  propertiesShown,
  agentsOpen,
  layersWidth,
  agentsWidth,
  docked,
}: {
  layersOpen: boolean
  propertiesShown: boolean
  agentsOpen: boolean
  layersWidth: number
  agentsWidth: number
  docked: boolean
}) {
  if (docked) {
    const toolRail = layersOpen ? layersWidth : 0
    const properties = agentsOpen ? agentsWidth : 0
    const island = propertiesShown ? properties + INSPECTOR_W : properties
    return { toolRail, properties, island, left: toolRail + RAIL_W, right: island + RAIL_W }
  }
  const toolRail = layersOpen ? EDGE + layersWidth + 12 : EDGE
  const properties = agentsOpen ? EDGE + agentsWidth + 8 : EDGE
  const island = propertiesShown ? properties + INSPECTOR_W + 10 : agentsOpen ? EDGE + agentsWidth + 10 : EDGE
  return { toolRail, properties, island, left: toolRail + RAIL_W + 16, right: island + RAIL_W + 10 }
}

const STARTER_HTML = `<!doctype html>
<html>
<head>
<style>
  * { margin: 0; box-sizing: border-box; }
  body {
    font-family: system-ui, sans-serif;
    height: 100vh;
    display: grid;
    place-items: center;
    background: #fafafa;
    color: #999;
  }
</style>
</head>
<body>
  <p>Design me — edit the HTML, or ask an agent.</p>
</body>
</html>`

export function CanvasPage({
  canvasId,
  userId,
  guest = false,
  onSignUp,
  onSignIn,
}: {
  canvasId: string
  userId?: string
  /** a signed-out visitor on a link-shared canvas: view only, no account
   *  chrome, and a banner asking them to sign up (AccessBanner) */
  guest?: boolean
  onSignUp?: () => void
  onSignIn?: () => void
}) {
  const t = useT()
  /* what the page reads of the canvas: never the whole object, which a drag
     replaces on every step (CODESTYLE, React and the store) */
  const loadedCanvasId = useStore((s) => (s.canvas?.id === canvasId ? canvasId : null))
  const canvasName = useStore((s) => s.canvas?.name)
  const fontScope = useStore((s) => s.canvas?.workspaceId ?? null)
  const connected = useStore((s) => s.connected)
  const presences = useStore((s) => s.presences)
  const selectedId = useStore((s) => s.selectedId)
  const select = useStore((s) => s.select)
  /* a view or comment share link: the canvas opens read-only — no imports,
     no property panels, no edit shortcuts. The server refuses those writes
     regardless; this keeps the UI from offering them. */
  const role = useStore(roleOf)
  /* a guest is read-only from the first paint; anyone else until their role
     arrives with the canvas (roleOf reads a missing canvas as edit) */
  const readOnly = useStore((s) => guest || !canEditOpenCanvas(s))
  const editorReady = useStore((s) => !guest && s.canvas?.id === canvasId && canEditOpenCanvas(s))
  const canvasLayout = useCanvasLayout()
  const isPhone = canvasLayout === 'phone'
  const isNarrow = canvasLayout === 'narrow'
  const isWide = canvasLayout === 'wide'
  const mobileGuest = guest && isPhone
  const [guestSheetExpanded, setGuestSheetExpanded] = useState(true)
  useCanvasAppBanner(canvasId)
  const [panelWidths, setPanelWidths] = useState(readPanelWidths)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  /* a day spent editing a canvas counts toward Home's GitHub star ask (StarCard) */
  useEffect(() => {
    if (editorReady) noteActiveDay()
  }, [editorReady])
  useEffect(() => {
    const updateWidth = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', updateWidth)
    return () => window.removeEventListener('resize', updateWidth)
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(PANEL_WIDTH_KEY, JSON.stringify(panelWidths))
    } catch {
      /* Resizing still works when preferences cannot be saved. */
    }
  }, [panelWidths])
  /* Agents is open on arrival in a wide window for anyone signed in: an editor
     gets the whole panel, a viewer or commenter its Comments tab alone
     (ActivityPanel). A guest has no panel at all. Layers starts as last chosen,
     or closed in a narrow window, and again each time the layout changes. */
  const agentsOpen = useStore((s) => s.agentsOpen) && !guest
  const setAgentsOpen = useStore((s) => s.setAgentsOpen)
  useLayoutEffect(() => {
    const s = useStore.getState()
    s.setAgentsOpen(readCanvasLayout() === 'wide')
    s.resetLayersOpen()
    return subscribeCanvasLayout(s.resetLayersOpen)
  }, [])
  /* ?connect=1 (the "connect your agent" email) lands on the Connect AI
     modal; the flag comes off the URL once the page is up so a reload or a
     copied link does not reopen it */
  const [showConnect, setShowConnect] = useState(() => new URLSearchParams(location.search).get('connect') === '1')
  useEffect(() => {
    const url = new URL(location.href)
    if (url.searchParams.get('connect') !== '1') return
    url.searchParams.delete('connect')
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])
  const [showShare, setShowShare] = useState(false)
  /* the frame the player was launched on, while presenting */
  const [presenting, setPresenting] = useState<string | null>(null)
  /* the tab's title needs the open canvas's id and name, and nothing else of it */
  const openCanvasId = useStore((s) => s.canvas?.id)
  const openCanvasName = useStore((s) => s.canvas?.name)
  useCanvasDocumentTitle(
    openCanvasId !== undefined && openCanvasName !== undefined ? { id: openCanvasId, name: openCanvasName } : null,
    canvasId,
  )
  /* Play starts on the selected frame, or on the page's flow start; the page
     holds only whether there is one, and the press works out which */
  const canPresent = useStore((s) => !!presentStartFrame(s.canvas, s.selectedId, s.activePageId))
  const presentLabel = selectedId
    ? t('canvas.presentFromFrame')
    : canPresent
      ? t('canvas.presentPrototype')
      : t('canvas.addFrameToPresent')
  const present = () => {
    const state = useStore.getState()
    const from = presentStartFrame(state.canvas, state.selectedId, state.activePageId)
    if (from) setPresenting(from)
  }
  /* what this person can do from the bar, for each layout to draw (CanvasActions) */
  const offered: (CanvasAction | false)[] = [
    !readOnly && {
      id: 'import',
      Icon: ImportIcon,
      label: t('canvas.import'),
      title: t('canvas.importTitle'),
      run: () => setShowImport(true),
    },
    !guest && {
      id: 'export',
      Icon: ExportIcon,
      label: t('canvas.export'),
      title: t('tools.exportTitle'),
      run: openExport,
    },
    !guest && { id: 'share', Icon: ShareUpIcon, label: t('canvas.share'), run: () => setShowShare(true) },
    { id: 'present', Icon: PlayIcon, label: presentLabel, disabled: !canPresent, run: present },
  ]
  const actions = offered.filter((action) => action !== false)
  /* returning from a GitHub App install: the setup redirect appends a signed
     pass — pull it off the URL and open the import modal on the repo picker */
  const [ghInstallPass, setGhInstallPass] = useState<string | null>(() => {
    const pass = new URLSearchParams(location.search).get('ghInstall')
    if (pass) history.replaceState(null, '', location.pathname)
    return pass
  })
  /* a failed install round-trip also lands here, with the reason to show */
  const [ghInstallError] = useState<string | null>(() => {
    const err = new URLSearchParams(location.search).get('ghError')
    if (err) history.replaceState(null, '', location.pathname)
    return err
  })
  /* ?import=<source> (Home's Import picker, on the canvas it just made) opens
     the import modal on that source's screen (`1` for the picker itself); the
     flag comes off the URL once the page is up, the same way ?connect=1 does —
     stripping it in the initializer loses it to the remount that follows the
     canvas load */
  const [importRequested] = useState(() => new URLSearchParams(location.search).get('import'))
  useEffect(() => {
    const url = new URL(location.href)
    if (!url.searchParams.has('import')) return
    url.searchParams.delete('import')
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])
  const [showImport, setShowImport] = useState(!!ghInstallPass || !!ghInstallError || !!importRequested)
  /* the page's frames and the selection when Export opened — a snapshot,
     so canvas changes mid-flow don't swap what the checklist shows */
  const [exporting, setExporting] = useState<{ frames: Frame[]; selected: string[] } | null>(null)
  const [showMobileLayers, setShowMobileLayers] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  /* the action registry's surfaces: ⌘K, the shortcuts sheet, the link
     dialog and a frame's version history */
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [linkOpen, setLinkOpen] = useState(false)
  const [historyFrame, setHistoryFrame] = useState<Frame | null>(null)
  const placeImageRef = useRef<HTMLInputElement>(null)
  const storeNotice = useStore((s) => s.notice)
  const updateReady = useStore((s) => s.updateReady)
  const limitWall = useStore((s) => s.limitWall)
  const canvasNotFound = useStore((s) => s.canvasNotFound)

  /* keep the desktop shell's tab label in step with the live canvas name.
     The store's canvas briefly lags a navigation (the previous page's data
     until this one's ws init lands), so only sync when it's really ours —
     otherwise closing a tab re-adds it from its own stale state. */
  useEffect(() => {
    if (loadedCanvasId && canvasName !== undefined) ensureTab(loadedCanvasId, canvasName)
  }, [loadedCanvasId, canvasName])

  /* back from checkout on the way to a component library: open the Components
     tab, whose panel holds the note and takes it from here */
  useEffect(() => {
    if (guest || !libraryResumeWaits(canvasId)) return
    useStore.getState().setLayersOpen(true)
    useStore.getState().setLayersTab('components')
  }, [canvasId, guest])

  /* the open page rides in the URL (?page=), so a reload or a shared link lands on it */
  useEffect(() => followPageInUrl(canvasId), [canvasId])
  /* a mouse's Back and Forward buttons do nothing on a canvas, as in Figma */
  useEffect(() => takeSideButtons(), [])

  useEffect(() => {
    const session = openEditorSession(canvasId, userId)
    connect(canvasId, guest)
    return () => {
      disconnect()
      clearCaptureStyles()
      useStore.getState().setCanvas(null)
      useStore.getState().setPresences([])
      useStore.getState().setCanvasNotFound(false)
      select(null)
      useStore.getState().setTool('select')
      session.dispose()
    }
  }, [canvasId, guest, select, userId])

  /* the font library, again when the canvas moves between workspaces (its
     library is the workspace's) and on return to the tab, so a font
     uploaded in Settings in another tab shows up without a reload */
  useEffect(() => {
    /* a guest's frames carry their faces already; the library is for the Design panel */
    if (!loadedCanvasId || guest) return
    loadCanvasFonts(loadedCanvasId)
    const refresh = () => {
      if (document.visibilityState === 'visible') loadCanvasFonts(loadedCanvasId)
    }
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [loadedCanvasId, fontScope, guest])

  /* broadcast which frame I'm focused on */
  useEffect(() => {
    sendWs({ type: 'editing', frameId: selectedId })
  }, [selectedId])

  useCanvasKeyboard(!!presenting)
  useCanvasClipboard(canvasId, setToast)
  useCanvasDrop(canvasId, setToast)

  function showToast(msg: string) {
    setToast(msg)
    window.setTimeout(() => setToast(null), 2000)
  }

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

  /* Export lists the page's frames, with the canvas selection pre-checked */
  function openExport() {
    const s = useStore.getState()
    if (!s.canvas) return
    const frames = s.activePageId ? pageFrames(s.canvas, s.activePageId) : s.canvas.frames
    setExporting({ frames, selected: s.selectedIds.filter((id) => frames.some((f) => f.id === id)) })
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
    if (isPhone) setShowMobileLayers(true)
  }

  /* closing the sheet ends the Find in it, as collapsing the panel does */
  function showLayersSheet(open: boolean) {
    setShowMobileLayers(open)
    if (!open) useStore.getState().closeFind()
  }

  /* lend the action registry what only this page holds, fresh every render */
  useEffect(() => {
    const host: ActionHost = {
      canvasId,
      guest,
      presenting: !!presenting,
      openPalette: () => setPaletteOpen(true),
      openAgent,
      openShortcuts: () => setShortcutsOpen(true),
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
      openExport,
      openImport: () => setShowImport(true),
      openVersionHistory: () => {
        const s = useStore.getState()
        setHistoryFrame(s.canvas?.frames.find((f) => f.id === s.selectedId) ?? null)
      },
      openLink: () => setLinkOpen(true),
      placeImage: () => placeImageRef.current?.click(),
      newCanvas: () => void newCanvas(),
      duplicateCanvas: () => {
        api
          .duplicateCanvas(canvasId)
          .then((made) => navigate(`/c/${made.id}`))
          .catch((err: Error) => showToast(err.message))
      },
      present,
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

  /* a pending Memory suggestion gets its own toast beside the side panel;
     clicking it jumps to the Memory tab, ✕ mutes it for this session */
  const pendingProposal = useStore((s) => s.proposals.find((p) => p.status === 'pending'))
  const panelTab = useStore((s) => s.panelTab)
  const [mutedProposal, setMutedProposal] = useState<string | null>(null)

  /* a decision landing in Memory is invisible work — surface it as its own
     memory toast in the same top-right stack. Only decisions captured after
     this page loaded count, so the ws-init batch stays silent. The summarizer
     re-broadcasts the decision with a generalized summary a moment later; the
     upsert re-fires this effect and the toast text swaps in place. */
  const latestDecision = useStore((s) => s.decisions[0])
  const [decisionToast, setDecisionToast] = useState<string | null>(null)
  const loadedAt = useRef(0)
  const lastDecision = useRef<{ id: string; at: number } | null>(null)
  useEffect(() => {
    /* Deleting the newest decision reveals an older one. Don't toast it as a new save. */
    if (!loadedAt.current) loadedAt.current = Date.now()
    const previous = lastDecision.current
    lastDecision.current = latestDecision ?? null
    if (
      !latestDecision ||
      latestDecision.at <= loadedAt.current ||
      (previous && latestDecision.id !== previous.id && latestDecision.at <= previous.at)
    ) {
      setDecisionToast(null)
      return
    }
    const line = latestDecision.summary ?? latestDecision.text
    setDecisionToast(line.length > 64 ? line.slice(0, 61) + '…' : line)
    const timer = window.setTimeout(() => setDecisionToast(null), 6000)
    return () => window.clearTimeout(timer)
  }, [latestDecision])

  async function addFrame() {
    if (readOnly) return
    const n = (useStore.getState().canvas?.frames.length ?? 0) + 1
    const frame = await createCenteredFrame(canvasId, `Frame ${n}`, STARTER_HTML)
    select(frame.id)
  }

  const me = getIdentity()
  /* the face's photo comes from the account, not the room: our own presence
     is never in the roster */
  const { data: session } = authClient.useSession()
  /* sign-up lands here, on the first canvas, so the questionnaire asks here too */
  const onboardingAsk = useOnboardingAsk(session?.user.id)
  const others = useMemo(
    () => Object.values(presences).filter((p) => p.clientId !== me.clientId),
    [presences, me.clientId],
  )

  /* whether a frame is selected; the frame itself is read by the panel that shows it (SelectedFrame) */
  const frameSelected = useStore((s) => !!s.selectedId && !!s.canvas?.frames.some((f) => f.id === s.selectedId))
  /* the panel only shows when a frame-name click (or deep link) opened it —
     selecting a frame by clicking its surface must not slide it in */
  const inspectorOpen = useStore((s) => s.inspectorOpen)
  const layersOpen = useStore((s) => s.layersOpen)
  /* a narrow window has room for one side panel: the properties wait while
     Layers or Agents is open, and opening them from the rail closes those (the
     store's roomForPanel) */
  const propertiesFit = !isNarrow || (!layersOpen && !agentsOpen)
  /* a right-click that selected the frame keeps the Inspector out until the
     context menu closes — it would slide in right under the open menu */
  const deferPanel = useStore((s) => !!s.ctxMenu?.deferPanel) || !propertiesFit
  /* ⌘. — the canvas with nothing over it; PresentMode keeps its chrome */
  const uiHidden = useStore((s) => s.uiHidden) && !presenting
  /* the element panel takes the frame inspector's spot once a pick opens
     it; it follows the element selection until it is closed, and a person
     who closed it keeps it closed across picks (`propertiesClosed`) */
  const selectedElement = useStore((s) => s.selectedElement)
  const elementPanelOpen = useStore((s) => s.elementPanelOpen)
  const elementPicked = frameSelected && selectedElement?.frameId === selectedId
  const panelElement = elementPanelOpen && elementPicked ? selectedElement : null
  /* with nothing selected the slot is the page's own settings, once opened
     from the rail, until closed */
  const pagePanelOpen = useStore((s) => s.pagePanelOpen)
  const frameToolActive = useStore((s) => s.tool === 'frame')
  const templatesShown = editorReady && frameToolActive && propertiesFit
  const pageShown = !templatesShown && !readOnly && !frameSelected && pagePanelOpen && !deferPanel
  /* the frame Inspector, the element panel or the Page panel, whichever has the slot */
  const propertiesShown =
    templatesShown || (!readOnly && frameSelected && !deferPanel && (!!panelElement || inspectorOpen)) || pageShown
  /* ⇧R docks the rulers on the canvas's top and left edges; the bar and the
     floating chrome step in past them (the same test Stage draws them by) */
  const rulers = useStore((s) => s.rulers)
  const chromeHidden = useStore((s) => s.uiHidden)
  const rulersShown = rulers && !chromeHidden && !isPhone
  /* docked panels: the stage sits between the columns, under a solid bar */
  const docked = usePanelLayout() === 'docked' && !isPhone
  const panelSurface = docked ? 'docked' : 'floating'
  /* docked, the rulers sit on the stage's own edges inside the columns, so
     nothing steps in past them */
  const rulerInset = rulersShown && !docked ? RULER_PX : 0
  const hasSelection = useStore((s) => s.selectedIds.length > 0)

  const fixedChrome = chromeLayout({
    layersOpen,
    propertiesShown,
    agentsOpen,
    layersWidth: 0,
    agentsWidth: 0,
    docked,
  })
  const panels = fitPanelWidths({
    saved: panelWidths,
    viewport: viewportWidth,
    /* docked, the panels squeeze the stage itself, so it keeps a usable width */
    reserved: fixedChrome.left + fixedChrome.right + rulerInset + (docked ? DOCKED_STAGE_MIN : 0),
    layersOpen,
    agentsOpen,
  })
  const layersWidth = panels.layers
  const agentsWidth = panels.agents
  const chrome = chromeLayout({
    layersOpen,
    propertiesShown,
    agentsOpen,
    layersWidth,
    agentsWidth,
    docked,
  })

  /* the desktop shell's View menu: its toggles act here, and it mirrors
     their state; leaving the canvas disables its canvas items */
  useEffect(
    () =>
      onViewCommand((command) => {
        const s = useStore.getState()
        if (command === 'rulers') s.toggleRulers()
        else if (command === 'ui' && !presenting) toggleHideUi()
        else if (command === 'layers') s.setLayersOpen(!s.layersOpen)
        else if (command === 'agents') s.setAgentsOpen(!s.agentsOpen)
      }),
    [presenting],
  )
  useEffect(() => {
    syncViewMenu({
      canvas: true,
      rulers,
      ui: !uiHidden,
      uiToggle: !presenting,
      layers: layersOpen,
      agents: agentsOpen,
      selection: hasSelection,
    })
  }, [rulers, uiHidden, presenting, layersOpen, agentsOpen, hasSelection])
  useEffect(() => () => syncViewMenu(NO_CANVAS), [])
  const chromeVars = {
    '--chrome-top': isPhone ? '0px' : `${(docked ? DOCKED_BAR_H : BAR_H) + rulerInset}px`,
    '--rail-left': `${chrome.toolRail + rulerInset}px`,
    /* The checklist lives in the overlay that already starts past the rulers. */
    '--checklist-left': `${chrome.toolRail}px`,
    /* what floats over the canvas (the zoom pill, toasts) keeps clear of a
       docked column's edge */
    '--chrome-left': `${chrome.left + (docked ? FLOAT_GAP : 0)}px`,
    '--chrome-right': `${chrome.right + (docked ? FLOAT_GAP : 0)}px`,
  } as CSSProperties
  /* what the bar and the floating chrome cover of the stage, which spans the
     whole window; phones open their panels as sheets over everything */
  const stageInsets: StageInsets =
    isPhone || uiHidden || docked
      ? NO_INSETS
      : { top: BAR_H + rulerInset, right: chrome.right, bottom: 0, left: chrome.left + rulerInset }
  /* docked, the stage is the gap between the bar and the columns; ⌘. gives
     it the whole window back */
  const stageBounds: StageInsets | undefined =
    docked && !uiHidden ? { top: DOCKED_BAR_H, right: chrome.right, bottom: 0, left: chrome.left } : undefined
  const meFace = {
    name: me.name,
    image: avatarUrl(session?.user.image),
    color: presences[me.clientId]?.color ?? 'var(--brand)',
  }

  function openConnect() {
    posthog.capture('agent_connection_opened')
    setShowConnect(true)
  }

  /* the id in the URL isn't a canvas — a typo, a stale link, or one someone
     just deleted. Say so plainly rather than opening a canvas shell that
     can't load anything and never will. */
  if (canvasNotFound) {
    return (
      <AuthScreen>
        <AuthCard title={t('canvas.notFoundTitle')} align="center">
          <AuthCardText>{t('canvas.notFoundBody', { id: canvasId })}</AuthCardText>
          <Button className="self-center" onClick={() => navigate('/')}>
            {t('canvas.backToCanvases')}
          </Button>
        </AuthCard>
      </AuthScreen>
    )
  }

  return (
    /* --app-inset is 0 normally; the impersonation shell raises it so this
       fixed layer starts below the banner instead of under it */
    <div
      className={cn('fixed inset-x-0 bottom-0 top-[var(--app-inset,0px)] bg-canvas', mobileGuest && 'flex flex-col')}
    >
      {/* Floating pills over the canvas, which shows through the transparent
          bar: the title pill on the left, live presence centred, sharing on
          the right. Phones and tablets fold actions into the ••• sheet. ⌘. hides the chrome (this
          bar, the panels, the toolbars) with display:none rather than
          unmounting it, so what it holds — a composer draft, the expanded
          layers, a scroll position — is exactly as it was when ⌘. brings it
          back. */}
      {/* with rulers on, the top ruler takes the window's top edge and the
          bar's pills float below it */}
      <TopBar
        variant={docked ? 'docked' : 'canvas'}
        className={cn(uiHidden && 'hidden')}
        style={rulerInset ? { top: rulerInset, left: rulerInset } : undefined}
      >
        <div className="flex min-w-0 items-center gap-2">
          <BarPill className="min-w-0 gap-1 pr-3 pl-1">
            <MainMenu
              trigger={
                <Button
                  variant="bare"
                  size="icon-sm"
                  className={barPillIconBtn}
                  aria-label={t('actions.mainMenu')}
                  title={t('actions.mainMenu')}
                >
                  <DoopMark size={14} />
                </Button>
              }
            />
            <CanvasName readOnly={readOnly} />
            {readOnly && (
              <Badge tone="outline" title={t('canvas.readOnlyBadgeTitle')}>
                {role === 'comment' ? t('canvas.canComment') : t('canvas.viewOnly')}
              </Badge>
            )}
            <CanvasIdMenu canvasId={canvasId} onCopied={showToast} />
            {connected ? (
              /* nothing to save for someone who can only look */
              !readOnly && (
                <span className="ml-1 whitespace-nowrap text-ink-faint max-lg:hidden">{t('canvas.autoSaved')}</span>
              )
            ) : (
              <span className="ml-1 whitespace-nowrap text-accent-ink">{t('canvas.reconnecting')}</span>
            )}
          </BarPill>
        </div>
        {/* the presence pill takes the bar's true centre from 1180px; below
            that the actions need it, so the pill sits in the room between the
            title and them, its status line truncating. A phone has no room. */}
        <div
          className={cn(
            'flex min-w-0 flex-1 justify-center max-sm:hidden min-[1180px]:absolute min-[1180px]:left-1/2 min-[1180px]:flex-none min-[1180px]:-translate-x-1/2',
            docked ? 'min-[1180px]:top-1' : 'min-[1180px]:top-3.5',
          )}
        >
          <LivePresence me={meFace} others={others} onRenameSelf={() => setRenaming(true)} />
        </div>
        {isWide ? (
          <div className="ml-auto flex flex-none items-center gap-2">
            <CanvasActionPills actions={actions} />
            {/* the bar's one black action — it opens the MCP connection modal;
                an agent connected through a view or comment link could not
                change anything, so readers are not offered it */}
            {!readOnly && (
              <Button
                variant="primary"
                className={cn(docked ? barPrimaryCompactBtn : barPrimaryBtn, 'shadow-ring')}
                onClick={openConnect}
              >
                <PlusIcon className="size-3.5" strokeWidth={1.4} />
                {t('canvas.connectAi')}
              </Button>
            )}
          </div>
        ) : (
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {!readOnly && (
              <Button
                variant="primary"
                className={cn(docked ? barPrimaryCompactBtn : barPrimaryBtn, 'shadow-ring')}
                onClick={openConnect}
              >
                <PlusIcon className="size-3.5" strokeWidth={1.4} />
                <span className="max-sm:hidden">{t('canvas.connectAi')}</span>
                <span className="sm:hidden">{t('canvas.connectAiShort')}</span>
              </Button>
            )}
            {isNarrow ? (
              <CanvasActionsMenu actions={actions} docked={docked} />
            ) : (
              <CanvasActionsSheet actions={actions} guest={guest} onOpenLayers={() => setShowMobileLayers(true)} />
            )}
          </div>
        )}
      </TopBar>

      {/* the canvas runs under the transparent top bar to the window's top
          edge; the floating chrome gets its own layer that starts below the
          bar, so every panel offset stays measured from there */}
      <div
        className={cn('overflow-hidden', mobileGuest ? 'relative min-h-0 flex-1' : 'absolute inset-0')}
        style={chromeVars}
      >
        <Stage
          onAddFrame={addFrame}
          insets={stageInsets}
          bounds={stageBounds}
          docked={docked}
          panelShortcuts={!isPhone && !layersOpen && <LayersRailToggle docked={docked} />}
          hideTools={mobileGuest && !!loadedCanvasId && guestSheetExpanded}
        />
        <div
          className={cn(
            'pointer-events-none absolute inset-x-0 bottom-0',
            isPhone ? 'top-14' : 'top-[50px]',
            uiHidden && 'hidden',
          )}
          /* panel offsets are measured from this layer, so moving it past
             the rulers moves every panel with it */
          style={rulerInset || docked ? { top: 'var(--chrome-top)', left: rulerInset } : undefined}
        >
          {/* a panel or card that fails outside its own Panel boundary takes
              the floating chrome down, not the board under it */}
          <ErrorBoundary>
            <div
              className={cn(
                'pointer-events-none absolute z-30 flex flex-col items-end gap-2 transition-[right] duration-150 [&>*]:pointer-events-auto',
                isPhone ? 'top-[56px] right-2 left-2' : 'top-3.5 right-[var(--chrome-right)]',
              )}
            >
              {pendingProposal && mutedProposal !== pendingProposal.id && !(agentsOpen && panelTab === 'memory') && (
                <div className="flex items-center rounded-pill bg-surface shadow-ring">
                  <Button
                    variant="bare"
                    className="h-8 pr-1 pl-3 text-label font-medium text-ink hover:bg-transparent hover:text-ink"
                    onClick={() => {
                      useStore.getState().setPanelTab('memory')
                      setAgentsOpen(true)
                    }}
                  >
                    <DoopMark size={12} /> {t('canvas.memorySuggestionReview')}
                  </Button>
                  <Button
                    variant="bare"
                    size="icon-sm"
                    className="mr-1 size-6 rounded-row text-ink-faint"
                    title={t('canvas.hideForNow')}
                    aria-label={t('canvas.hideForNow')}
                    onClick={() => setMutedProposal(pendingProposal.id)}
                  >
                    <XIcon className="size-3" />
                  </Button>
                </div>
              )}
              {decisionToast && (
                <Button
                  variant="bare"
                  className="max-w-full items-center gap-2.5 whitespace-normal rounded-card bg-surface px-3.5 py-2.5 text-left font-normal shadow-pop transition-shadow hover:bg-surface hover:shadow-ring-hover sm:max-w-[320px] [&_svg]:text-ink-soft"
                  title={t('canvas.openMemory')}
                  onClick={() => {
                    useStore.getState().setPanelTab('memory')
                    setAgentsOpen(true)
                    setDecisionToast(null)
                  }}
                >
                  <BrainIcon className="size-4" />
                  <span>
                    <b className="block text-body font-medium text-ink">{t('canvas.savedToMemory')}</b>
                    <span className="mt-[1px] block text-label text-ink-soft">{decisionToast}</span>
                  </span>
                </Button>
              )}
            </div>
            {/* the presence pill in the bar already carries each agent's status
                line; this per-agent stack is only for windows too narrow for it */}
            <WorkingNow style={{ left: chrome.left }} className="min-[1180px]:hidden" />
            {!readOnly && (
              <ErrorBoundary>
                <Onboarding canvasId={canvasId} />
              </ErrorBoundary>
            )}
            {onboardingAsk.survey}
            {!mobileGuest && <AccessBanner guest={guest} onSignUp={onSignUp} onSignIn={onSignIn} />}
            {!isPhone && layersOpen && (
              <LayersPanel
                onAddFrame={addFrame}
                surface={panelSurface}
                resize={{
                  label: t('canvas.resizeLayers'),
                  edge: 'right',
                  width: layersWidth,
                  min: LAYERS_MIN,
                  max: panels.layersMax,
                  /* the other panel keeps the width it shows, not a larger saved
                       one the window had squeezed */
                  onResize: (layers) =>
                    setPanelWidths((widths) => ({ layers, agents: agentsOpen ? panels.agents : widths.agents })),
                }}
              />
            )}
            {isPhone && !agentsOpen && !guest && (
              <MobilePanelTabs
                onOpen={(tab) => {
                  useStore.getState().setPanelTab(tab)
                  setAgentsOpen(true)
                }}
              />
            )}
            {templatesShown && (
              <FrameTemplatesPanel
                surface={panelSurface}
                style={{ right: isPhone ? EDGE : chrome.properties }}
                insets={stageInsets}
              />
            )}
            {!isPhone && !templatesShown && !readOnly && panelElement && !deferPanel && (
              <SelectedFrame>
                {(frame) => (
                  <ElementPanel
                    /* never keyed: picking the next element, in this frame or
                       another, swaps the values in place instead of remounting */
                    frame={frame}
                    selector={panelElement.selector}
                    surface={panelSurface}
                    style={{ right: chrome.properties }}
                  />
                )}
              </SelectedFrame>
            )}
            {!isPhone && !templatesShown && !readOnly && inspectorOpen && !panelElement && !deferPanel && (
              <SelectedFrame>
                {(frame) => <Inspector frame={frame} surface={panelSurface} style={{ right: chrome.properties }} />}
              </SelectedFrame>
            )}
            {!isPhone && pageShown && <PagePanel surface={panelSurface} style={{ right: chrome.properties }} />}
            {!isPhone && agentsOpen && (
              <ActivityPanel
                canvasId={canvasId}
                onClose={() => setAgentsOpen(false)}
                surface={panelSurface}
                style={{ right: docked ? 0 : EDGE }}
                resize={{
                  label: t('canvas.resizeAgents'),
                  edge: 'left',
                  width: agentsWidth,
                  min: AGENTS_MIN,
                  max: panels.agentsMax,
                  onResize: (agents) =>
                    setPanelWidths((widths) => ({ agents, layers: layersOpen ? panels.layers : widths.layers })),
                }}
              />
            )}
            {!isPhone && (
              <SideRail
                style={{ right: chrome.island }}
                docked={docked}
                agentsOpen={agentsOpen}
                onToggleAgents={() => setAgentsOpen(!agentsOpen)}
                inspectorOpen={propertiesShown}
                inspectorAvailable={!readOnly}
                inspectTarget={frameSelected ? (elementPicked ? 'element' : 'frame') : 'page'}
                onToggleInspector={() => {
                  const s = useStore.getState()
                  if (!frameSelected) {
                    s.setPagePanelOpen(!pageShown)
                    return
                  }
                  if (propertiesShown) {
                    /* the element panel and the inspector share the slot —
                       hiding it closes whichever is showing */
                    s.closeProperties()
                  } else if (elementPicked) s.openElementPanel()
                  else s.openInspector()
                }}
                guest={guest}
              />
            )}
          </ErrorBoundary>
        </div>
      </div>

      {guest && loadedCanvasId && (
        <MobileGuestSheet
          launcherVisible={mobileGuest && !uiHidden}
          expanded={guestSheetExpanded}
          onExpandedChange={setGuestSheetExpanded}
        />
      )}
      {isPhone && (
        <>
          <Sheet open={showMobileLayers && !uiHidden} onOpenChange={showLayersSheet}>
            <SheetContent
              side="bottom"
              showCloseButton={false}
              /* the first focusable is the panel's close button, whose
                 tooltip would pop on the sheet's auto-focus; the finger is
                 the focus on a phone anyway */
              onOpenAutoFocus={(e) => e.preventDefault()}
              className="max-h-[calc(100svh-56px)] gap-0 overflow-hidden rounded-t-panel border-line bg-surface p-0 shadow-pop data-[side=bottom]:h-[min(78svh,680px)]"
            >
              <SheetTitle className="sr-only">{t('canvas.layers')}</SheetTitle>
              <LayersPanel onAddFrame={addFrame} surface="inline" onClose={() => showLayersSheet(false)} />
            </SheetContent>
          </Sheet>
          {/* ⌘. closes both sheets (and their backdrops) for the moment only:
              the open state they read from is untouched, so they are back
              as they were when ⌘. restores the chrome */}
          <Sheet
            open={!templatesShown && !readOnly && frameSelected && inspectorOpen && !deferPanel && !uiHidden}
            /* closing the sheet keeps the frame selected: tapping its name
               brings the properties back, as it first opened them */
            onOpenChange={(open) => {
              if (!open) useStore.getState().setInspectorOpen(false)
            }}
          >
            <SheetContent
              side="bottom"
              showCloseButton={false}
              /* no focus ring on the first tab or field as the sheet rises,
                 as in the Layers sheet: the finger is the focus on a phone */
              onOpenAutoFocus={(e) => e.preventDefault()}
              className="max-h-[calc(100svh-56px)] gap-0 overflow-hidden rounded-t-panel border-line bg-surface p-0 shadow-pop data-[side=bottom]:h-[min(78svh,680px)]"
            >
              <SheetTitle className="sr-only">{t('canvas.frameInspector')}</SheetTitle>
              <SelectedFrame>{(frame) => <Inspector frame={frame} surface="inline" />}</SelectedFrame>
            </SheetContent>
          </Sheet>
          <Sheet open={agentsOpen && !uiHidden} onOpenChange={setAgentsOpen}>
            <SheetContent
              side="bottom"
              showCloseButton={false}
              /* no focus ring on the first tab or field as the sheet rises,
                 as in the Layers sheet: the finger is the focus on a phone */
              onOpenAutoFocus={(e) => e.preventDefault()}
              className="max-h-[calc(100svh-56px)] gap-0 overflow-hidden rounded-t-panel border-line bg-surface p-0 shadow-pop data-[side=bottom]:h-[min(78svh,680px)]"
            >
              <SheetTitle className="sr-only">{t('canvas.canvasActivity')}</SheetTitle>
              <ActivityPanel canvasId={canvasId} onClose={() => setAgentsOpen(false)} surface="inline" />
            </SheetContent>
          </Sheet>
        </>
      )}

      {renaming && <RenameSelfModal current={me.name} onClose={() => setRenaming(false)} />}
      {/* ?connect=1 and ?import=1 can ask for these on any link; only an editor gets them */}
      {showConnect && editorReady && <ConnectModal canvasId={canvasId} onClose={() => setShowConnect(false)} />}
      {presenting && <PresentMode frameId={presenting} onClose={() => setPresenting(null)} />}
      {paletteOpen && (
        <CommandPalette
          onClose={() => setPaletteOpen(false)}
          onAsk={
            guest || readOnly
              ? null
              : (prompt) => {
                  useStore.getState().setComposerDraft(canvasId, prompt)
                  openAgent()
                }
          }
        />
      )}
      {shortcutsOpen && <ShortcutsSheet onClose={() => setShortcutsOpen(false)} />}
      {linkOpen && <LinkDialog onClose={() => setLinkOpen(false)} />}
      {historyFrame && <FrameHistoryModal frame={historyFrame} onClose={() => setHistoryFrame(null)} />}
      <Input
        ref={placeImageRef}
        type="file"
        accept="image/*,.svg,.pdf,application/pdf"
        multiple
        hidden
        tabIndex={-1}
        aria-hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])]
          e.target.value = ''
          const incoming = splitIncoming(files)
          if (!hasIncoming(incoming)) return
          pasteFilesCentered(canvasId, incoming).catch((err: Error) => {
            showToast(translate('canvas.pasteImageFailed', { error: err.message }))
            noteEditFailed('Couldn’t place the files', { error: err, canvasId, shown: true })
          })
        }}
      />
      {showShare && (
        <CanvasShare
          canvasId={canvasId}
          onClose={() => setShowShare(false)}
          onCopied={() => {
            setShowShare(false)
            showToast(t('canvas.linkCopied'))
          }}
        />
      )}
      {limitWall && (
        <LimitWall
          canvasId={canvasId}
          onClose={() => useStore.getState().setLimitWall(false)}
          onOpenConnect={() => {
            useStore.getState().setLimitWall(false)
            posthog.capture('agent_connection_opened')
            setShowConnect(true)
          }}
        />
      )}
      {exporting && (
        <ExportModal
          readOnly={readOnly}
          frames={exporting.frames}
          initialSelection={exporting.selected}
          onClose={() => setExporting(null)}
        />
      )}
      {showImport && editorReady && (
        <ImportModal
          canvasId={canvasId}
          installPass={ghInstallPass}
          installError={ghInstallError}
          initialSource={importRequested && importRequested !== '1' ? importRequested : null}
          onClose={() => {
            setShowImport(false)
            setGhInstallPass(null)
          }}
          onDone={(frameIds, failedCount) => {
            setShowImport(false)
            select(frameIds[0] ?? null)
            const imported = t('canvas.itemsImported', { count: frameIds.length })
            showToast(failedCount ? t('canvas.importedWithFailures', { imported, failed: failedCount }) : imported)
          }}
          onImporting={(frameCount) => {
            setShowImport(false)
            showToast(t('canvas.framesImporting', { count: frameCount }))
          }}
          onQueued={(cardCount, runner) => {
            setShowImport(false)
            setGhInstallPass(null)
            showToast(
              runner.kind === 'plan'
                ? t(runner.online ? 'canvas.cardsQueuedPlan' : 'canvas.cardsQueuedPlanOffline', { count: cardCount })
                : t('canvas.cardsQueued', { count: cardCount }),
            )
          }}
          onConnectAgent={() => {
            posthog.capture('agent_connection_opened')
            setShowConnect(true)
          }}
        />
      )}
      {updateReady ? (
        <Toast>
          {t('canvas.appUpdated')}
          <ToastAction onClick={() => location.reload()}>{t('canvas.reload')}</ToastAction>
        </Toast>
      ) : toast ? (
        <Toast>{toast}</Toast>
      ) : null}
      <NoticeToast notice={!updateReady && !toast ? storeNotice : null} />
      <CardFailureNotices />
    </div>
  )
}

/** Your display name, the identity on your cursor and in the feed. It lives on
 *  the account, so saving it updates the account and rejoins the canvas. */
function RenameSelfModal({ current, onClose }: { current: string; onClose: () => void }) {
  const t = useT()
  const [draft, setDraft] = useState(current)
  const [busy, setBusy] = useState(false)
  const clean = draft.trim()

  function save() {
    if (!clean || clean === current || busy) return onClose()
    setBusy(true)
    authClient.updateUser({ name: clean }).then(
      () => {
        setName(clean)
        location.reload()
      },
      (err: unknown) => {
        console.error(err)
        setBusy(false)
      },
    )
  }

  return (
    <Modal size="sm" onClose={onClose}>
      <>
        <ModalTitle>{t('canvas.displayNameTitle')}</ModalTitle>
        <ModalLede>{t('canvas.displayNameLede')}</ModalLede>
        <Field className="mt-5" label={t('canvas.name')} labelVariant="form" htmlFor="display-name">
          <Input
            id="display-name"
            autoFocus
            value={draft}
            maxLength={60}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && save()}
          />
        </Field>
        <ModalActions>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" disabled={busy || !clean || clean === current} onClick={save}>
            {busy ? t('canvas.saving') : t('canvas.saveName')}
          </Button>
        </ModalActions>
      </>
    </Modal>
  )
}

/* The id badge in the bar opens a menu that copies the id (what agents hand
   the MCP tools) or the canvas link. */
function CanvasIdMenu({ canvasId, onCopied }: { canvasId: string; onCopied: (msg: string) => void }) {
  const t = useT()
  async function copy(text: string, msg: string) {
    try {
      await navigator.clipboard.writeText(text)
      onCopied(msg)
    } catch {
      onCopied(t('canvas.copyFailed'))
    }
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* Pressable forwards the trigger's ref (Badge does not), so the menu
            anchors to the badge and focus returns to it on close */}
        <Pressable
          layout="inline"
          focus="ring"
          aria-label={t('canvas.canvasIdMenu')}
          title={t('canvas.canvasIdTitle')}
          className={cn(badgeVariants({ interactive: true }), 'max-md:hidden data-[state=open]:bg-current/10')}
        >
          {canvasId}
        </Pressable>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="start" width="sm">
        <DropdownMenuItem onSelect={() => void copy(canvasId, t('canvas.idCopied'))}>
          <CopyIcon size="rail" />
          {t('canvas.copyId')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void copy(`${location.origin}/c/${canvasId}`, t('canvas.linkCopied'))}>
          <LinkIcon size="rail" />
          {t('canvas.copyLink')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/* The canvas title doubles as its rename field. */
function CanvasName({ readOnly }: { readOnly: boolean }) {
  const name = useStore((s) => s.canvas?.name)
  /* the last name the server took, and how many renames are still on their way to it */
  const saved = useRef<{ id: string; name: string; pending: number } | null>(null)
  return (
    <TopBarTitle
      pill
      readOnly={readOnly}
      loading={name === undefined}
      value={name ?? ''}
      onCommit={(next) => {
        const s = useStore.getState()
        const id = s.canvas?.id
        if (!id) return
        if (saved.current?.id !== id || saved.current.pending === 0)
          saved.current = { id, name: s.canvas?.name ?? '', pending: 0 }
        const track = saved.current
        track.pending++
        void api
          .renameCanvas(id, next)
          .then(
            () => {
              track.name = next
            },
            (err: unknown) => {
              /* the name on screen is what was saved: put the saved one back, unless it was renamed again */
              const now = useStore.getState()
              if (now.canvas?.id === id && now.canvas.name === next) now.renameCanvasLocal(track.name)
              tellEditFailed(translate('home.renameFailed'), { error: err, canvasId: id })
            },
          )
          .finally(() => track.pending--)
        s.renameCanvasLocal(next)
      }}
    />
  )
}

/* The selected frame, read here and not in CanvasPage: a drag or resize
   replaces it on every step, and only the panel showing it should redraw. */
function SelectedFrame({ children }: { children: (frame: Frame) => ReactNode }) {
  const frame = useStore((s) => s.canvas?.frames.find((f) => f.id === s.selectedId))
  return frame ? children(frame) : null
}

/* The share modal, which reads the whole canvas only while it is open. */
function CanvasShare({ canvasId, onClose, onCopied }: { canvasId: string; onClose: () => void; onCopied: () => void }) {
  const canvas = useStore((s) => s.canvas)
  if (!canvas) return null
  return (
    <ShareModal
      key={canvas.id}
      canvas={canvas}
      onChange={(patch) => {
        const current = useStore.getState().canvas
        if (current?.id === canvasId) useStore.getState().setCanvas({ ...current, ...patch })
      }}
      onClose={onClose}
      onCopied={onCopied}
    />
  )
}
