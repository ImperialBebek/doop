import { resolveColorToken, type DesignToken } from '../../shared/designTokens'
import type { CanvasSection } from '../../shared/types'
import { parseColor, parseHex, swatchValue, toHex } from './colorModel'

export function sectionSwatch(hex: string | undefined, opacity: number) {
  const rgb = hex && parseHex(hex)
  return rgb ? swatchValue({ ...rgb, a: opacity / 100 }) : null
}

export function sectionToken(tokens: readonly DesignToken[] | undefined, name: string | undefined) {
  const paint = parseColor(resolveColorToken(tokens, name))
  if (!paint) return null
  return { hex: toHex(paint), opacity: paint.a < 1 ? Math.round(paint.a * 100) : undefined }
}

export function sectionPaint(section: CanvasSection, tokens?: readonly DesignToken[]) {
  const fill = sectionToken(tokens, section.colorToken)
  const border = sectionToken(tokens, section.strokeToken)
  const color = fill?.hex ?? section.color
  const stroke = border?.hex ?? section.stroke
  const tokenOpacity = fill ? fill.opacity : section.colorToken ? section.colorTokenOpacity : undefined
  const fillOpacity = section.fillOpacity ?? tokenOpacity ?? (color ? 16 : 5)
  return { color, stroke, fillOpacity, tokenOpacity }
}
