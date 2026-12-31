import type { ReactNode } from 'react'
import { useOnboardingAsk } from '../../hooks/use-onboarding'
import { authClient } from '../../lib/auth'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { AccessBanner } from '../AccessBanner'
import { ActivityPanel } from '../ActivityPanel'
import { ElementPanel } from '../ElementPanel'
import { FrameTemplatesPanel } from '../FrameTemplatesPanel'
import { Inspector } from '../Inspector'
import { SectionPanel } from '../SectionPanel'
import { LayersPanel } from '../LayersPanel'
import { Onboarding } from '../Onboarding'
import { PagePanel } from '../PagePanel'
import { MobilePanelTabs, SideRail } from '../SideRail'
import { WorkingNow } from '../WorkingNow'
import { ErrorBoundary } from '../ui/error-boundary'
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet'
import { EDGE } from './chromeLayout'
import { MemoryToast } from './MemoryToast'
import { SelectedFrame } from './SelectedFrame'
import type { CanvasChrome } from './useCanvasChrome'
import type { Properties } from './usePropertiesSlot'

/** The chrome that floats over the canvas (or docks beside it) under the bar: Layers, the properties
 *  slot, Agents, the icon rail and what tells of them. A phone opens the panels as sheets (PhoneSheets). */
export function CanvasPanels({
  canvasId,
  guest,
  readOnly,
  isPhone,
  hidden,
  layersOpen,
  agentsOpen,
  properties,
  chrome,
  onAddFrame,
  onSignUp,
  onSignIn,
}: {
  canvasId: string
  guest: boolean
  readOnly: boolean
  isPhone: boolean
  hidden: boolean
  layersOpen: boolean
  agentsOpen: boolean
  properties: Properties
  chrome: CanvasChrome
  onAddFrame: () => void
  onSignUp?: () => void
  onSignIn?: () => void
}) {
  const setAgentsOpen = useStore((s) => s.setAgentsOpen)
  const { data: session } = authClient.useSession()
  /* sign-up lands here, on the first canvas, so the questionnaire asks here too */
  const onboardingAsk = useOnboardingAsk(session?.user.id)
  const { docked, offsets, rulerInset } = chrome
  const { slot } = properties
  const surface = docked ? 'docked' : 'floating'
  const slotStyle = { right: offsets.properties }

  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-x-0 bottom-0',
        isPhone ? 'top-14' : 'top-[50px]',
        hidden && 'hidden',
      )}
      /* panel offsets are measured from this layer, so moving it past
         the rulers moves every panel with it */
      style={rulerInset || docked ? { top: 'var(--chrome-top)', left: rulerInset } : undefined}
    >
      {/* a panel or card that fails outside its own Panel boundary takes
          the floating chrome down, not the board under it */}
      <ErrorBoundary>
        <MemoryToast isPhone={isPhone} />
        {/* the presence pill in the bar already carries each agent's status
            line; this per-agent stack is only for windows too narrow for it */}
        <WorkingNow style={{ left: offsets.left }} className="min-[1180px]:hidden" />
        {!readOnly && (
          <ErrorBoundary>
            <Onboarding canvasId={canvasId} />
          </ErrorBoundary>
        )}
        {onboardingAsk.survey}
        {!(guest && isPhone) && <AccessBanner guest={guest} onSignUp={onSignUp} onSignIn={onSignIn} />}
        {!isPhone && layersOpen && (
          <LayersPanel onAddFrame={onAddFrame} surface={surface} resize={chrome.layersResize} />
        )}
        {isPhone && !agentsOpen && !guest && (
          <MobilePanelTabs
            onOpen={(tab) => {
              useStore.getState().setPanelTab(tab)
              setAgentsOpen(true)
            }}
          />
        )}
        {slot?.kind === 'templates' && (
          <FrameTemplatesPanel
            surface={surface}
            style={{ right: isPhone ? EDGE : offsets.properties }}
            insets={chrome.insets}
          />
        )}
        {!isPhone && slot?.kind === 'element' && (
          <SelectedFrame>
            {(frame) => (
              <ElementPanel
                /* never keyed: picking the next element, in this frame or
                   another, swaps the values in place instead of remounting */
                frame={frame}
                selector={slot.selector}
                surface={surface}
                style={slotStyle}
              />
            )}
          </SelectedFrame>
        )}
        {!isPhone && slot?.kind === 'section' && (
          <SectionPanel readOnly={readOnly} surface={surface} style={slotStyle} />
        )}
        {!isPhone && slot?.kind === 'frame' && (
          <SelectedFrame>{(frame) => <Inspector frame={frame} surface={surface} style={slotStyle} />}</SelectedFrame>
        )}
        {!isPhone && slot?.kind === 'page' && <PagePanel surface={surface} style={slotStyle} />}
        {!isPhone && agentsOpen && (
          <ActivityPanel
            canvasId={canvasId}
            onClose={() => setAgentsOpen(false)}
            surface={surface}
            style={{ right: docked ? 0 : EDGE }}
            resize={chrome.agentsResize}
          />
        )}
        {!isPhone && (
          <SideRail
            style={{ right: offsets.island }}
            docked={docked}
            agentsOpen={agentsOpen}
            onToggleAgents={() => setAgentsOpen(!agentsOpen)}
            inspectorOpen={slot !== null}
            inspectorAvailable={!readOnly}
            inspectTarget={properties.target}
            onToggleInspector={properties.toggle}
            guest={guest}
          />
        )}
      </ErrorBoundary>
    </div>
  )
}

