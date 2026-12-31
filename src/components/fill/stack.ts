import type { ElementInfo, StylePatch } from '@/lib/frameBridge'
import { aliasOf } from '../../../shared/designTokens'
import { splitCss, withOpacity, unwrapOpacity } from '@/lib/fillOpacity'
import { gradientCss, paint, readGradient, stopColor, type Gradient, type Stop } from './gradient'

export type Background = Pick<
  ElementInfo,
  'backgroundColor' | 'backgroundImage' | 'backgroundLayers' | 'inline' | 'image'
>
const defaults = {
  'background-size': 'auto',
  'background-position': '0% 0%',
  'background-repeat': 'repeat',
  'background-origin': 'padding-box',
  'background-clip': 'border-box',
  'background-attachment': 'scroll',
  'background-blend-mode': 'normal',
}
type Settings = typeof defaults
const properties = Object.keys(defaults) as (keyof Settings)[]

export type Fill = {
  // Keep the original CSS for siblings, including token references and relative URLs.
  source?: string
  settings: Settings
} & (
  | { kind: 'solid'; stop: Stop }
  | { kind: 'gradient'; gradient: Gradient; opacity?: number }
  | { kind: 'image'; src: string; opacity?: number }
  | { kind: 'other'; source: string }
)

export function solid(stop: Stop): Fill {
  return { kind: 'solid', stop, settings: defaults }
}

export function asGradient(start: Stop, previous: Fill): Fill {
  return {
    kind: 'gradient',
    settings: previous.settings,
    opacity: previous.kind === 'image' ? previous.opacity : 1,
    gradient: {
      type: 'linear',
      angle: 90,
      x: 50,
      y: 50,
      circle: true,
      stops: [
        { ...start, position: 0 },
        { color: start.color === '#ffffff' ? '#000000' : '#ffffff', alpha: 1, position: 100 },
      ],
    },
  }
}

function hasLayerSettings(fill: Fill, except?: keyof Settings) {
  return properties.some((key) => key !== except && fill.settings[key] !== defaults[key])
}

export function imageFill(src: string, previous: Fill, blend = previous.settings['background-blend-mode']): Fill {
  if (previous.kind === 'image') return { ...previous, source: undefined, src }
  return {
    kind: 'image',
    src,
    opacity: previous.kind === 'gradient' ? previous.opacity : 1,
    settings: {
      ...previous.settings,
      ...(!hasLayerSettings(previous, 'background-blend-mode') && {
        'background-size': 'cover',
        'background-position': 'center',
        'background-repeat': 'no-repeat',
      }),
      'background-blend-mode': blend,
    },
  }
}

