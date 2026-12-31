import { splitCss } from '@/lib/fillOpacity'
import { colorAlpha, colorWithAlpha, rgbToHex } from '@/lib/cssValues'

export type FillColor = {
  color: string
  /** Keep wide-gamut CSS intact. Only the hex field needs an sRGB approximation. */
  literal?: string
  alpha: number
}
export type Stop = FillColor & {
  position: number
  token?: string
  overrideAlpha?: boolean
}
export type Gradient = {
  type: 'linear' | 'radial' | 'conic'
  angle: number
  x: number
  y: number
  circle: boolean
  stops: Stop[]
}

function hex(rgb: number[]) {
  return '#' + rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')
}

let sample: CanvasRenderingContext2D | null = null

export function stopColor(css: string): FillColor | null {
  const alpha = colorAlpha(css)
  const rgb = rgbToHex(css, true)
  if (rgb) return { color: rgb, alpha }
  // Relative rgb() on a token computes to color(srgb ...).
  const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ [\d.]+)?\)$/.exec(css)
  if (srgb && srgb.slice(1).every((v) => Number(v) <= 1)) {
    return { color: hex(srgb.slice(1).map((v) => Number(v) * 255)), alpha }
  }
  if (!/^(?:oklch|oklab|lch|lab|color)\([^()]+\)$/.test(css) || !CSS.supports('color', css)) return null
  // Sample opaque channels so transparency doesn't round away the underlying color.
  sample ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  if (!sample) return null
  sample.fillStyle = css.replace(/\s*\/[^)]+\)$/, ')')
  sample.fillRect(0, 0, 1, 1)
  return { color: hex([...sample.getImageData(0, 0, 1, 1).data.slice(0, 3)]), literal: css, alpha }
}

export function withPaintAlpha(current: string, alpha: number) {
  const color = stopColor(current)
  return color ? paint({ ...color, alpha, overrideAlpha: true }) : current
}

export function paint(stop: Omit<Stop, 'position'>, resolved = false) {
  if (stop.token && !resolved) {
    const variable = `var(${stop.token})`
    return stop.overrideAlpha ? colorWithAlpha(variable, stop.alpha) : variable
  }
  if (stop.literal)
    return stop.overrideAlpha ? stop.literal.replace(/(?:\s*\/[^)]+)?\)$/, ` / ${stop.alpha})`) : stop.literal
  return stop.alpha === 1 ? stop.color : colorWithAlpha(stop.color, stop.alpha)
}

export function gradientCss(g: Gradient, resolved = false) {
  const at = `at ${g.x}% ${g.y}%`
  const head =
    g.type === 'linear'
      ? `${g.angle}deg`
      : g.type === 'radial'
        ? `${g.circle ? 'circle' : 'ellipse'} ${at}`
        : `from ${g.angle}deg ${at}`
  const stops = g.stops.map((s) => `${paint(s, resolved)} ${s.position}%`)
  return `${g.type}-gradient(${head}, ${stops.join(', ')})`
}

const directions: Record<string, number> = { 'to right': 90, 'to bottom': 180, 'to left': 270, 'to top': 0 }

// Only accept geometry the picker can write back. The browser has already
// resolved named colors, units and stylesheet rules inside the sandbox.
export function readGradient(image: string, inline: Record<string, string>): Gradient | null {
  const match = /^(linear|radial|conic)-gradient\((.*)\)$/.exec(image)
  if (!match) return null
  const type = match[1] as Gradient['type']
  const values = splitCss(match[2]!)
  const head = values[0]!.includes('(') ? '' : values.shift()!
  const g: Gradient = { type, angle: type === 'linear' ? 180 : 0, x: 50, y: 50, circle: false, stops: [] }
  if (type === 'linear') {
    if (head) g.angle = directions[head] ?? (/^-?[\d.]+deg$/.test(head) ? parseFloat(head) : NaN)
  } else {
    const geometry = /^(?:(circle|ellipse)|from (-?[\d.]+)deg)?(?: ?at ([\d.]+)% ([\d.]+)%)?$/.exec(head)
    if (!geometry) return null
    g.circle = geometry[1] === 'circle'
    g.angle = Number(geometry[2] ?? 0)
    g.x = Number(geometry[3] ?? 50)
    g.y = Number(geometry[4] ?? 50)
  }
  if (!Number.isFinite(g.angle) || g.x > 100 || g.y > 100 || !values.length) return null

  // Computed colors drive previews. Retain the corresponding inline token
  // separately so changing geometry never severs the link to the palette.
  const source = inline['background-image'] || inline.background || ''
  const raw = /var\(/i.test(source) ? splitCss(source.slice(source.indexOf('(') + 1, -1)) : []
  // Geometry driven by a variable cannot be written back as a literal angle or centre.
  if (raw.length) {
    if (!source.startsWith(type + '-gradient(')) return null
    if (head || raw.length > values.length) {
      const geometry = raw.shift()!
      if (/var\(/i.test(geometry)) return null
    }
    if (raw.length !== values.length) return null
  }
  let previous = 0
  for (const [i, value] of values.entries()) {
    const part = /^(\w+\([^()]*\))(?: ([\d.]+)%)?$/.exec(value)
    if (!part) return null
    const color = stopColor(part[1]!)
    if (!color) return null
    const authored = raw[i] ?? ''
    const token = /^(?:rgb\(from )?var\(\s*(--[\w-]+)\s*\)(?: r g b \/ [\d.]+\))?(?: [\d.]+%)?$/.exec(authored)?.[1]
    if (/var\(/i.test(authored) && !token) return null
    const position = part[2] ? Number(part[2]) : i === 0 ? 0 : i === values.length - 1 ? 100 : NaN
    g.stops.push({ ...color, position, token, overrideAlpha: authored.startsWith('rgb(from ') })
    if (Number.isNaN(position)) continue
    const start = g.stops[previous]!.position
    if (position < start || position > 100) return null
    // CSS evenly distributes omitted positions between specified neighbors.
    for (let j = previous + 1; j < i; j++)
      g.stops[j]!.position = start + ((position - start) * (j - previous)) / (i - previous)
    previous = i
  }
  return g
}

// Choose the most space available, including both ends and a single stop.
// Interpolate premultiplied colors, so inserting into a fade preserves it.
export function insertStop(stops: Stop[], position?: number) {
  if (position === undefined) {
    const left = stops[0]!.position,
      right = 100 - stops.at(-1)!.position
    position = left > right ? 0 : 100
    let room = Math.max(left, right)
    for (let i = 1; i < stops.length; i++) {
      const gap = stops[i]!.position - stops[i - 1]!.position
      if (gap / 2 > room) {
        room = gap / 2
        position = stops[i - 1]!.position + room
      }
    }
    position = Math.round(position)
  }
  const i = stops.findIndex((s) => s.position > position)
  const index = i < 0 ? stops.length : i
  const a = stops[Math.max(0, index - 1)]!,
    b = stops[Math.min(stops.length - 1, index)]!
  if (a === b) return { ...a, position }
  const f = (position - a.position) / (b.position - a.position)
  const alpha = a.alpha * (1 - f) + b.alpha * f
  const weight = alpha ? (b.alpha * f) / alpha : f
  const color = hex(
    [1, 3, 5].map(
      (k) => parseInt(a.color.slice(k, k + 2), 16) * (1 - weight) + parseInt(b.color.slice(k, k + 2), 16) * weight,
    ),
  )
  return { position, color, alpha }
}
