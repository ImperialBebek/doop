/**
 * Image coordinates are relative to the shell. Cropping must leave the picture fixed on the canvas as the shell
 * changes.
 */
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { rotateVector } from '../../shared/frameRotation'
import type { Frame } from '../../shared/types'
import { movesHeight, movesWidth, type ResizeHandle } from './elementResize'
import type { StylePatch } from './frameBridge'
import { MOD_KEY } from './keys'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** The `<img>` box as fractions of its shell, and how the picture fits it. */
export interface ImageBox {
  left: number
  top: number
  width: number
  height: number
  /** its `object-fit` */
  fit?: string
  /** its `object-position` */
  position?: string
}

export type ImageResizeMode = 'crop' | 'squish' | null

const IS_MAC = MOD_KEY === '⌘'

/** What the modifiers held during an image resize ask for. */
export function imageResizeMode(e: Pick<MouseEvent, 'metaKey' | 'ctrlKey'>, mac: boolean = IS_MAC): ImageResizeMode {
  if (mac) {
    if (e.metaKey) return 'crop'
    if (e.ctrlKey) return 'squish'
    return null
  }
  return e.ctrlKey ? 'crop' : null
}

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

function serialize(doc: Document): string {
  return '<!doctype html>\n' + doc.documentElement.outerHTML
}

/** The one image of a standalone image shell, or null for anything else. */
function shellImage(doc: Document): HTMLImageElement | null {
  if (!doc.body.hasAttribute(DOOP_ATTR.canvasElement)) return null
  const layers = [...doc.body.children].filter((el) => !['STYLE', 'SCRIPT'].includes(el.tagName))
  const [only, ...rest] = layers
  if (!only || rest.length || only.tagName !== 'IMG' || only.getAttribute(DOOP_ATTR.drawing) !== 'image') return null
  return only as HTMLImageElement
}

/** A length as a fraction of `size`: `%`, `px` or a bare 0. */
function fraction(value: string, size: number, fallback: number): number | null {
  const v = value.trim()
  if (!v) return fallback
  const pct = /^(-?[\d.]+)%$/.exec(v)
  if (pct) return Number(pct[1]) / 100
  const px = /^(-?[\d.]+)(px)?$/.exec(v)
  if (px && size > 0) return Number(px[1]) / size
  return null
}

/** The image box of a standalone image shell at `frame`'s size, or null when
 *  the frame is not one or its image is placed some way this cannot read. */
export function imageShellBox(html: string, frame: Pick<Rect, 'width' | 'height'>): ImageBox | null {
  if (!html) return null
  const img = shellImage(parse(html))
  if (!img || img.style.position !== 'absolute') return null
  const left = fraction(img.style.left, frame.width, 0)
  const top = fraction(img.style.top, frame.height, 0)
  const width = fraction(img.style.width, frame.width, 1)
  const height = fraction(img.style.height, frame.height, 1)
  if (left === null || top === null || width === null || height === null || width <= 0 || height <= 0) return null
  return {
    left,
    top,
    width,
    height,
    fit: img.style.objectFit || undefined,
    position: img.style.objectPosition || undefined,
  }
}

/** The image's own inline styles (opacity, corner radius, filters…) keyed as
 *  React takes them, for drawing it outside its document while it is dragged. */
export function imageShellStyle(html: string): Record<string, string> {
  const img = html ? shellImage(parse(html)) : null
  const style: Record<string, string> = {}
  if (!img) return style
  for (const name of Array.from(img.style)) {
    const key = name.startsWith('--') ? name : name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    style[key] = img.style.getPropertyValue(name)
  }
  return style
}

/** The image's `src`, for drawing it outside its document while it is dragged. */
export function imageShellSrc(html: string): string | null {
  return html ? (shellImage(parse(html))?.getAttribute('src') ?? null) : null
}

export interface Size {
  width: number
  height: number
}

/** The picture's own size in CSS px, once the browser has it. Asked at the
 *  press; a pasted picture is usually in the cache by then, and a caller asks
 *  again on each move until it answers. */
export function pictureSize(src: string | null): () => Size | null {
  if (!src) return () => null
  const probe = new Image()
  probe.src = src
  return () =>
    probe.naturalWidth && probe.naturalHeight ? { width: probe.naturalWidth, height: probe.naturalHeight } : null
}

