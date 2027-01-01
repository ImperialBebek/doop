import { parseColor, swatchValue } from './colorModel'
import { pageSections } from './sectionEdits'
import { sectionPaint, sectionSwatch } from './sectionPaint'
import { useStore } from './store'
import { currentPageCanvas } from './pages'

const PAINT_SOURCE =
  /<style\b[^>]*>([\s\S]*?)<\/style>|\s(?:style|fill|stroke|color|stop-color|bgcolor)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
const DECLARATION = /(?:^|[;{])\s*([\w-]+)\s*:\s*([^;{}]+)/g
const COLOR_IN_SOURCE =
  /url\([^)]*\)|#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|oklch|oklab|lab|lch|color|hwb)\([^()]*\)|(?<![\w-])[a-z]+(?![\w-])/gi

type Counts = Map<string, number>
const cache = new WeakMap<object, Counts>()

function count(source: string) {
  const counts: Counts = new Map()
  const parsed = new Map<string, string | null>()
  function collect(value: string, property?: string) {
    const allowNames =
      !property ||
      /^(?:--|background|border|outline|fill|stroke|filter)|color$|shadow|text-(?:stroke|decoration|emphasis)/i.test(
        property,
      )
    for (const [raw] of value.matchAll(COLOR_IN_SOURCE)) {
      const named = /^[a-z]+$/i.test(raw)
      if (named && !allowNames) continue
      let key = parsed.get(raw)
      if (key === undefined) {
        if (/^url\(/i.test(raw)) continue
        const color = named && (!CSS.supports('color', raw) || /^currentcolor$/i.test(raw)) ? null : parseColor(raw)
        key = color?.a ? swatchValue(color) : null
        parsed.set(raw, key)
      }
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  for (const [sourceText, sheet, double, single, bare] of source.matchAll(PAINT_SOURCE)) {
    const css =
      sheet ??
      (double ?? single ?? bare ?? '').replace(/&(?:quot|#34|#x22);/gi, '"').replace(/&(?:apos|#39|#x27);/gi, "'")
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
    if (sheet === undefined && !/^\sstyle\s*=/i.test(sourceText)) collect(clean)
    else for (const [, property, value] of clean.matchAll(DECLARATION)) collect(value!, property)
  }
  return counts
}

function palette(groups: Counts[], limit: number) {
  const counts: Counts = new Map()
  for (const group of groups) for (const [key, n] of group) counts.set(key, (counts.get(key) ?? 0) + n)
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([color]) => color)
}

export function loadPageColors(show: (colors: string[]) => void) {
  const canvas = currentPageCanvas()
  const frames = canvas?.frames ?? []
  const sections = pageSections(useStore.getState()) ?? []
  const groups: Counts[] = []
  function scan() {
    const start = performance.now()
    while (groups.length < frames.length) {
      const frame = frames[groups.length]!
      let counts = cache.get(frame)
      if (!counts) {
        counts = count(frame.html ?? '')
        cache.set(frame, counts)
      }
      groups.push(counts)
      if (performance.now() - start >= 4) {
        timer = window.setTimeout(scan, 0)
        return
      }
    }
    const paints: Counts = new Map()
    for (const section of sections) {
      const { color, stroke, fillOpacity } = sectionPaint(section, canvas?.tokens)
      for (const hex of [sectionSwatch(color, fillOpacity), stroke]) {
        if (!hex) continue
        const key = hex.toLowerCase()
        paints.set(key, (paints.get(key) ?? 0) + 1)
      }
    }
    groups.push(paints)
    show(palette(groups, 32))
  }
  let timer = window.setTimeout(scan, 0)
  return () => window.clearTimeout(timer)
}
