import { stopColor } from '../fill/gradient'
import { colorAlpha, colorWithAlpha, rgbToHex } from '../../lib/cssValues'
import type { ElementInfo, StylePatch } from '../../lib/frameBridge'

/** What the Fill and Stroke sections read: the layer's paint and the inline
 *  values its token bindings sit on. */
export type PaintInfo = Pick<ElementInfo, 'backgroundColor' | 'backgroundImage' | 'inline' | 'vector'>

/** The properties the Fill and Stroke sections write: SVG paint on a vector,
 *  the box's background and border elsewhere. */
export function paintProperties(info: Pick<ElementInfo, 'vector'>) {
  return info.vector ? { fill: 'fill', stroke: 'stroke' } : { fill: 'background-color', stroke: 'border-color' }
}

/* a color and its number (fill opacity, stroke width): the number's column
   fits "100 %" and a two-digit "12 px" whole, the same in every such row */
export const COLOR_ROW = 'grid grid-cols-[minmax(0,1fr)_72px] gap-1.5'

export function fillOf(info: PaintInfo) {
  const fillColor = info.vector ? info.vector.fill : info.backgroundColor
  const fill = rgbToHex(fillColor, true)
  const fillAlpha = info.vector && fillColor === 'none' ? 0 : colorAlpha(fillColor) * (info.vector?.fillOpacity ?? 1)
  return { fill, fillColor, fillAlpha }
}

export function fillPatch(info: PaintInfo, color: string | null, alpha: number): StylePatch {
  if (!info.vector) return { 'background-color': color ? colorWithAlpha(color, alpha) : 'transparent' }
  if (!color) return { fill: 'none' }
  return { fill: rgbToHex(color) ?? color, 'fill-opacity': String(Math.min(1, Math.max(0, alpha))) }
}

/** A color as the document has it: a translucent one keeps its alpha. */
export const colorLiteral = (color: string) =>
  color === 'none' || color.startsWith('url(') ? null : colorAlpha(color) < 1 ? color : (rgbToHex(color) ?? color)

export function swatchHex(current: string) {
  return colorAlpha(current) === 0 ? null : (stopColor(current)?.color ?? null)
}

export function replaceRgb(value: string | null, current: string) {
  const alpha = colorAlpha(current)
  return value && alpha > 0 && alpha < 1 ? colorWithAlpha(value, alpha) : value
}