const CENTRED = new Set(['', 'center', 'center center', '50% 50%', '50%'])

/** Express picture bounds as fractions of the shell size. */
export function pictureBox(box: ImageBox, size: Size, natural: Size | null): ImageBox | null {
  const fit = box.fit || 'fill'
  if (fit === 'fill') return box
  if (!natural || natural.width <= 0 || natural.height <= 0 || size.width <= 0 || size.height <= 0) return null
  if (!CENTRED.has((box.position ?? '').trim())) return null
  const w = box.width * size.width
  const h = box.height * size.height
  const fitted = (scale: number) => ({ width: natural.width * scale, height: natural.height * scale })
  const contain = fitted(Math.min(w / natural.width, h / natural.height))
  const drawn =
    fit === 'contain'
      ? contain
      : fit === 'cover'
        ? fitted(Math.max(w / natural.width, h / natural.height))
        : fit === 'none'
          ? natural
          : fit === 'scale-down'
            ? contain.width < natural.width
              ? contain
              : natural
            : null
  if (!drawn) return null
  return {
    ...box,
    left: box.left + (w - drawn.width) / 2 / size.width,
    top: box.top + (h - drawn.height) / 2 / size.height,
    width: drawn.width / size.width,
    height: drawn.height / size.height,
  }
}

/** Compensate for the shell's movement so the picture stays put. */
export function croppedBox(box: ImageBox, from: Rect, to: Rect, rotation = 0): ImageBox {
  const rad = (-rotation * Math.PI) / 180
  const cx = to.x + to.width / 2 - (from.x + from.width / 2)
  const cy = to.y + to.height / 2 - (from.y + from.height / 2)
  /* the shift of the centre, in the frame's own axes */
  const dx = cx * Math.cos(rad) - cy * Math.sin(rad)
  const dy = cx * Math.sin(rad) + cy * Math.cos(rad)
  /* the new box's top-left corner, in the old box's own px */
  const ox = dx + (from.width - to.width) / 2
  const oy = dy + (from.height - to.height) / 2
  return {
    ...box,
    left: (box.left * from.width - ox) / to.width,
    top: (box.top * from.height - oy) / to.height,
    width: (box.width * from.width) / to.width,
    height: (box.height * from.height) / to.height,
  }
}

export function resizedImage(
  start: ImageBox,
  from: Rect,
  to: Rect,
  mode: ImageResizeMode,
  { rotation = 0, squishFrom = null }: { rotation?: number; squishFrom?: ImageBox | null } = {},
): ImageBox {
  if (mode === 'crop') return croppedBox(start, from, to, rotation)
  if (mode === 'squish') return { ...(squishFrom ?? start), fit: 'fill' }
  return start
}

export function keepsRatio(mode: ImageResizeMode): boolean {
  return mode === null
}

const pct = (n: number) => `${Number((n * 100).toFixed(4))}%`

/** The box as the CSS an `<img>` takes: percentages of its shell. */
export function imageBoxStyle(box: ImageBox): { left: string; top: string; width: string; height: string } {
  return { left: pct(box.left), top: pct(box.top), width: pct(box.width), height: pct(box.height) }
}

/** The shell's html with its image placed in `box`. A picture reaching past
 *  the shell is clipped by the document, which never scrolls to it. */
export function imageHtml(html: string, box: ImageBox): string {
  const doc = parse(html)
  const img = shellImage(doc)
  if (!img) return html
  const style = imageBoxStyle(box)
  img.style.left = style.left
  img.style.top = style.top
  img.style.width = style.width
  img.style.height = style.height
  if (box.fit) img.style.objectFit = box.fit
  if (box.position !== undefined) {
    if (box.position) img.style.objectPosition = box.position
    else img.style.removeProperty('object-position')
  }
  img.style.removeProperty('object-view-box')
  doc.documentElement.style.overflow = 'hidden'
  return serialize(doc)
}

/* ---- interactive crop mode ---- */

/** An image's position in its box as percentages (0–100 along each axis), as `object-position` reads. */
export interface FocalPoint {
  x: number
  y: number
}

