import { useStore } from '../../lib/store'

/** What the properties slot shows: frame templates (the Frame tool), a picked element, the selected
 *  frame, or the page's own settings. */
type PropertiesSlot =
  | { kind: 'templates' }
  | { kind: 'element'; selector: string }
  | { kind: 'frame' }
  | { kind: 'section' }
  | { kind: 'page' }
  | null

export interface Properties {
  slot: PropertiesSlot
  /** the frame Inspector is open, picked element or not: a phone's sheet has no element panel */
  inspectorShown: boolean
  /** what the rail's button opens the properties of */
  target: 'element' | 'frame' | 'section' | 'page'
  toggle: () => void
}

/** Which properties panel is open. `fits`: there is room for one beside the panels that are open. */
export function usePropertiesSlot({
  readOnly,
  editorReady,
  fits,
}: {
  readOnly: boolean
  editorReady: boolean
  fits: boolean
}): Properties {
  const sectionSelected = useStore((s) => !!s.selectedSectionId)
  const selectedId = useStore((s) => s.selectedId)
  /* whether a frame is selected; the frame itself is read by the panel that shows it (SelectedFrame) */
  const frameSelected = useStore((s) => !!s.selectedId && !!s.canvas?.frames.some((f) => f.id === s.selectedId))
  /* the panel only shows when a frame-name click (or deep link) opened it —
     selecting a frame by clicking its surface must not slide it in */
  const inspectorOpen = useStore((s) => s.inspectorOpen)
  /* the element panel takes the frame inspector's spot once a pick opens
     it; it follows the element selection until it is closed, and a person
     who closed it keeps it closed across picks (`propertiesClosed`) */
  const selectedElement = useStore((s) => s.selectedElement)
  const elementPanelOpen = useStore((s) => s.elementPanelOpen)
  const elementPicked = frameSelected && selectedElement?.frameId === selectedId
  /* with nothing selected the slot is the page's own settings, once opened
     from the rail, until closed */
  const pagePanelOpen = useStore((s) => s.pagePanelOpen)
  const frameToolActive = useStore((s) => s.tool === 'frame')
  /* a right-click that selected the frame keeps the Inspector out until the
     context menu closes — it would slide in right under the open menu */
  const deferred = useStore((s) => !!s.ctxMenu?.deferPanel) || !fits

  const templates = editorReady && frameToolActive && fits
  const free = !templates && !deferred
  const inspectorShown = free && (sectionSelected || (!readOnly && frameSelected)) && inspectorOpen

  function slotNow(): PropertiesSlot {
    if (templates) return { kind: 'templates' }
    if (!free) return null
    if (sectionSelected) return inspectorShown ? { kind: 'section' } : null
    if (readOnly) return null
    if (elementPanelOpen && elementPicked && selectedElement)
      return { kind: 'element', selector: selectedElement.selector }
    if (inspectorShown) return { kind: 'frame' }
    return !frameSelected && pagePanelOpen ? { kind: 'page' } : null
  }
  const slot = slotNow()

  return {
    slot,
    inspectorShown,
    target: sectionSelected ? 'section' : frameSelected ? (elementPicked ? 'element' : 'frame') : 'page',
    toggle: () => {
      const s = useStore.getState()
      if (!frameSelected && !sectionSelected) s.setPagePanelOpen(slot?.kind !== 'page')
      /* the element panel and the inspector share the slot —
         hiding it closes whichever is showing */
      else if (slot) s.closeProperties()
      else if (elementPicked) s.openElementPanel()
      else s.openInspector()
    },
  }
}
