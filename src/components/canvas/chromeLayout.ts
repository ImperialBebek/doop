export const EDGE = 14
const RAIL_W = 40
const INSPECTOR_W = 244

export interface ChromeOffsets {
  /** the tools' left edge */
  toolRail: number
  /** the properties slot's right edge */
  properties: number
  /** the icon islands' right edge */
  island: number
  /** what the chrome covers on each side */
  left: number
  right: number
}

export function chromeLayout({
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
}): ChromeOffsets {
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
