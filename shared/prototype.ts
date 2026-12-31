import type { Canvas, Frame, SectionTarget } from './types.ts'
import { canvasPages, pageFrames } from './pages.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { isCanvasElementHtml } from './canvasPreview.ts'
import { readingOrder } from './frameOrder.ts'
import { sectionBranches } from './sectionGeometry.ts'

const PROTO_TRIGGERS = ['click', 'hover', 'press', 'delay', 'key'] as const
export type ProtoTrigger = (typeof PROTO_TRIGGERS)[number]

const PROTO_ACTIONS = ['navigate', 'back', 'overlay', 'swap-overlay', 'close-overlay', 'scroll-to', 'url'] as const
export type ProtoAction = (typeof PROTO_ACTIONS)[number]

const PROTO_TRANSITIONS = [
  'instant',
  'dissolve',
  'slide-left',
  'slide-right',
  'slide-up',
  'slide-down',
  'push-left',
  'push-right',
] as const
export type ProtoTransition = (typeof PROTO_TRANSITIONS)[number]

const PROTO_OVERLAY_POSITIONS = [
  'center',
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
  'anchor',
] as const
export type OverlayPosition = (typeof PROTO_OVERLAY_POSITIONS)[number]

export interface OverlaySettings {
  position: OverlayPosition
  /** design px from the trigger's top-left to the overlay's; `anchor` only */
  offset: { x: number; y: number }
  closeOutside: boolean
  backdrop: boolean
}

export const MAX_OVERLAY_OFFSET = 10_000

/** The backdrop an overlay at this position has unless it says otherwise. */
export function defaultBackdrop(position: OverlayPosition): boolean {
  return position === 'center'
}

export function defaultOverlay(position: OverlayPosition = 'center'): OverlaySettings {
  return { position, offset: { x: 0, y: 0 }, closeOutside: true, backdrop: defaultBackdrop(position) }
}

/** Whether the action opens a frame as an overlay. */
export function opensOverlay(action: ProtoAction): action is 'overlay' | 'swap-overlay' {
  return action === 'overlay' || action === 'swap-overlay'
}

/** An overlay interaction's settings, the defaults filling in for an
 *  interaction built by hand without them. */
export function overlaySettings(i: Pick<Interaction, 'overlay'>): OverlaySettings {
  return i.overlay ?? defaultOverlay()
}

export const DEFAULT_PROTO_DURATION = 300
export const MAX_PROTO_DURATION = 5000
export const MAX_PROTO_DELAY = 600_000
/** Matches every element that may carry an interaction. */
export const PROTO_SELECTOR = `[${DOOP_ATTR.on}],[${DOOP_ATTR.interactions}]`

export type SectionDestination = SectionTarget

function decodePage(value: string) {
  try {
    const id = decodeURIComponent(value)
    if (id.trim() && id.length <= 100 && !id.includes('\0')) return id
  } catch {
    return undefined
  }
}

export function sectionAction({ pageId, sectionId }: SectionDestination) {
  const page = encodeURIComponent(pageId).replaceAll('%3A', ':').replaceAll("'", '%27')
  return 'section:' + page + '/' + sectionId
}

export interface Interaction {
  trigger: ProtoTrigger
  /** `delay`: milliseconds after the frame is shown */
  delay?: number
  /** `key`: the KeyboardEvent.key that fires it ("ArrowRight", "Escape", " ") */
  key?: string
  action: ProtoAction
  /** a frame id (navigate, overlay, swap-overlay), a CSS selector (scroll-to) or an http(s) URL (url) */
  target?: string
  section?: SectionDestination
  transition: ProtoTransition
  duration: number
  /** overlay and swap-overlay only, always resolved there: how it opens */
  overlay?: OverlaySettings
}

/** The raw attribute values of one element; null or undefined when absent. */
export interface InteractionAttrs {
  on?: string | null
  action?: string | null
  transition?: string | null
  duration?: string | null
  position?: string | null
  offset?: string | null
  closeOutside?: string | null
  backdrop?: string | null
  interactions?: string | null
}

