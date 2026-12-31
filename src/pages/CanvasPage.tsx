import { useLayoutEffect, useRef, useState } from 'react'
import { CanvasDialogs } from '../components/canvas/CanvasDialogs'
import { CanvasPanels, PhoneSheets } from '../components/canvas/CanvasPanels'
import { CanvasTopBar } from '../components/canvas/CanvasTopBar'
import { useCanvasChrome } from '../components/canvas/useCanvasChrome'
import { useCanvasCommands } from '../components/canvas/useCanvasCommands'
import { useCanvasDialogs } from '../components/canvas/useCanvasDialogs'
import { useCanvasVisit } from '../components/canvas/useCanvasVisit'
import { usePropertiesSlot } from '../components/canvas/usePropertiesSlot'
import { useViewMenu } from '../components/canvas/useViewMenu'
import { CardFailureNotices } from '../components/CardFailureNotices'
import { LayersRailToggle } from '../components/layers/LayersRailToggle'
import { MobileGuestSheet } from '../components/MobileGuestSheet'
import { NoticeToast } from '../components/NoticeToast'
import { Stage } from '../components/Stage'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { AuthCard, AuthCardText, AuthScreen } from '../components/ui/screen'
import { Toast, ToastAction } from '../components/ui/toast'
import { useCanvasClipboard } from '../hooks/use-canvas-clipboard'
import { useCanvasDrop } from '../hooks/use-canvas-drop'
import { useCanvasKeyboard } from '../hooks/use-canvas-keyboard'
import { readCanvasLayout, subscribeCanvasLayout, useCanvasLayout } from '../hooks/use-mobile'
import { fileImportError, hasIncoming, pasteFilesCentered, splitIncoming } from '../lib/frameClipboard'
import { createCenteredFrame } from '../lib/framePlacement'
import { t as translate, useT } from '../lib/i18n'
import { navigate } from '../lib/navigate'
import { useStore } from '../lib/store'
import { noteEditFailed } from '../lib/tellEditFailed'
import { cn } from '../lib/utils'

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

