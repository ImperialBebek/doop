import {
  actionString,
  parseInteractions,
  triggerString,
  type Interaction,
  type OverlayPosition,
  type OverlaySettings,
  type ProtoTransition,
  type SideButtonStep,
} from '../../shared/prototype'
import type { Canvas, CanvasPageInfo, Frame } from '../../shared/types'
import { canvasPages, framePageId } from '../../shared/pages'
import { isCanvasElementHtml } from '../../shared/canvasPreview'
import { readingOrder } from '../../shared/frameOrder'

/** How the two screens of a navigation move: keyframes for the screen coming
 *  in and the one going out, and which of them is drawn on top. Back plays
 *  the arriving transition in reverse, as Figma does. */
export interface TransitionFrames {
  incoming: Keyframe[]
  outgoing: Keyframe[]
  outgoingOnTop: boolean
}

const STILL: Keyframe[] = []

const DIRECTION: Record<string, [number, number]> = {
  left: [100, 0],
  right: [-100, 0],
  up: [0, 100],
  down: [0, -100],
}

function offset([dx, dy]: [number, number], sign = 1): Keyframe {
  return { transform: `translate(${dx * sign}%, ${dy * sign}%)` }
}

const AT_REST: Keyframe = { transform: 'translate(0%, 0%)' }

export function transitionFrames(kind: ProtoTransition, back: boolean): TransitionFrames {
  if (kind === 'instant') return { incoming: STILL, outgoing: STILL, outgoingOnTop: false }
  if (kind === 'dissolve')
    return back
      ? { incoming: STILL, outgoing: [{ opacity: 1 }, { opacity: 0 }], outgoingOnTop: true }
      : { incoming: [{ opacity: 0 }, { opacity: 1 }], outgoing: STILL, outgoingOnTop: false }
  const [style, side] = kind.split('-') as ['slide' | 'push', string]
  const dir = DIRECTION[side] ?? DIRECTION.left!
  if (style === 'slide')
    return back
      ? { incoming: STILL, outgoing: [AT_REST, offset(dir)], outgoingOnTop: true }
      : { incoming: [offset(dir), AT_REST], outgoing: STILL, outgoingOnTop: false }
  return back
    ? { incoming: [offset(dir, -1), AT_REST], outgoing: [AT_REST, offset(dir)], outgoingOnTop: false }
    : { incoming: [offset(dir), AT_REST], outgoing: [AT_REST, offset(dir, -1)], outgoingOnTop: false }
}

/** Re-validate an interaction that crossed the sandbox: a script in the frame
 *  can post anything, so the player trusts only what the parser accepts. */
export function sanitizeInteraction(raw: unknown): Interaction | null {
  if (!raw || typeof raw !== 'object') return null
  const i = raw as Partial<Interaction>
  if (
    i.section !== undefined &&
    (i.action !== 'navigate' ||
      i.target !== undefined ||
      !i.section ||
      typeof i.section.pageId !== 'string' ||
      typeof i.section.sectionId !== 'string')
  )
    return null
  const o: Partial<Record<keyof OverlaySettings, unknown>> = i.overlay && typeof i.overlay === 'object' ? i.overlay : {}
  const flag = (v: unknown) => (typeof v === 'boolean' ? String(v) : null)
  try {
    const [parsed] = parseInteractions({
      on: triggerString({ trigger: i.trigger ?? 'click', delay: i.delay, key: i.key }),
      action: actionString({ action: i.action ?? 'back', target: i.target, section: i.section }),
      transition: typeof i.transition === 'string' ? i.transition : null,
      duration: typeof i.duration === 'number' ? String(i.duration) : null,
      position: typeof o.position === 'string' ? o.position : null,
      offset: offsetString(o.offset),
      closeOutside: flag(o.closeOutside),
      backdrop: flag(o.backdrop),
    })
    return parsed ?? null
  } catch {
    return null
  }
}

function offsetString(v: unknown): string | null {
  if (!v || typeof v !== 'object') return null
  const { x, y } = v as { x?: unknown; y?: unknown }
  return typeof x === 'number' && typeof y === 'number' ? `${x},${y}` : null
}

/** A rect that crossed the sandbox: finite numbers, or null. */
export function sanitizeRect(raw: unknown): { x: number; y: number; width: number; height: number } | null {
  if (!raw || typeof raw !== 'object') return null
  const { x, y, width, height } = raw as Record<string, unknown>
  const ok = [x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) < 1e6)
  return ok ? { x: x as number, y: y as number, width: width as number, height: height as number } : null
}

