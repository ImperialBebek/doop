import type { MouseEvent as ReactMouseEvent } from 'react'
import { useT } from '../../lib/i18n'
import { usePageFramesIgnoringBoxes } from '../../lib/pages'
import { useStore, type State } from '../../lib/store'
import { cn } from '../../lib/utils'
import { BracesIcon, ComponentIcon, LayersIcon } from '../ui/icons'
import { Toolbar, ToolbarControl } from '../ui/toolbar'

/** The collapsed panel's three shortcuts, above the drawing tools. */
export function LayersRailToggle({ docked = false }: { docked?: boolean }) {
  const count = usePageFramesIgnoringBoxes().length
  const t = useT()
  function openTab(tab: State['layersTab'], event: ReactMouseEvent) {
    const s = useStore.getState()
    s.setLayersTab(tab)
    s.setLayersOpen(true)
    /* Keyboard focus follows the shortcut into the header and back on collapse. */
    if (event.detail === 0) {
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('[data-layers-tabs] [aria-selected="true"]')?.focus(),
      )
    }
  }
  return (
    <Toolbar
      aria-label={t('panels.layersRailAria')}
      orientation="vertical"
      className={cn('shrink-0', docked && 'rounded-none border-r border-b border-line-soft shadow-none')}
    >
      <ToolbarControl
        data-layers-shortcut="layers"
        label={t('panels.layersRailCount', { count })}
        side="right"
        onClick={(e) => openTab('layers', e)}
      >
        <LayersIcon />
      </ToolbarControl>
      <ToolbarControl
        data-layers-shortcut="components"
        label={t('components.title')}
        side="right"
        onClick={(e) => openTab('components', e)}
      >
        <ComponentIcon />
      </ToolbarControl>
      <ToolbarControl
        data-layers-shortcut="tokens"
        label={t('panels.layersTabTokens')}
        side="right"
        onClick={(e) => openTab('tokens', e)}
      >
        <BracesIcon />
      </ToolbarControl>
    </Toolbar>
  )
}