export interface ViewBoxInsets {
  top: number
  right: number
  bottom: number
  left: number
}

const MIN_CROP_BOX_PX = 16
const MAX_CROP_ZOOM = 20
const COVER_EPSILON_PX = 0.5

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function roundPct(n: number): number {
  return Math.round(n * 100) / 100
}

const X_KEYWORDS: Record<string, number> = { left: 0, center: 50, right: 100 }
const Y_KEYWORDS: Record<string, number> = { top: 0, center: 50, bottom: 100 }

function parsePositionLength(token: string, boxSpan?: number, drawnSpan?: number): number | null {
  const pctMatch = /^(-?[\d.]+)%$/.exec(token)
  if (pctMatch) return Number(pctMatch[1])
  const pxMatch = /^(-?[\d.]+)(px)?$/.exec(token)
  if (pxMatch) {
    const val = Number(pxMatch[1])
    if (boxSpan !== undefined && drawnSpan !== undefined && Math.abs(boxSpan - drawnSpan) > 0.001) {
      return (val / (boxSpan - drawnSpan)) * 100
    }
    return val === 0 ? 0 : null
  }
  return null
}

/** Parse CSS `object-position` or `background-position` into percentages. */
export function parsePosition(value: string | undefined, box?: Size, drawn?: Size): FocalPoint {
  const raw = (value ?? '').trim().toLowerCase()
  if (!raw) return { x: 50, y: 50 }
  const tokens = raw.split(/\s+/)
  if (tokens.length === 1) {
    const t = tokens[0]!
    if (t in X_KEYWORDS) return { x: X_KEYWORDS[t]!, y: 50 }
    if (t in Y_KEYWORDS) return { x: 50, y: Y_KEYWORDS[t]! }
    const x = parsePositionLength(t, box?.width, drawn?.width)
    return { x: x ?? 50, y: 50 }
  }
  if (tokens.length === 2) {
    const [first, second] = tokens as [string, string]
    // Two keywords may appear in vertical-then-horizontal order (e.g. `top left`).
    if ((first === 'top' || first === 'bottom') && (second === 'left' || second === 'right' || second === 'center')) {
      return { x: X_KEYWORDS[second]!, y: Y_KEYWORDS[first]! }
    }
    const x = first in X_KEYWORDS ? X_KEYWORDS[first]! : (parsePositionLength(first, box?.width, drawn?.width) ?? 50)
    const y =
      second in Y_KEYWORDS ? Y_KEYWORDS[second]! : (parsePositionLength(second, box?.height, drawn?.height) ?? 50)
    return { x, y }
  }
  if (tokens.length === 4) {
    let x = 50
    let y = 50
    for (let i = 0; i < 4; i += 2) {
      const edge = tokens[i]!
      const off = tokens[i + 1]!
      if (edge === 'left' || edge === 'right') {
        const parsed = parsePositionLength(off, box?.width, drawn?.width)
        if (parsed !== null) x = edge === 'left' ? parsed : 100 - parsed
      } else if (edge === 'top' || edge === 'bottom') {
        const parsed = parsePositionLength(off, box?.height, drawn?.height)
        if (parsed !== null) y = edge === 'top' ? parsed : 100 - parsed
      }
    }
    return { x, y }
  }
  return { x: 50, y: 50 }
}

/** Parse CSS `object-view-box: inset(...)` percentage insets, or null when unset/invalid. */
export function parseObjectViewBox(value: string | undefined): ViewBoxInsets | null {
  const raw = (value ?? '').trim()
  if (!raw || raw === 'none') return null
  const match = /^inset\(\s*([^)]+)\s*\)$/i.exec(raw)
  if (!match) return null
  const parts = match[1]!.trim().split(/\s+/)
  if (parts.length < 1 || parts.length > 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (part === '0') {
      nums.push(0)
      continue
    }
    const m = /^(-?[\d.]+)%$/.exec(part)
    if (!m) return null
    nums.push(Number(m[1]))
  }
  const top = nums[0]!
  const right = nums.length >= 2 ? nums[1]! : top
  const bottom = nums.length >= 3 ? nums[2]! : top
  const left = nums.length === 4 ? nums[3]! : right
  if (top + bottom >= 99.9 || left + right >= 99.9) return null
  if (Math.abs(top) < 1e-4 && Math.abs(right) < 1e-4 && Math.abs(bottom) < 1e-4 && Math.abs(left) < 1e-4) return null
  return { top, right, bottom, left }
}

