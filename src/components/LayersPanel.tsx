import { useEffect } from 'react'
import { useT } from '../lib/i18n'
import { libraryAttention, useCanvasLibrary } from '../lib/library'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { cn } from '../lib/utils'
import { ComponentsPanel } from './ComponentsPanel'
import { FindPanel } from './FindPanel'
import { LayerTree } from './layers/LayerTree'
import { useLayerTree } from './layers/useLayerTree'
import { PagesPanel } from './PagesPanel'
import { TokensSection } from './TokensPanel'
import { Button } from './ui/button'
import { Dot } from './ui/dot'
import { BracesIcon, ComponentIcon, LayersIcon, PanelCollapseIcon } from './ui/icons'
import {
  Panel,
  PanelBody,
  PanelClose,
  PanelHeader,
  PanelIconTab,
  PanelTabs,
  PanelTabsRoot,
  type PanelResize,
  type PanelSurface,
} from './ui/panel'
import { Tooltip } from './ui/tooltip'

export function LayersPanel({
  onAddFrame,
  surface = 'floating',
  onClose,
  resize,
}: {
  onAddFrame: () => void
  surface?: PanelSurface
  onClose?: () => void
  resize?: PanelResize
}) {
  /* Removing the panel under the pointer skips pointerleave. */
  useEffect(() => () => useStore.getState().setHoveredLayer(null), [])
  const tab = useStore((s) => s.layersTab)
  const setTab = useStore((s) => s.setLayersTab)
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const canvasId = useStore((s) => s.canvas?.id)
  const library = useCanvasLibrary(canvasId, !readOnly, tab === 'components')
  const attention = libraryAttention(library.status)
  const libraryWaits = !readOnly && attention.unpublished + attention.updates > 0
  const tree = useLayerTree()
  function collapsePanel(restoreFocus: boolean) {
    useStore.getState().setLayersOpen(false)
    if (restoreFocus) {
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-layers-shortcut="${tab}"]`)?.focus())
    }
  }
  const t = useT()
  const finding = useStore((s) => !!s.find)

  return (
    <Panel
      surface={surface}
      resize={resize}
      className={cn(
        surface === 'floating' && 'top-2.5 bottom-3.5 left-3.5 w-[264px]',
        surface === 'docked' && 'left-0 w-[264px] border-r',
      )}
    >
      {/* The tabs take the place of the shortcuts above the drawing tools. */}
      <PanelTabsRoot value={tab} onValueChange={(next) => setTab(next as typeof tab)} className="flex-none">
        <PanelHeader
          className="h-10 pl-2"
          onKeyDown={(event) => {
            if (surface === 'inline' || event.key !== 'Escape' || event.defaultPrevented) return
            event.preventDefault()
            event.stopPropagation()
            collapsePanel(true)
          }}
        >
          <PanelTabs data-layers-tabs aria-label={t('panels.layersTabsAria')}>
            <PanelIconTab value="layers" icon={<LayersIcon />} title={t('panels.layersTitle')}>
              {t('panels.layersTitle')}
            </PanelIconTab>
            <PanelIconTab
              value="components"
              icon={<ComponentIcon />}
              title={libraryWaits ? t('components.libraryTabWaiting') : t('components.title')}
              badge={
                libraryWaits ? (
                  <Dot size="sm" className="absolute top-0.5 right-0.5 text-brand" data-library-dot />
                ) : undefined
              }
            >
              {t('components.title')}
            </PanelIconTab>
            <PanelIconTab value="tokens" icon={<BracesIcon />} title={t('panels.layersTabTokens')}>
              {t('panels.layersTabTokens')}
            </PanelIconTab>
          </PanelTabs>
          {surface === 'inline' ? (
            <PanelClose label={t('common.close')} onClick={onClose} />
          ) : (
            <Tooltip label={t('panels.layersCollapsePanel')} side="bottom" align="end">
              <Button
                variant="bare"
                size="icon-sm"
                className="size-7 shrink-0 rounded-row text-ink-faint hover:bg-paper-deep hover:text-ink"
                aria-label={t('panels.layersCollapsePanel')}
                onClick={(event) => collapsePanel(event.detail === 0)}
              >
                <PanelCollapseIcon className="size-3.5" />
              </Button>
            </Tooltip>
          )}
        </PanelHeader>
      </PanelTabsRoot>
      {tab === 'components' && <ComponentsPanel shared={library} />}
      {tab === 'tokens' && (
        <PanelBody className="flex flex-col pb-2">
          <TokensSection />
        </PanelBody>
      )}
      {tab === 'layers' && finding && canvasId && <FindPanel key={canvasId} canvasId={canvasId} />}
      {tab === 'layers' && !(finding && canvasId) && (
        <>
          {/* Figma's order: the pages at the top, the frames of the active page
          under them */}
          {canvasId && (
            <PagesPanel
              key={canvasId}
              canvasId={canvasId}
              onFind={() => useStore.getState().openFind('find')}
              onSectionFocus={onClose}
            />
          )}
          <LayerTree tree={tree} onAddFrame={onAddFrame} />
        </>
      )}
    </Panel>
  )
}