/** An open canvas: the board (Stage) with its bar, panels and dialogs around it. The parts, and the hooks that decide
 *  what they show, are in src/components/canvas/. */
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
  const layout = useCanvasLayout()
  const isPhone = layout === 'phone'
  const mobileGuest = guest && isPhone
  const dialogs = useCanvasDialogs()
  const presenting = !!dialogs.open.presenting
  const { loaded, readOnly, editorReady } = useCanvasVisit({ canvasId, userId, guest })
  const canvasNotFound = useStore((s) => s.canvasNotFound)

  /* Agents is open on arrival in a wide window for anyone signed in: an editor
     gets the whole panel, a viewer or commenter its Comments tab alone
     (ActivityPanel). A guest has no panel at all. Layers starts as last chosen,
     or closed in a narrow window, and again each time the layout changes. */
  const agentsOpen = useStore((s) => s.agentsOpen) && !guest
  const layersOpen = useStore((s) => s.layersOpen)
  useLayoutEffect(() => {
    const s = useStore.getState()
    s.setAgentsOpen(readCanvasLayout() === 'wide')
    s.resetLayersOpen()
    return subscribeCanvasLayout(s.resetLayersOpen)
  }, [])
  const [guestSheetExpanded, setGuestSheetExpanded] = useState(true)
  const [layersSheet, setLayersSheet] = useState(false)
  /* closing the sheet ends the Find in it, as collapsing the panel does */
  function showLayersSheet(open: boolean) {
    setLayersSheet(open)
    if (!open) useStore.getState().closeFind()
  }

  const [toast, setToast] = useState<string | null>(null)
  function showToast(msg: string) {
    setToast(msg)
    window.setTimeout(() => setToast(null), 2000)
  }
  const storeNotice = useStore((s) => s.notice)
  const updateReady = useStore((s) => s.updateReady)

  useCanvasKeyboard(presenting)
  useCanvasClipboard(canvasId, setToast)
  useCanvasDrop(canvasId, setToast)
  const placeImageRef = useRef<HTMLInputElement>(null)
  const { openAgent, toggleHideUi } = useCanvasCommands({
    canvasId,
    guest,
    dialogs,
    placeImage: () => placeImageRef.current?.click(),
    onFind: () => {
      if (isPhone) setLayersSheet(true)
    },
    showToast,
  })
  useViewMenu({ presenting, agentsOpen, toggleHideUi })

  /* ⌘. — the canvas with nothing over it; PresentMode keeps its chrome. It hides the chrome (the bar, the panels, the
     toolbars) with display:none rather than unmounting it, so what it holds — a composer draft, the expanded layers, a
     scroll position — is exactly as it was when ⌘. brings it back. */
  const uiHidden = useStore((s) => s.uiHidden) && !presenting
  const properties = usePropertiesSlot({
    readOnly,
    editorReady,
    /* a narrow window has room for one side panel: the properties wait while
       Layers or Agents is open, and opening them from the rail closes those (the
       store's roomForPanel) */
    fits: layout !== 'narrow' || (!layersOpen && !agentsOpen),
  })
  const chrome = useCanvasChrome({
    isPhone,
    layersOpen,
    agentsOpen,
    propertiesShown: properties.slot !== null,
    uiHidden,
  })

  async function addFrame() {
    if (readOnly) return
    const n = (useStore.getState().canvas?.frames.length ?? 0) + 1
    const frame = await createCenteredFrame(canvasId, `Frame ${n}`, STARTER_HTML)
    useStore.getState().select(frame.id)
  }

  function placeFiles(files: File[]) {
    const incoming = splitIncoming(files)
    if (!hasIncoming(incoming)) return
    pasteFilesCentered(canvasId, incoming).catch((err: unknown) => {
      showToast(translate('canvas.pasteImageFailed', { error: fileImportError(err) }))
      noteEditFailed('Couldn’t place the files', { error: err, canvasId, shown: true })
    })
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
      <CanvasTopBar
        canvasId={canvasId}
        guest={guest}
        readOnly={readOnly}
        layout={layout}
        docked={chrome.docked}
        hidden={uiHidden}
        inset={chrome.rulerInset}
        dialogs={dialogs}
        onOpenLayers={() => setLayersSheet(true)}
        onCopied={showToast}
      />

      {/* the canvas runs under the transparent top bar to the window's top
          edge; the floating chrome gets its own layer that starts below the
          bar, so every panel offset stays measured from there */}
      <div
        className={cn('overflow-hidden', mobileGuest ? 'relative min-h-0 flex-1' : 'absolute inset-0')}
        style={chrome.vars}
      >
        <Stage
          onAddFrame={addFrame}
          insets={chrome.insets}
          bounds={chrome.bounds}
          docked={chrome.docked}
          panelShortcuts={!isPhone && !layersOpen && <LayersRailToggle docked={chrome.docked} />}
          hideTools={mobileGuest && loaded && guestSheetExpanded}
        />
        <CanvasPanels
          canvasId={canvasId}
          guest={guest}
          readOnly={readOnly}
          isPhone={isPhone}
          hidden={uiHidden}
          layersOpen={layersOpen}
          agentsOpen={agentsOpen}
          properties={properties}
          chrome={chrome}
          onAddFrame={addFrame}
          onSignUp={onSignUp}
          onSignIn={onSignIn}
        />
      </div>

      {guest && loaded && (
        <MobileGuestSheet
          launcherVisible={mobileGuest && !uiHidden}
          expanded={guestSheetExpanded}
          onExpandedChange={setGuestSheetExpanded}
        />
      )}
      {isPhone && (
        <PhoneSheets
          canvasId={canvasId}
          hidden={uiHidden}
          layersOpen={layersSheet}
          agentsOpen={agentsOpen}
          inspectorOpen={properties.inspectorShown}
          readOnly={readOnly}
          onLayersOpen={showLayersSheet}
          onAddFrame={addFrame}
        />
      )}
      <CanvasDialogs
        canvasId={canvasId}
        readOnly={readOnly}
        editorReady={editorReady}
        dialogs={dialogs}
        openAgent={openAgent}
        showToast={showToast}
      />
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
          placeFiles(files)
        }}
      />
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