/** An element's interaction attributes, read through `get` (getAttribute, or
 *  a scanner's attribute map). */
export function readInteractionAttrs(get: (name: string) => string | null | undefined): InteractionAttrs {
  return {
    on: get(DOOP_ATTR.on),
    action: get(DOOP_ATTR.action),
    transition: get(DOOP_ATTR.transition),
    duration: get(DOOP_ATTR.duration),
    position: get(DOOP_ATTR.overlayPosition),
    offset: get(DOOP_ATTR.overlayOffset),
    closeOutside: get(DOOP_ATTR.overlayCloseOutside),
    backdrop: get(DOOP_ATTR.overlayBackdrop),
    interactions: get(DOOP_ATTR.interactions),
  }
}

/** Accept both single-interaction attributes and the JSON list. */
export function parseInteractions(attrs: InteractionAttrs): Interaction[] {
  const transitions = [
    'instant',
    'dissolve',
    'slide-left',
    'slide-right',
    'slide-up',
    'slide-down',
    'push-left',
    'push-right',
  ]
  const positions = [
    'center',
    'top-left',
    'top-center',
    'top-right',
    'bottom-left',
    'bottom-center',
    'bottom-right',
    'anchor',
  ]
  const maxEntries = 20
  function str(v: unknown): string | null {
    return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : null
  }
  /* a bare attribute (`data-doop-overlay-backdrop`) reads as on */
  function flag(v: unknown): boolean | null {
    if (typeof v === 'boolean') return v
    const s = str(v)
    if (s === '' || s === 'true') return true
    if (s === 'false') return false
    return null
  }
  function coord(v: unknown): number | null {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
    return Number.isFinite(n) ? Math.round(Math.max(-10000, Math.min(10000, n))) : null
  }
  /* "x,y" (the attribute's form), or [x, y] / {x, y} in the JSON form */
  function offsetOf(v: unknown): { x: number; y: number } | null {
    let pair: unknown[] | null = null
    if (Array.isArray(v)) pair = v
    else if (v && typeof v === 'object') pair = [(v as { x?: unknown }).x, (v as { y?: unknown }).y]
    else if (typeof v === 'string') pair = v.split(',')
    if (!pair || pair.length !== 2) return null
    const x = coord(pair[0])
    const y = coord(pair[1])
    return x === null || y === null ? null : { x, y }
  }
  function overlayOf(raw: OverlayRaw): OverlaySettings {
    const p = str(raw.position)
    const position = (p && positions.indexOf(p) !== -1 ? p : 'center') as OverlayPosition
    const offset = (position === 'anchor' && offsetOf(raw.offset)) || { x: 0, y: 0 }
    const closeOutside = flag(raw.closeOutside)
    const backdrop = flag(raw.backdrop)
    return {
      position,
      offset,
      closeOutside: closeOutside === null ? true : closeOutside,
      backdrop: backdrop === null ? position === 'center' : backdrop,
    }
  }
  function one(
    on: unknown,
    action: unknown,
    transition: unknown,
    duration: unknown,
    overlay: OverlayRaw,
  ): Interaction | null {
    const trigger = str(on)
    const act = str(action)
    if (!trigger || !act) return null
    const out: Interaction = { trigger: 'click', action: 'back', transition: 'instant', duration: 300 }
    let m: RegExpExecArray | null
    if (trigger === 'click' || trigger === 'hover' || trigger === 'press') out.trigger = trigger
    else if ((m = /^delay:(\d{1,7})$/.exec(trigger))) {
      out.trigger = 'delay'
      out.delay = Math.min(Number(m[1]), 600000)
    } else if ((m = /^key:(.{1,32})$/.exec(trigger))) {
      out.trigger = 'key'
      out.key = m[1] === 'Space' ? ' ' : m[1]
    } else return null

    if (act === 'back' || act === 'close-overlay') out.action = act
    else if ((m = /^(navigate|overlay|swap-overlay):([\w-]{1,64})$/.exec(act))) {
      out.action = m[1] as 'navigate' | 'overlay' | 'swap-overlay'
      out.target = m[2]
    } else if ((m = /^section:([\w:.!~*()%-]{1,900})\/([\w-]{1,40})$/.exec(act))) {
      const pageId = decodePage(m[1]!)
      if (!pageId) return null
      out.action = 'navigate'
      out.section = { pageId, sectionId: m[2]! }
    } else if ((m = /^scroll-to:(.{1,300})$/.exec(act))) {
      out.action = 'scroll-to'
      out.target = (m[1] ?? '').trim()
      if (!out.target) return null
    } else if ((m = /^url:(.{1,2000})$/.exec(act))) {
      let url: URL
      try {
        url = new URL((m[1] ?? '').trim())
      } catch {
        return null
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
      out.action = 'url'
      out.target = url.href
    } else return null

    const t = str(transition)
    if (t && transitions.indexOf(t) !== -1) out.transition = t as ProtoTransition
    const d = str(duration)
    if (d && /^\d{1,7}$/.test(d)) out.duration = Math.min(Number(d), 5000)
    if (out.action === 'overlay' || out.action === 'swap-overlay') out.overlay = overlayOf(overlay)
    return out
  }

  const list: Interaction[] = []
  if (attrs.on != null || attrs.action != null) {
    const single = one(attrs.on, attrs.action, attrs.transition, attrs.duration, attrs)
    if (single) list.push(single)
  }
  if (attrs.interactions) {
    let parsed: unknown
    try {
      parsed = JSON.parse(attrs.interactions)
    } catch {
      parsed = null
    }
    const entries = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
    for (const entry of entries) {
      if (list.length >= maxEntries) break
      if (!entry || typeof entry !== 'object') continue
      const e = entry as Record<string, unknown>
      const parsedEntry = one(e.on, e.action, e.transition, e.duration, e)
      if (parsedEntry) list.push(parsedEntry)
    }
  }
  return list
}

/** The overlay settings as an element or a JSON entry may write them. */
interface OverlayRaw {
  position?: unknown
  offset?: unknown
  closeOutside?: unknown
  backdrop?: unknown
}

/** The trigger as written in `data-doop-on`. */
export function triggerString(i: Pick<Interaction, 'trigger' | 'delay' | 'key'>): string {
  if (i.trigger === 'delay') return `delay:${i.delay ?? 0}`
  if (i.trigger === 'key') return `key:${i.key === ' ' ? 'Space' : (i.key ?? '')}`
  return i.trigger
}

/** The action as written in `data-doop-action`. */
export function actionString(i: Pick<Interaction, 'action' | 'target' | 'section'>): string {
  if (i.action === 'navigate' && i.section) return sectionAction(i.section)
  return i.action === 'back' || i.action === 'close-overlay' ? i.action : `${i.action}:${i.target ?? ''}`
}

export function overlayValues(
  i: Pick<Interaction, 'action' | 'overlay'>,
): Partial<Record<'position' | 'offset' | 'closeOutside' | 'backdrop', string>> {
  if (!opensOverlay(i.action)) return {}
  const o = overlaySettings(i)
  const out: Partial<Record<'position' | 'offset' | 'closeOutside' | 'backdrop', string>> = {}
  if (o.position !== 'center') out.position = o.position
  if (o.position === 'anchor' && (o.offset.x || o.offset.y)) out.offset = `${o.offset.x},${o.offset.y}`
  if (!o.closeOutside) out.closeOutside = 'false'
  if (o.backdrop !== defaultBackdrop(o.position)) out.backdrop = String(o.backdrop)
  return out
}

/** Clear attributes belonging to the other representation so both forms cannot survive an edit. */
export function interactionAttributes(list: Interaction[]): Record<string, string | null> {
  const none: Record<string, string | null> = {
    [DOOP_ATTR.on]: null,
    [DOOP_ATTR.action]: null,
    [DOOP_ATTR.transition]: null,
    [DOOP_ATTR.duration]: null,
    [DOOP_ATTR.overlayPosition]: null,
    [DOOP_ATTR.overlayOffset]: null,
    [DOOP_ATTR.overlayCloseOutside]: null,
    [DOOP_ATTR.overlayBackdrop]: null,
    [DOOP_ATTR.interactions]: null,
  }
  const [only] = list
  if (!only) return none
  if (list.length === 1) {
    const o = overlayValues(only)
    return {
      ...none,
      [DOOP_ATTR.on]: triggerString(only),
      [DOOP_ATTR.action]: actionString(only),
      [DOOP_ATTR.transition]: only.transition === 'instant' ? null : only.transition,
      [DOOP_ATTR.duration]: only.duration === DEFAULT_PROTO_DURATION ? null : String(only.duration),
      [DOOP_ATTR.overlayPosition]: o.position ?? null,
      [DOOP_ATTR.overlayOffset]: o.offset ?? null,
      [DOOP_ATTR.overlayCloseOutside]: o.closeOutside ?? null,
      [DOOP_ATTR.overlayBackdrop]: o.backdrop ?? null,
    }
  }
  const entries = list.map((i) => {
    const o = overlayValues(i)
    return {
      on: triggerString(i),
      action: actionString(i),
      ...(i.transition === 'instant' ? {} : { transition: i.transition }),
      ...(i.duration === DEFAULT_PROTO_DURATION ? {} : { duration: i.duration }),
      ...(o.position ? { position: o.position } : {}),
      ...(o.offset ? { offset: o.offset } : {}),
      ...(o.closeOutside ? { closeOutside: false } : {}),
      ...(o.backdrop ? { backdrop: o.backdrop === 'true' } : {}),
    }
  })
  return { ...none, [DOOP_ATTR.interactions]: JSON.stringify(entries) }
}

/** Interactions whose action leaves the frame for another one. */
export function targetsFrame(i: Interaction): i is Interaction & { target: string } {
  return (i.action === 'navigate' || opensOverlay(i.action)) && !!i.target
}

const A_TARGET =
  /\b(?:(navigate|swap-overlay|overlay):([\w-]{1,64})|section:([\w:.!~*()%-]{1,900})\/([\w-]{1,40}))(?![\w-])/g

const JSON_QUOTE = '(?:"|&quot;|&#0*34;|&#[xX]0*22;)'
const JSON_ACTION = String.raw`${JSON_QUOTE}action${JSON_QUOTE}\s*:\s*${JSON_QUOTE}`
const ACTION_VALUE = new RegExp(
  String.raw`(^["']?\s*|${JSON_ACTION}\s*)${A_TARGET.source}(?=\s*(?:$|'|${JSON_QUOTE}))`,
  'g',
)

/* an action or interactions attribute and its value, quoted or not */
const TARGET_ATTRS = new RegExp(
  `(\\s(?:${DOOP_ATTR.action}|${DOOP_ATTR.interactions})\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s"'=<>\`]+)`,
  'gi',
)

export interface SectionRemap {
  fromPageId: string
  toPageId: string
  ids?: ReadonlyMap<string, string>
}

/** Remap frame and section links within the copied set. Keep external links intact. */
export function remapFrameTargets(html: string, ids: ReadonlyMap<string, string>, sections?: SectionRemap): string {
  return html.replace(
    TARGET_ATTRS,
    (_whole, name: string, value: string) =>
      name +
      value.replace(
        ACTION_VALUE,
        (action: string, prefix: string, kind: string, target: string, pageId?: string, sectionId?: string) => {
          if (sectionId) {
            if (!sections || decodePage(pageId!) !== sections.fromPageId) return action
            const next = sections.ids ? sections.ids.get(sectionId) : sectionId
            return next ? prefix + sectionAction({ pageId: sections.toPageId, sectionId: next }) : action
          }
          const next = ids.get(target)
          return next ? prefix + `${kind}:${next}` : action
        },
      ),
  )
}

export function namesFrame(text: string, ids: { has(id: string): boolean }, pageId?: string): boolean {
  for (const match of text.matchAll(A_TARGET)) {
    if (match[2] ? ids.has(match[2]) : pageId !== undefined && pageId === decodePage(match[3]!)) return true
  }
  return false
}

export function opensFrame(
  { template, props }: { template: string; props: readonly unknown[] },
  ids: { has(id: string): boolean },
  pageId?: string,
): boolean {
  return namesFrame(template, ids, pageId) || namesFrame(JSON.stringify(props), ids, pageId)
}

/* where an instance keeps links of its own, in its props, overrides and slots: its reference's attributes, or
   the ones its root is marked with once it is written out */
const INSTANCE_LINKS = new RegExp(
  `<doop-use\\b(?:"[^"]*"|'[^']*'|[^>"'])*>|\\s(?:${DOOP_ATTR.props}|${DOOP_ATTR.overrides})\\s*=\\s*(?:"[^"]*"|'[^']*')`,
  'gi',
)

/** `remapFrameTargets` for HTML as it is stored: the links its instances keep follow too. */
export function remapStoredTargets(html: string, ids: ReadonlyMap<string, string>): string {
  return remapFrameTargets(html, ids).replace(INSTANCE_LINKS, (kept) => remapNamed(kept, ids))
}

/** A component's markup and props with its links to these frames following. */
export function remapDefinitionTargets<Def extends { template: string; props: readonly unknown[] }>(
  def: Def,
  ids: ReadonlyMap<string, string>,
): Def {
  if (!opensFrame(def, ids)) return def
  return {
    ...def,
    template: remapStoredTargets(def.template, ids),
    props: JSON.parse(remapNamed(JSON.stringify(def.props), ids)) as Def['props'],
  }
}

function remapNamed(text: string, ids: ReadonlyMap<string, string>): string {
  return text.replace(A_TARGET, (link: string, _kind: string, target?: string) => {
    if (!target) return link
    const next = ids.get(target)
    return next ? link.slice(0, -target.length) + next : link
  })
}

/* ---- reading interactions out of HTML without a DOM (server, MCP) ---- */

export interface ScannedInteractive {
  tag: string
  id?: string
  /** a short human label: id, class or the first words of its text */
  label: string
  interactions: Interaction[]
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole
    }
    return ENTITIES[code.toLowerCase()] ?? whole
  })
}