// A shorthand containing var() has empty CSSOM longhands. Isolate its image
// function from the optional position, size, repeat and final colour.
function sources(inline: Background['inline']) {
  let color = authoredValue(inline['background-color'])
  if (!inline.background || inline['background-image'])
    return { color, images: splitCss(inline['background-image'] || '') }
  const images = splitCss(inline.background).map((layer) => {
    const parts = splitCss(layer, ' ')
    const image = parts.find((part) => /^(?:[\w-]*gradient|url|image-set|-webkit-cross-fade)\(/i.test(part))
    const variable = parts.find((part) => aliasOf(part))
    if (image && variable && parts.length === 2) color = variable
    // An unclassified variable can include position, size or repeat. Let
    // readFills use the computed image and the separate computed settings.
    return image
  })
  return { color, images }
}

// CSSOM reports omitted shorthand components as "initial", which is
// illegal inside a comma-separated list. Use their computed values.
function authoredValue(value?: string) {
  return value && !/^(?:initial|unset|inherit|revert|revert-layer)$/.test(value) ? value : undefined
}

function settingsFor(info: Background) {
  const values = properties.map((key) => {
    const computed = splitCss(info.backgroundLayers?.[key] || defaults[key])
    const raw = info.inline[key]
    if (!raw) return computed
    const parts = splitCss(raw)
    // One var() can supply several list entries. The browser has already
    // resolved their order, including repetition across the image stack.
    if (raw.includes('var(') && parts.length !== computed.length) return computed
    return parts.map((part, i) => authoredValue(part) ?? computed[i % computed.length]!)
  })
  return (index: number) => {
    const settings = { ...defaults }
    properties.forEach((key, i) => {
      const list = values[i]!
      settings[key] = list[index % list.length]!
    })
    return settings
  }
}

function readLayer(css: string, source: string, settings: Settings): Fill {
  const { image, opacity } = unwrapOpacity(css)
  const original = unwrapOpacity(source).image
  // A variable may supply the entire cross-fade, including its amount.
  // Wrapping that variable a second time would multiply the opacity.
  if (opacity !== 1 && original === source) return { kind: 'other', source, settings }
  const url = /^url\("((?:[^"\\]|\\.)*)"\)$/.exec(image)
  if (url) return { kind: 'image', src: url[1]!.replace(/\\(["\\])/g, '$1'), source: original, opacity, settings }
  const gradient = readGradient(image, { 'background-image': original })
  if (!gradient) return { kind: 'other', source, settings }
  // Flat overlays have two identical, implicit stops. The editor always
  // writes explicit positions, even for an intentional one-colour gradient.
  if (opacity === 1 && gradient.type === 'linear' && source.startsWith('linear-gradient(')) {
    const args = splitCss(source.slice(16, -1))
    if (args.length === 2 && args[0] === args[1] && gradient.stops.length === 2)
      return { kind: 'solid', stop: gradient.stops[0]!, settings }
  }
  return { kind: 'gradient', gradient, source: original, opacity, settings }
}

export function readFills(info: Background): Fill[] {
  const { backgroundImage, backgroundColor, inline } = info
  const { color: raw, images: authored } = sources(inline)
  const settings = settingsFor(info)
  const layers = backgroundImage ? splitCss(backgroundImage) : []
  const fills: Fill[] = []
  layers.forEach((css, i) => {
    if (css === 'none') return
    const source = layers.length === authored.length ? authored[i] : undefined
    fills.push(readLayer(css, source || css, settings(i)))
  })
  const base = stopColor(backgroundColor)
  if (base && (base.alpha || (raw && raw !== 'transparent'))) {
    const relative = /^rgb\(from var\((--[\w-]+)\) r g b \/ [\d.]+\)$/.exec(raw ?? '')
    const token = relative?.[1] ?? aliasOf(raw ?? '') ?? undefined
    fills.push({ ...solid({ ...base, token, overrideAlpha: !!relative, position: 0 }), source: raw || backgroundColor })
  }
  return fills
}

function layerCss(fill: Fill) {
  if (fill.kind === 'solid') {
    const color = fill.source || paint(fill.stop)
    return `linear-gradient(${color}, ${color})`
  }
  if (fill.kind === 'other') return fill.source
  const image =
    fill.source || (fill.kind === 'gradient' ? gradientCss(fill.gradient) : `url(${JSON.stringify(fill.src)})`)
  return withOpacity(image, fill.opacity)
}

// CSS paints the first image on top. Only the last solid can use background-color.
// Compare against the lists CSS would cycle onto the new stack, so a change
// to one stop doesn't inline every computed background property.
export function fillPatch(info: Background, fills: Fill[], guarded = false): StylePatch {
  const last = fills.at(-1)
  // A background-color cannot be sized, positioned or blended as an image.
  // Keep a styled bottom solid as a flat layer so those settings still apply.
  const base = last?.kind === 'solid' && !hasLayerSettings(last) ? last : null
  const layers = base ? fills.slice(0, -1) : fills
  const color = base ? base.source || paint(base.stop) : 'transparent'
  const raw = authoredValue(info.inline['background-color'])
  // A shorthand containing var() is pending substitution. Overwriting just
  // one longhand would serialize its siblings as empty declarations.
  // A linked part inherits the template's shorthand. Keep it intact and
  // override just the changed longhands on the instance.
  const expand = !guarded && !!info.inline.background
  const patch: StylePatch = expand ? { background: null } : {}
  if (
    expand ||
    (color !== (raw || info.backgroundColor) && (base || raw || info.backgroundColor !== 'rgba(0, 0, 0, 0)'))
  )
    patch['background-color'] = color
  const images = layers.map(layerCss).join(', ') || 'none'
  if (
    expand
      ? layers.length || info.backgroundImage
      : images !== (info.inline['background-image'] || info.backgroundImage || 'none')
  )
    patch['background-image'] = images
  const previous = settingsFor(info)
  // The last solid can become a background color again, leaving no layer to reset its blend.
  if (!layers.length && info.backgroundImage && previous(0)['background-blend-mode'] !== 'normal')
    patch['background-blend-mode'] = 'normal'
  const before = layers.map((_, i) => (expand ? defaults : previous(i)))
  for (const key of properties) {
    if (layers.some((layer, i) => layer.settings[key] !== before[i]![key]))
      patch[key] = layers.map((layer) => layer.settings[key]).join(', ')
  }
  return patch
}
