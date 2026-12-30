import { useEffect, useState, type CSSProperties } from 'react'
import { useT } from '../../lib/i18n'
import { usePanelLayout } from '../../lib/panelLayout'
import { AGENTS_MIN, LAYERS_MIN, fitPanelWidths } from '../../lib/panelWidths'
import { useStore } from '../../lib/store'
import { NO_INSETS, type StageInsets } from '../../lib/viewFit'
import { RULER_PX } from '../Rulers'
import type { PanelResize } from '../ui/panel'
import { chromeLayout, type ChromeOffsets } from './chromeLayout'

/* the bar's height on desktop */
const BAR_H = 50
/* the docked bar is a flat strip, so it can sit a little tighter */
const DOCKED_BAR_H = 44
/* how far what floats over the canvas keeps from a docked column */
const FLOAT_GAP = 10
/* the narrowest stage docked panels squeeze it to, while their minimums allow */
const DOCKED_STAGE_MIN = 320
const LAYERS_W = 264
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

/* the two resizable panels' widths as last dragged, kept in this browser */
function usePanelWidths() {
  const [panelWidths, setPanelWidths] = useState(readPanelWidths)
  useEffect(() => {
    try {
      localStorage.setItem(PANEL_WIDTH_KEY, JSON.stringify(panelWidths))
    } catch {
      /* Resizing still works when preferences cannot be saved. */
    }
  }, [panelWidths])
  return [panelWidths, setPanelWidths] as const
}

function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const updateWidth = () => setWidth(window.innerWidth)
    window.addEventListener('resize', updateWidth)
    return () => window.removeEventListener('resize', updateWidth)
  }, [])
  return width
}

export interface CanvasChrome {
  /** docked panels: the stage sits between the columns, under a solid bar */
  docked: boolean
  offsets: ChromeOffsets
  /** how far the bar and the floating chrome step in past the rulers */
  rulerInset: number
  vars: CSSProperties
  /** what the chrome covers of the stage, which spans the whole window */
  insets: StageInsets
  /** docked, the gap the stage fills between the bar and the columns */
  bounds: StageInsets | undefined
  layersResize: PanelResize
  agentsResize: PanelResize
}

/** Where the bar, the panels and the stage sit, for the panels that are open. `uiHidden`: ⌘. has the
 *  canvas with nothing over it. */
export function useCanvasChrome({
  isPhone,
  layersOpen,
  agentsOpen,
  propertiesShown,
  uiHidden,
}: {
  isPhone: boolean
  layersOpen: boolean
  agentsOpen: boolean
  propertiesShown: boolean
  uiHidden: boolean
}): CanvasChrome {
  const t = useT()
  const [panelWidths, setPanelWidths] = usePanelWidths()
  const viewport = useWindowWidth()
  /* ⇧R docks the rulers on the canvas's top and left edges; the bar and the
     floating chrome step in past them (the same test Stage draws them by) */
  const rulersShown = useStore((s) => s.rulers && !s.uiHidden) && !isPhone
  const docked = usePanelLayout() === 'docked' && !isPhone
  /* docked, the rulers sit on the stage's own edges inside the columns, so
     nothing steps in past them */
  const rulerInset = rulersShown && !docked ? RULER_PX : 0

  const open = { layersOpen, propertiesShown, agentsOpen, docked }
  const fixed = chromeLayout({ ...open, layersWidth: 0, agentsWidth: 0 })
  const panels = fitPanelWidths({
    saved: panelWidths,
    viewport,
    /* docked, the panels squeeze the stage itself, so it keeps a usable width */
    reserved: fixed.left + fixed.right + rulerInset + (docked ? DOCKED_STAGE_MIN : 0),
    layersOpen,
    agentsOpen,
  })
  const offsets = chromeLayout({ ...open, layersWidth: panels.layers, agentsWidth: panels.agents })
  const floatGap = docked ? FLOAT_GAP : 0

  return {
    docked,
    offsets,
    rulerInset,
    vars: {
      '--chrome-top': isPhone ? '0px' : `${(docked ? DOCKED_BAR_H : BAR_H) + rulerInset}px`,
      '--rail-left': `${offsets.toolRail + rulerInset}px`,
      /* The checklist lives in the overlay that already starts past the rulers. */
      '--checklist-left': `${offsets.toolRail}px`,
      /* what floats over the canvas (the zoom pill, toasts) keeps clear of a
         docked column's edge */
      '--chrome-left': `${offsets.left + floatGap}px`,
      '--chrome-right': `${offsets.right + floatGap}px`,
    } as CSSProperties,
    /* phones open their panels as sheets over everything */
    insets:
      isPhone || uiHidden || docked
        ? NO_INSETS
        : { top: BAR_H + rulerInset, right: offsets.right, bottom: 0, left: offsets.left + rulerInset },
    /* ⌘. gives the stage the whole window back */
    bounds:
      docked && !uiHidden ? { top: DOCKED_BAR_H, right: offsets.right, bottom: 0, left: offsets.left } : undefined,
    /* the other panel keeps the width it shows, not a larger saved one the window had squeezed */
    layersResize: {
      label: t('canvas.resizeLayers'),
      edge: 'right',
      width: panels.layers,
      min: LAYERS_MIN,
      max: panels.layersMax,
      onResize: (layers) =>
        setPanelWidths((widths) => ({ layers, agents: agentsOpen ? panels.agents : widths.agents })),
    },
    agentsResize: {
      label: t('canvas.resizeAgents'),
      edge: 'left',
      width: panels.agents,
      min: AGENTS_MIN,
      max: panels.agentsMax,
      onResize: (agents) =>
        setPanelWidths((widths) => ({ agents, layers: layersOpen ? panels.layers : widths.layers })),
    },
  }
}