const ATTR_RE = /\s*([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y

/** Parse one start tag's attributes, starting just after the tag name. */
function readAttributes(html: string, from: number): { attrs: Map<string, string>; end: number } {
  const attrs = new Map<string, string>()
  let at = from
  while (at < html.length) {
    while (at < html.length && /\s/.test(html[at]!)) at++
    if (html[at] === '>' || html.startsWith('/>', at)) break
    ATTR_RE.lastIndex = at
    const m = ATTR_RE.exec(html)
    if (!m || m[0].length === 0) {
      at++
      continue
    }
    const name = (m[1] ?? '').toLowerCase()
    if (name && !attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '')
    at = ATTR_RE.lastIndex
  }
  return { attrs, end: html.indexOf('>', at) }
}

/** The text right after a start tag, for a label: up to the next tag. */
function textAfter(html: string, from: number): string {
  const next = html.indexOf('<', from)
  return decodeEntities(html.slice(from, next === -1 ? undefined : next))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
}

const interactionMarker = new RegExp([DOOP_ATTR.on, DOOP_ATTR.interactions, DOOP_ATTR.action].join('|'), 'i')

/** Ignore attribute-like text inside scripts and styles. */
export function scanInteractions(html: string): ScannedInteractive[] {
  if (!interactionMarker.test(html)) return []
  const out: ScannedInteractive[] = []
  const tagRe = /<!--[\s\S]*?-->|<(script|style)(?=[\s/>])[\s\S]*?<\/\1\s*>|<([a-z][\w:-]*)/gi
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(html))) {
    const tag = m[2]
    if (m[1]) {
      /* a script or style can carry the attributes on its own start tag */
      const own = readAttributes(html, m.index + m[1].length + 1)
      collect(m[1], own.attrs, -1)
      continue
    }
    if (!tag) continue
    const { attrs, end } = readAttributes(html, m.index + tag.length + 1)
    collect(tag, attrs, end)
    if (end !== -1) tagRe.lastIndex = end + 1
  }
  return out

  function collect(rawTag: string, attrs: Map<string, string>, end: number) {
    if (!attrs.has(DOOP_ATTR.on) && !attrs.has(DOOP_ATTR.interactions) && !attrs.has(DOOP_ATTR.action)) return
    // Only decode values used by an interactive element. Most text and attributes
    // on a design (including long styles and SVG paths) never enter the report.
    const get = (name: string) => {
      const raw = attrs.get(name)
      return raw?.includes('&') ? decodeEntities(raw) : raw
    }
    const tag = rawTag.toLowerCase()
    const interactions = parseInteractions(readInteractionAttrs(get))
    const id = get('id') || undefined
    const text = id || end === -1 ? '' : textAfter(html, end + 1)
    const cls = get('class')?.trim().split(/\s+/)[0]
    const label = id ? `#${id}` : text ? `"${text}"` : cls ? `.${cls}` : tag
    out.push({ tag, ...(id ? { id } : {}), label, interactions })
  }
}

