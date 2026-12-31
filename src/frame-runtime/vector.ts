import { px } from './cssValues'
import { patchStyle } from './inlineStyle'
import type { StylePatch } from './types'
import { VECTOR_PAINT, vectorShapes } from '../lib/vectorShapes'

/* A vector layer paints with SVG's fill and stroke, not the box's
   background and border: the Design panel's Fill and Stroke write these,
   and they go on the shapes themselves, where a drawn or imported path
   carries them as attributes an inherited value from the <svg> loses to. */

export interface VectorPaint {
  fill: string
  fillOpacity: number | null
  stroke: string
  strokeOpacity: number | null
  strokeWidth: number | null
  inline: Record<string, string>
}

/** a patch split into the paint its vector's shapes take and the rest */
interface SplitPaint {
  shapes: SVGElement[]
  paint: StylePatch
  rest: StylePatch
}

export function vectorInfo(el: Element): VectorPaint | null {
  const shapes = vectorShapes(el)
  const first = shapes[0]
  if (!first) return null
  const scs = getComputedStyle(first)
  const inline: Record<string, string> = {}
  for (const name of VECTOR_PAINT) {
    const value = first.style.getPropertyValue(name)
    if (value) inline[name] = value
  }
  return {
    fill: scs.fill,
    fillOpacity: px(scs.fillOpacity),
    stroke: scs.stroke,
    strokeOpacity: px(scs.strokeOpacity),
    strokeWidth: px(scs.strokeWidth),
    inline,
  }
}

/* the vector paint in a patch, taken out of it; null when there is none or
   el is no vector */
export function takeVectorPaint(el: Element, styles: StylePatch): SplitPaint | null {
  let paint: StylePatch | null = null
  const rest: StylePatch = {}
  const shapes = vectorShapes(el)
  for (const k in styles) {
    if (!Object.prototype.hasOwnProperty.call(styles, k)) continue
    if (shapes.length && VECTOR_PAINT.indexOf(k) !== -1) (paint = paint || {})[k] = styles[k]
    else rest[k] = styles[k]
  }
  return paint ? { shapes, paint, rest } : null
}

export function paintShapes(shapes: SVGElement[], paint: StylePatch): void {
  shapes.forEach((shape) => {
    patchStyle(shape, paint)
    if (!shape.getAttribute('style')) shape.removeAttribute('style')
  })
}