/** Resolve CSS `background-size` into rendered pixel dimensions inside `box`. */
export function parseBackgroundSize(value: string | undefined, box: Size, natural: Size): Size {
  const raw = (value ?? '').trim().toLowerCase()
  const ratio = natural.width > 0 && natural.height > 0 ? natural.width / natural.height : 1
  if (!raw || raw === 'auto' || raw === 'auto auto') return { ...natural }
  if (raw === 'cover') {
    const scale = Math.max(box.width / natural.width, box.height / natural.height)
    return { width: natural.width * scale, height: natural.height * scale }
  }
  if (raw === 'contain') {
    const scale = Math.min(box.width / natural.width, box.height / natural.height)
    return { width: natural.width * scale, height: natural.height * scale }
  }
  const tokens = raw.split(/\s+/)
  const parseDim = (token: string | undefined, span: number): number | null => {
    if (!token || token === 'auto') return null
    const pctMatch = /^([\d.]+)%$/.exec(token)
    if (pctMatch) return (Number(pctMatch[1]) / 100) * span
    const pxMatch = /^([\d.]+)px$/.exec(token)
    if (pxMatch) return Number(pxMatch[1])
    return null
  }
  const w = parseDim(tokens[0], box.width)
  const h = parseDim(tokens[1], box.height)
  if (w !== null && h !== null) return { width: w, height: h }
  if (w !== null) return { width: w, height: w / ratio }
  if (h !== null) return { width: h * ratio, height: h }
  return { ...natural }
}

/** The minimum rectangle covering `box` at `natural`'s aspect ratio, aligned at `focal`. */
export function coverImageRect(box: Size, natural: Size, focal: FocalPoint = { x: 50, y: 50 }): Rect {
  const safeNat =
    natural.width > 0 && natural.height > 0
      ? natural
      : { width: Math.max(1, box.width), height: Math.max(1, box.height) }
  const scale = Math.max(box.width / safeNat.width, box.height / safeNat.height)
  const width = safeNat.width * scale
  const height = safeNat.height * scale
  return {
    x: (box.width - width) * (focal.x / 100),
    y: (box.height - height) * (focal.y / 100),
    width,
    height,
  }
}

/** Clamp `image`'s position so it continues to cover `box` (or stays within `box` if smaller). */
export function clampImagePan(image: Rect, box: Rect): Rect {
  const minX = Math.min(box.x, box.x + box.width - image.width)
  const maxX = Math.max(box.x, box.x + box.width - image.width)
  const minY = Math.min(box.y, box.y + box.height - image.height)
  const maxY = Math.max(box.y, box.y + box.height - image.height)
  return {
    ...image,
    x: clamp(image.x, minX, maxX),
    y: clamp(image.y, minY, maxY),
  }
}

export function snapPanToCenter(image: Rect, box: Rect, tolerance: number): { image: Rect; x: boolean; y: boolean } {
  const dx = box.x + box.width / 2 - (image.x + image.width / 2)
  const dy = box.y + box.height / 2 - (image.y + image.height / 2)
  const x = Math.abs(image.width - box.width) > COVER_EPSILON_PX && Math.abs(dx) <= tolerance
  const y = Math.abs(image.height - box.height) > COVER_EPSILON_PX && Math.abs(dy) <= tolerance
  return { image: { ...image, x: x ? image.x + dx : image.x, y: y ? image.y + dy : image.y }, x, y }
}

/** The crop zoom slider's scale: a share of its track (0 to 1) for a zoom factor, logarithmic so the
 *  first doubling takes as much track as the last. */
export function zoomToSlider(zoomFactor: number): number {
  return clamp(Math.log(Math.max(1, zoomFactor)) / Math.log(MAX_CROP_ZOOM), 0, 1)
}

/** The zoom factor at a share of the crop zoom slider's track. */
export function sliderToZoom(share: number): number {
  return Math.pow(MAX_CROP_ZOOM, clamp(share, 0, 1))
}