/* ---- flows ---- */

/** The frame a page's prototype starts on: its flow start when that frame is
 *  still on the page, otherwise its first frame (top-left reading order). */
export function flowStartFrame(canvas: Pick<Canvas, 'id' | 'pages' | 'frames'>, pageId: string): Frame | null {
  const frames = pageFrames(canvas, pageId).filter((f) => !f.hidden)
  const page = canvasPages(canvas).find((p) => p.id === pageId)
  const start = page?.startFrameId ? frames.find((f) => f.id === page.startFrameId) : undefined
  if (start) return start
  return [...frames].sort((a, b) => a.y - b.y || a.x - b.x)[0] ?? null
}

export function sectionEntryFrame<T extends Pick<Frame, 'id' | 'x' | 'y' | 'height'>>(
  frames: readonly T[],
  startId?: string,
  remembered?: string,
): T | null {
  return (
    frames.find((f) => f.id === remembered) ?? frames.find((f) => f.id === startId) ?? readingOrder(frames)[0] ?? null
  )
}

export function sectionStartFrame(
  canvas: Pick<Canvas, 'id' | 'pages' | 'frames'>,
  destination: SectionDestination | { pageId: string; sectionIds: readonly string[] },
  remembered?: string,
) {
  const page = canvasPages(canvas).find((p) => p.id === destination.pageId)
  if (!page?.sections?.length) return null
  const ids = 'sectionIds' in destination ? destination.sectionIds : [destination.sectionId]
  const { frames } = sectionBranches(page.sections, pageFrames(canvas, page.id), ids)
  const screens = frames.filter((f) => !f.hidden && !isCanvasElementHtml(f.html))
  return sectionEntryFrame(screens, page.startFrameId, remembered)
}

