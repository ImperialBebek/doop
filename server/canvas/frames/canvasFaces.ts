import { withCanvasSupplies, type CanvasSupplies } from '../../../shared/frameCommands.ts'
import type { Canvas } from '../../../shared/types.ts'
import { env } from '../../env.ts'
import { fontsForCanvas } from '../../assets/fonts.ts'
import { warmHostedIcons } from '../../assets/iconProxy.ts'
import { store } from '../store.ts'

/** A document with what the canvas supplies to every frame: the values of the
 *  design tokens it names (shared/designTokens.ts), the @font-face rules for the
 *  library fonts it uses (shared/fonts.ts) and the stylesheet link for the hosted
 *  fonts it names (shared/webFonts.ts), so naming a token or a family is all it takes.
 *  Its Iconify hotlinks point at Doop's copies, which start downloading now. */
export function withCanvasFaces(canvasId: string, html: string): string {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return html
  const finished = withCanvasSupplies(html, canvasSupplies(canvas))
  warmHostedIcons(finished)
  return finished
}

/** What this canvas supplies to the frames written on it (shared/frameCommands.ts). A canvas
 *  actor keeps the tokens and themes itself and is handed the fonts (server/canvas/actor/actorDryRun.ts). */
export function canvasSupplies(canvas: Canvas): CanvasSupplies {
  return {
    tokens: canvas.tokens ?? [],
    themes: canvas.tokenThemes ?? [],
    fonts: fontsForCanvas(canvas),
    iconOrigin: env.BETTER_AUTH_URL,
  }
}