/** The same panels on a phone, as sheets over everything. ⌘. closes them (and their backdrops) for the
 *  moment only: the open state they read from is untouched, so they are back as they were when ⌘. restores the chrome. */
export function PhoneSheets({
  canvasId,
  hidden,
  layersOpen,
  agentsOpen,
  inspectorOpen,
  readOnly,
  onLayersOpen,
  onAddFrame,
}: {
  canvasId: string
  hidden: boolean
  layersOpen: boolean
  agentsOpen: boolean
  inspectorOpen: boolean
  readOnly: boolean
  onLayersOpen: (open: boolean) => void
  onAddFrame: () => void
}) {
  const t = useT()
  const setAgentsOpen = useStore((s) => s.setAgentsOpen)
  const sectionSelected = useStore((s) => !!s.selectedSectionId)
  return (
    <>
      <PhoneSheet title={t('canvas.layers')} open={layersOpen && !hidden} onOpenChange={onLayersOpen}>
        <LayersPanel onAddFrame={onAddFrame} surface="inline" onClose={() => onLayersOpen(false)} />
      </PhoneSheet>
      <PhoneSheet
        title={sectionSelected ? t('stage.sectionProperties') : t('canvas.frameInspector')}
        open={inspectorOpen && !hidden}
        /* closing the sheet keeps the frame selected: tapping its name
           brings the properties back, as it first opened them */
        onOpenChange={(open) => {
          if (!open) useStore.getState().setInspectorOpen(false)
        }}
      >
        {sectionSelected ? (
          <SectionPanel readOnly={readOnly} surface="inline" />
        ) : (
          <SelectedFrame>{(frame) => <Inspector frame={frame} surface="inline" />}</SelectedFrame>
        )}
      </PhoneSheet>
      <PhoneSheet title={t('canvas.canvasActivity')} open={agentsOpen && !hidden} onOpenChange={setAgentsOpen}>
        <ActivityPanel canvasId={canvasId} onClose={() => setAgentsOpen(false)} surface="inline" />
      </PhoneSheet>
    </>
  )
}

function PhoneSheet({
  title,
  open,
  onOpenChange,
  children,
}: {
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        /* the first focusable is the panel's close button, whose
           tooltip would pop on the sheet's auto-focus, and a field would
           wear a focus ring; the finger is the focus on a phone anyway */
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="max-h-[calc(100svh-56px)] gap-0 overflow-hidden rounded-t-panel border-line bg-surface p-0 shadow-pop data-[side=bottom]:h-[min(78svh,680px)]"
      >
        <SheetTitle className="sr-only">{title}</SheetTitle>
        {children}
      </SheetContent>
    </Sheet>
  )
}