/** A screen's box on the player's stage, in stage px. */
export interface StageBox {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Where an overlay's top-left goes on the stage, or null for a centred one
 * (the stage centres it itself). `base` is the box of the screen under the
 * overlays and `size` the overlay's drawn size. An edge or corner position
 * sits against that screen's edges; an anchored one at `anchor`, the
 * trigger's top-left plus the offset in the base screen's design px,
 * which may run past the screen's edges.
 */
export function overlayPlacement(
  position: OverlayPosition,
  base: StageBox,
  baseScale: number,
  size: { width: number; height: number },
  anchor: { x: number; y: number } | undefined,
): { left: number; top: number } | null {
  if (position === 'center') return null
  if (position === 'anchor')
    return anchor ? { left: base.left + anchor.x * baseScale, top: base.top + anchor.y * baseScale } : null
  const [v, h] = position.split('-') as ['top' | 'bottom', 'left' | 'center' | 'right']
  const left =
    h === 'left'
      ? base.left
      : h === 'right'
        ? base.left + base.width - size.width
        : base.left + (base.width - size.width) / 2
  const top = v === 'top' ? base.top : base.top + base.height - size.height
  return { left, top }
}

/** The scale that fits a frame inside the viewport, letterboxed. */
export function fitScale(frame: { width: number; height: number }, viewport: { w: number; h: number }): number {
  if (frame.width <= 0 || frame.height <= 0) return 1
  return Math.min(viewport.w / frame.width, viewport.h / frame.height)
}

/** Auto fits ordinary screens whole and lets long pages scroll at their design
 *  width or narrower. The explicit modes always keep the viewer's choice. */
const PROTO_SCALINGS = ['auto', 'actual', 'responsive', 'fit-width', 'fit', 'fill'] as const
export type ProtoScaling = (typeof PROTO_SCALINGS)[number]

const DEFAULT_PROTO_SCALING: ProtoScaling = 'auto'

export function isProtoScaling(value: unknown): value is ProtoScaling {
  return (PROTO_SCALINGS as readonly unknown[]).includes(value)
}

/* Per browser, like the panel layout: it is how this device plays prototypes. */
const PROTO_SCALING_STORAGE_KEY = 'doop:proto-scaling'

export function readProtoScaling(): ProtoScaling {
  try {
    const stored = localStorage.getItem(PROTO_SCALING_STORAGE_KEY)
    if (isProtoScaling(stored)) return stored
  } catch {
    /* storage unavailable: the default stands */
  }
  return DEFAULT_PROTO_SCALING
}

export function saveProtoScaling(scaling: ProtoScaling): void {
  try {
    localStorage.setItem(PROTO_SCALING_STORAGE_KEY, scaling)
  } catch {
    /* the pick holds for this player only */
  }
}

/** A screen's document size (design px) and the scale it is drawn at. */
export interface ScreenLayout {
  width: number
  height: number
  scale: number
}

/** A screen as the stage lays it out: whether the box around it scrolls a
 *  screen larger than the stage, or clips it (Fill's crop, Fit's letterbox). */
export interface StageLayout extends ScreenLayout {
  scrolls: boolean
}

const DESKTOP_FRAME_WIDTH = 1024
const TALL_PHONE_ASPECT = 20 / 9

/** `scrollbar`: the width a vertical scrollbar takes from a scrolling
 *  stage, so a long page fitted to the width leaves it room. */
export function screenLayout(
  frame: { width: number; height: number },
  viewport: { w: number; h: number },
  scaling: ProtoScaling,
  scrollbar = 0,
): StageLayout {
  const size = { width: frame.width, height: frame.height }
  if (frame.width <= 0 || frame.height <= 0) return { ...size, scale: 1, scrolls: false }
  switch (scaling) {
    case 'actual':
      return { ...size, scale: 1, scrolls: true }
    case 'responsive':
      return { width: Math.max(1, viewport.w), height: Math.max(1, viewport.h), scale: 1, scrolls: true }
    case 'fit-width':
      return { ...size, scale: viewport.w / frame.width, scrolls: true }
    case 'fill':
      return { ...size, scale: Math.max(viewport.w / frame.width, viewport.h / frame.height), scrolls: false }
    case 'auto': {
      const maxScreenAspect = frame.width >= DESKTOP_FRAME_WIDTH ? 1 : TALL_PHONE_ASPECT
      if (frame.height / frame.width > maxScreenAspect) {
        const widthScale = Math.min(1, viewport.w / frame.width)
        if (frame.height * widthScale > viewport.h) {
          const available = Math.max(1, viewport.w - scrollbar)
          return { ...size, scale: Math.min(1, available / frame.width), scrolls: true }
        }
      }
      return { ...size, scale: Math.min(1, fitScale(frame, viewport)), scrolls: false }
    }
    case 'fit':
      return { ...size, scale: Math.min(1, fitScale(frame, viewport)), scrolls: false }
  }
}

/** Where a player screen sits in the flow, as its browser history entry
 *  records it: the frame shown and how many screens deep it is. */
export interface ProtoPlace {
  frameId: string
  depth: number
}

export function protoHistoryState(frameId: string, depth: number): { doopProto: true } & ProtoPlace {
  return { doopProto: true, frameId, depth }
}

/** The place a popstate landed on; null for an entry the player did not write. */
export function readProtoHistory(state: unknown): ProtoPlace | null {
  if (!state || typeof state !== 'object') return null
  const s = state as Partial<{ doopProto: unknown } & ProtoPlace>
  if (s.doopProto !== true || typeof s.frameId !== 'string') return null
  if (typeof s.depth !== 'number' || !Number.isInteger(s.depth) || s.depth < 0) return null
  return { frameId: s.frameId, depth: s.depth }
}

/** How the player follows the browser to `target`: nothing when it is the
 *  screen already shown, Back (its transition reversed) when it is the screen
 *  one below on the stack, otherwise a jump straight to it. Depth, not the
 *  frame id, tells the screens apart, so A → B → A walks back through B. */
export function historyStep(stack: readonly ProtoPlace[], target: ProtoPlace): 'none' | 'back' | 'jump' {
  const top = stack.at(-1)
  if (top && top.depth === target.depth && top.frameId === target.frameId) return 'none'
  const prev = stack.at(-2)
  if (top && prev && prev.depth === target.depth && prev.frameId === target.frameId && top.depth === prev.depth + 1)
    return 'back'
  return 'jump'
}

/** Where the player stands when a mouse's side button comes up. */
export interface SideButtonPlace {
  /** the depth of the screen on top */
  depth: number
  /** an overlay is open over it */
  overlay: boolean
  /** the full-page route, whose screens are browser history entries */
  history: boolean
  /** the desktop app, where the history behind the prototype is the last tab */
  shell: boolean
}

/** What a mouse's Back or Forward button does in the player: the player's own
 *  Back (`back`: close the overlay, else one screen back), a step of the
 *  browser's history, or nothing. Presenting over the editor only Back does
 *  anything. On the full page the screens are history entries: Forward is the
 *  history's, and so is Back while an earlier screen is behind this one. The
 *  depth says so, not the player's stack, which Restart empties while the
 *  entries stay. Back on the first screen leaves, as the browser's own Back
 *  does, except in the desktop app, where it would switch tabs. */
export function sideButtonMove(
  direction: SideButtonStep,
  place: SideButtonPlace,
): 'back' | 'history-back' | 'history-forward' | 'none' {
  if (direction === 'forward') return place.history ? 'history-forward' : 'none'
  if (place.overlay || !place.history) return 'back'
  return place.depth > 0 || !place.shell ? 'history-back' : 'none'
}

/** A frame a viewer can go to: not hidden, and not a standalone shape on the canvas. */
function steppable(frame: Frame): boolean {
  return !frame.hidden && !(frame.html && isCanvasElementHtml(frame.html))
}

/** The frames a viewer can jump to, page by page in reading order: every
 *  frame that is not hidden and not a standalone shape on the canvas. */
export function jumpTargets(
  canvas: Pick<Canvas, 'id' | 'pages' | 'frames'>,
): { page: CanvasPageInfo; frames: Frame[] }[] {
  const shown = canvas.frames.filter(steppable)
  return canvasPages(canvas)
    .map((page) => ({
      page,
      frames: readingOrder(shown.filter((f) => framePageId(canvas, f) === page.id)),
    }))
    .filter((group) => group.frames.length)
}

/** Where the screen shown sits among its page's frames, for the player's
 *  ‹ n / N › pager (Figma's): its 1-based place, the count, and the frames
 *  either side. Null when the screen is not one of them (a hidden frame) or
 *  its page has no other frame to step to. */
export interface PagerPlace {
  index: number
  total: number
  prev: string | null
  next: string | null
}

export function pagerPlace(canvas: Pick<Canvas, 'id' | 'pages' | 'frames'>, frameId: string): PagerPlace | null {
  const shown = canvas.frames.find((f) => f.id === frameId)
  if (!shown || !steppable(shown)) return null
  const page = framePageId(canvas, shown)
  const frames = readingOrder(canvas.frames.filter((f) => steppable(f) && framePageId(canvas, f) === page))
  if (frames.length < 2) return null
  const at = frames.findIndex((f) => f.id === frameId)
  return {
    index: at + 1,
    total: frames.length,
    prev: frames[at - 1]?.id ?? null,
    next: frames[at + 1]?.id ?? null,
  }
}