/** Compute where the full picture initially sits (relative to the element's box) when entering crop mode. */
export function initialCropImageRect(opts: {
  kind: 'shell' | 'img' | 'background'
  box: Size
  natural: Size
  size: string
  repeat?: string
  position: string
  viewBox?: string
  shellBox?: ImageBox | null
}): Rect {
  const { kind, box, natural, size, repeat = 'no-repeat', position, viewBox, shellBox } = opts
  const boxRect: Rect = { x: 0, y: 0, width: box.width, height: box.height }
  const covers = (r: Rect) =>
    r.width >= box.width - COVER_EPSILON_PX &&
    r.height >= box.height - COVER_EPSILON_PX &&
    r.x <= COVER_EPSILON_PX &&
    r.y <= COVER_EPSILON_PX &&
    r.x + r.width >= box.width - COVER_EPSILON_PX &&
    r.y + r.height >= box.height - COVER_EPSILON_PX

  if (kind === 'shell' && shellBox) {
    const imgRect: Rect = {
      x: shellBox.left * box.width,
      y: shellBox.top * box.height,
      width: shellBox.width * box.width,
      height: shellBox.height * box.height,
    }
    const fit = shellBox.fit || 'fill'
    if (fit === 'fill') {
      return covers(imgRect) ? imgRect : coverImageRect(box, natural, parsePosition(position))
    }
    const inner = initialCropImageRect({
      kind: 'img',
      box: { width: imgRect.width, height: imgRect.height },
      natural,
      size: fit,
      position: shellBox.position ?? position,
      viewBox,
    })
    const combined: Rect = {
      x: imgRect.x + inner.x,
      y: imgRect.y + inner.y,
      width: inner.width,
      height: inner.height,
    }
    return covers(combined) ? combined : coverImageRect(box, natural, parsePosition(position))
  }

  if (kind === 'img') {
    const insets = parseObjectViewBox(viewBox)
    if (insets) {
      const fracX = 1 - (insets.left + insets.right) / 100
      const fracY = 1 - (insets.top + insets.bottom) / 100
      const viewNat = { width: natural.width * fracX, height: natural.height * fracY }
      const pos = parsePosition(position)
      const viewRect = coverImageRect(box, viewNat, pos)
      const fullW = viewRect.width / fracX
      const fullH = viewRect.height / fracY
      return clampImagePan(
        {
          x: viewRect.x - (insets.left / 100) * fullW,
          y: viewRect.y - (insets.top / 100) * fullH,
          width: fullW,
          height: fullH,
        },
        boxRect,
      )
    }
    if (size === 'cover') return coverImageRect(box, natural, parsePosition(position))
    if (
      size === 'none' &&
      natural.width >= box.width - COVER_EPSILON_PX &&
      natural.height >= box.height - COVER_EPSILON_PX
    ) {
      const pos = parsePosition(position, box, natural)
      return clampImagePan(
        {
          x: (box.width - natural.width) * (pos.x / 100),
          y: (box.height - natural.height) * (pos.y / 100),
          width: natural.width,
          height: natural.height,
        },
        boxRect,
      )
    }
    return coverImageRect(box, natural, parsePosition(position))
  }

  // background image
  if (size === 'cover') return coverImageRect(box, natural, parsePosition(position))
  if (repeat === 'no-repeat' && size !== 'contain' && size !== '100% 100%') {
    const drawn = parseBackgroundSize(size, box, natural)
    if (drawn.width >= box.width - COVER_EPSILON_PX && drawn.height >= box.height - COVER_EPSILON_PX) {
      const pos = parsePosition(position, box, drawn)
      return clampImagePan(
        {
          x: (box.width - drawn.width) * (pos.x / 100),
          y: (box.height - drawn.height) * (pos.y / 100),
          width: drawn.width,
          height: drawn.height,
        },
        boxRect,
      )
    }
  }
  return coverImageRect(box, natural, parsePosition(position))
}

/** Scale the full picture from a corner or edge handle in crop mode, keeping its
 *  natural aspect ratio and clamping so it always covers `box`. */
