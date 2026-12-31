import { useEffect, useEffectEvent } from 'react'
import { useStore } from '../../lib/store'
import { NO_CANVAS, onViewCommand, syncViewMenu, type ViewCommand } from '../../lib/viewMenu'

/** The desktop shell's View menu: its toggles act here, and it mirrors their state; leaving the canvas
 *  disables its canvas items. */
export function useViewMenu({
  presenting,
  agentsOpen,
  toggleHideUi,
}: {
  presenting: boolean
  agentsOpen: boolean
  toggleHideUi: () => void
}) {
  const rulers = useStore((s) => s.rulers)
  const layersOpen = useStore((s) => s.layersOpen)
  /* PresentMode keeps its chrome */
  const uiHidden = useStore((s) => s.uiHidden) && !presenting
  const hasSelection = useStore((s) => s.selectedIds.length > 0 || !!s.selectedSectionId)

  const run = useEffectEvent((command: ViewCommand) => {
    const s = useStore.getState()
    if (command === 'rulers') s.toggleRulers()
    else if (command === 'ui' && !presenting) toggleHideUi()
    else if (command === 'layers') s.setLayersOpen(!s.layersOpen)
    else if (command === 'agents') s.setAgentsOpen(!s.agentsOpen)
  })
  useEffect(() => onViewCommand((command) => run(command)), [])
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
}