export interface PrototypeLink {
  fromFrameId: string
  element: string
  interaction: Interaction
  problem?: string
}

/** Every interaction on the canvas, with targets checked against its frames. */
export function prototypeLinks(
  canvas: {
    frames: (Pick<Frame, 'id' | 'html'> | { id: string; elements: ScannedInteractive[] })[]
  },
  sectionProblem?: (section: SectionDestination) => string | undefined,
): PrototypeLink[] {
  const ids = new Set(canvas.frames.map((f) => f.id))
  const links: PrototypeLink[] = []
  for (const frame of canvas.frames) {
    const elements = 'elements' in frame ? frame.elements : scanInteractions(frame.html)
    for (const el of elements) {
      for (const interaction of el.interactions) {
        const missing = targetsFrame(interaction) && !ids.has(interaction.target)
        const problem = interaction.section
          ? sectionProblem?.(interaction.section)
          : missing
            ? 'target frame ' + interaction.target + ' does not exist on this canvas'
            : undefined
        links.push({
          fromFrameId: frame.id,
          element: el.label,
          interaction,
          ...(problem ? { problem } : {}),
        })
      }
    }
  }
  return links
}

export type SideButtonStep = 'back' | 'forward'

/** which way a mouse's side button steps: its Back (3) and Forward (4) buttons, null for any other */
export function sideButtonStep(button: number): SideButtonStep | null {
  return button === 3 ? 'back' : button === 4 ? 'forward' : null
}