export function resizeCropImage(
  handle: ResizeHandle,
  startImage: Rect,
  box: Rect,
  natural: Size,
  delta: { dx: number; dy: number },
  { fromCenter = false }: { fromCenter?: boolean } = {},
): Rect {
  const ratio =
    natural.width > 0 && natural.height > 0
      ? natural.width / natural.height
      : startImage.width / Math.max(1, startImage.height)
  const coverW = Math.max(box.width, box.height * ratio)
  const maxW = coverW * MAX_CROP_ZOOM
  const sx = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0
  const sy = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0
  const mul = fromCenter ? 2 : 1

  let targetW = startImage.width
  if (movesWidth(handle) && movesHeight(handle)) {
    const candW = startImage.width + sx * delta.dx * mul
    const candH = startImage.height + sy * delta.dy * mul
    const scaleW = candW / Math.max(1, startImage.width)
    const scaleH = candH / Math.max(1, startImage.height)
    targetW = startImage.width * (Math.abs(scaleW - 1) >= Math.abs(scaleH - 1) ? scaleW : scaleH)
  } else if (movesWidth(handle)) {
    targetW = startImage.width + sx * delta.dx * mul
  } else {
    targetW = (startImage.height + sy * delta.dy * mul) * ratio
  }

  const width = clamp(targetW, coverW, maxW)
  const height = width / ratio

  let x: number
  let y: number
  if (fromCenter) {
    x = startImage.x + (startImage.width - width) / 2
    y = startImage.y + (startImage.height - height) / 2
  } else {
    x =
      sx < 0
        ? startImage.x + startImage.width - width
        : sx > 0
          ? startImage.x
          : startImage.x + (startImage.width - width) / 2
    y =
      sy < 0
        ? startImage.y + startImage.height - height
        : sy > 0
          ? startImage.y
          : startImage.y + (startImage.height - height) / 2
  }
  return clampImagePan({ x, y, width, height }, box)
}

/** Current zoom factor of `image` relative to the minimum cover size of `box` (1 = 100%). */
export function cropZoomFactor(image: Rect, box: Size, natural: Size): number {
  const cover = coverImageRect(box, natural)
  if (cover.width <= 0) return 1
  return Math.max(1, image.width / cover.width)
}

/** Scale `image` to `zoomFactor` (relative to cover size) about the center of `box`, clamped to cover `box`. */
export function zoomCropImage(image: Rect, box: Rect, natural: Size, zoomFactor: number): Rect {
  const cover = coverImageRect({ width: box.width, height: box.height }, natural)
  const clampedZoom = clamp(zoomFactor, 1, MAX_CROP_ZOOM)
  const nextW = cover.width * clampedZoom
  const nextH = cover.height * clampedZoom
  const boxCx = box.x + box.width / 2
  const boxCy = box.y + box.height / 2
  const fx = image.width > 0 ? (boxCx - image.x) / image.width : 0.5
  const fy = image.height > 0 ? (boxCy - image.y) / image.height : 0.5
  return clampImagePan(
    {
      x: boxCx - fx * nextW,
      y: boxCy - fy * nextH,
      width: nextW,
      height: nextH,
    },
    box,
  )
}

/** Move edges/corners of the crop box (standalone image shell) while the picture stays fixed. */
export function resizeCropBox(
  handle: ResizeHandle,
  startBox: Rect,
  image: Rect,
  delta: { dx: number; dy: number },
): Rect {
  let left = startBox.x
  let right = startBox.x + startBox.width
  let top = startBox.y
  let bottom = startBox.y + startBox.height

  const imgLeft = image.x
  const imgRight = image.x + image.width
  const imgTop = image.y
  const imgBottom = image.y + image.height
  const minW = Math.min(MIN_CROP_BOX_PX, image.width)
  const minH = Math.min(MIN_CROP_BOX_PX, image.height)

  if (handle.includes('w')) left = clamp(startBox.x + delta.dx, imgLeft, right - minW)
  if (handle.includes('e')) right = clamp(startBox.x + startBox.width + delta.dx, left + minW, imgRight)
  if (handle.includes('n')) top = clamp(startBox.y + delta.dy, imgTop, bottom - minH)
  if (handle.includes('s')) bottom = clamp(startBox.y + startBox.height + delta.dy, top + minH, imgBottom)

  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** Convert a crop-mode image rect into CSS inline styles for an `<img>` or `background-image`. */
export function cropToStylePatch(kind: 'img' | 'background', box: Size, image: Rect, natural: Size): StylePatch {
  const cover = coverImageRect(box, natural)
  const atCoverScale =
    Math.abs(image.width - cover.width) <= COVER_EPSILON_PX && Math.abs(image.height - cover.height) <= COVER_EPSILON_PX

  const pctX =
    Math.abs(box.width - image.width) > COVER_EPSILON_PX
      ? roundPct(clamp((image.x / (box.width - image.width)) * 100, 0, 100))
      : 50
  const pctY =
    Math.abs(box.height - image.height) > COVER_EPSILON_PX
      ? roundPct(clamp((image.y / (box.height - image.height)) * 100, 0, 100))
      : 50

  if (kind === 'background') {
    if (atCoverScale) {
      return {
        'background-size': 'cover',
        'background-position': `${pctX}% ${pctY}%`,
        'background-repeat': 'no-repeat',
      }
    }
    const widthPct = roundPct((image.width / Math.max(1, box.width)) * 100)
    const sizeValue =
      natural.width > 0 && natural.height > 0
        ? `${widthPct}% auto`
        : `${widthPct}% ${roundPct((image.height / Math.max(1, box.height)) * 100)}%`
    return {
      'background-size': sizeValue,
      'background-position': `${pctX}% ${pctY}%`,
      'background-repeat': 'no-repeat',
    }
  }

  // kind === 'img'
  if (atCoverScale) {
    return {
      'object-fit': 'cover',
      'object-position': `${pctX}% ${pctY}%`,
      'object-view-box': null,
    }
  }
  const left = roundPct(clamp((-image.x / Math.max(1, image.width)) * 100, 0, 99))
  const right = roundPct(clamp(((image.width + image.x - box.width) / Math.max(1, image.width)) * 100, 0, 99))
  const top = roundPct(clamp((-image.y / Math.max(1, image.height)) * 100, 0, 99))
  const bottom = roundPct(clamp(((image.height + image.y - box.height) / Math.max(1, image.height)) * 100, 0, 99))
  // Fallback focal point for engines without `object-view-box`: keep the visible center in view.
  const focalX = roundPct(clamp(((box.width / 2 - image.x) / Math.max(1, image.width)) * 100, 0, 100))
  const focalY = roundPct(clamp(((box.height / 2 - image.y) / Math.max(1, image.height)) * 100, 0, 100))
  return {
    'object-fit': 'cover',
    'object-position': `${focalX}% ${focalY}%`,
    'object-view-box': `inset(${top}% ${right}% ${bottom}% ${left}%)`,
  }
}

/** Convert a crop-mode box + image rect into a Frame patch for a standalone pasted image shell. */
export function cropToShellPatch(
  frame: Pick<Frame, 'x' | 'y' | 'width' | 'height' | 'rotation' | 'html'>,
  box: Rect,
  image: Rect,
  fit: 'cover' | 'fill' = 'cover',
): Partial<Frame> {
  const imgBox: ImageBox = {
    left: (image.x - box.x) / Math.max(1, box.width),
    top: (image.y - box.y) / Math.max(1, box.height),
    width: image.width / Math.max(1, box.width),
    height: image.height / Math.max(1, box.height),
    fit,
    position: '50% 50%',
  }
  const html = imageHtml(frame.html, imgBox)
  const boxChanged =
    Math.abs(box.x) > 0.01 ||
    Math.abs(box.y) > 0.01 ||
    Math.abs(box.width - frame.width) > 0.01 ||
    Math.abs(box.height - frame.height) > 0.01
  if (!boxChanged) return { html }
  const localShift = {
    x: box.x + box.width / 2 - frame.width / 2,
    y: box.y + box.height / 2 - frame.height / 2,
  }
  const worldShift = rotateVector(localShift, frame.rotation ?? 0)
  const width = Math.max(1, Math.round(box.width))
  const height = Math.max(1, Math.round(box.height))
  const x = Math.round(frame.x + frame.width / 2 + worldShift.x - width / 2)
  const y = Math.round(frame.y + frame.height / 2 + worldShift.y - height / 2)
  return { x, y, width, height, html }
}
