import type { Frame } from '../../shared/types'
import { snapshotFrame } from './frameBridge'
import { composeFrame } from './frameCompose'
import { useStore } from './store'
import { loadFramePages } from './ws'

/**
 * An SVG drawn as an image cannot fetch external resources. Fail on missing assets so the caller can fall back
 * to a server render.
 */

type RasterType = 'png' | 'jpeg'

/** A box inside the frame, in frame pixels. */
export interface ClipRect {
  x: number
  y: number
  width: number
  height: number
}

export interface RasterOptions {
  /** output pixel density; 2 for a retina export */
  scale: number
  type: RasterType
  /** JPEG only, 0-1 */
  quality?: number
  /** the whole render, fetches included, gives up when this fires */
  signal?: AbortSignal
  /** Even a partial export needs the full frame for layout. */
  clip?: ClipRect
}

const RESOURCE_FETCH_MS = 15_000

export async function rasterizeFrame(frame: Frame, opts: RasterOptions): Promise<Blob> {
  const signal = opts.signal ?? AbortSignal.timeout(RESOURCE_FETCH_MS)
  const snapshot = await snapshotFrame(frame.id)
  /* an unmounted frame renders from its saved HTML; a mounted one whose
     pixels cannot all be read is for the server */
  if (snapshot && snapshot.html === null) throw new Error('the frame cannot be drawn here')
  const html = snapshot?.html ?? (await savedHtml(frame))
  const svg = await inlineDocument(html, { width: frame.width, height: frame.height, signal })
  return drawSvg(svg, { width: frame.width, height: frame.height, ...opts })
}

/** A small backing layer for the live document during a deep zoom out. Never
 * open a page, fall back to saved HTML or ask the server for a screenshot. */
export async function zoomPreview(frameId: string, width: number, height: number, signal: AbortSignal) {
  const snapshot = await snapshotFrame(frameId)
  if (!snapshot?.html || signal.aborted) return null
  const svg = await inlineDocument(snapshot.html, { width, height, signal, preview: true })
  signal.throwIfAborted()
  // The preview only needs to cover the overview. Bound its longest edge
  // even on a very tall document.
  const scale = Math.min(1, 768 / Math.max(width, height))
  return paintSvg(svg, { width, height, scale, signal })
}

/** The HTML of a frame that is not on screen: read with its page first when
 *  this browser has not loaded that page, so it never draws a blank or old copy. */
async function savedHtml(frame: Frame): Promise<string> {
  await loadFramePages([frame.id])
  /* the store's source, as a document of its own: the canvas's styles composed in */
  return composeFrame(useStore.getState().canvas?.frames.find((f) => f.id === frame.id)?.html ?? frame.html)
}

export async function frameSvg(frame: Frame, opts: { clip?: ClipRect; signal?: AbortSignal } = {}): Promise<Blob> {
  const signal = opts.signal ?? AbortSignal.timeout(RESOURCE_FETCH_MS)
  const snapshot = await snapshotFrame(frame.id)
  if (snapshot && snapshot.html === null) throw new Error('the frame cannot be drawn here')
  const svg = await inlineDocument(snapshot?.html ?? (await savedHtml(frame)), {
    width: frame.width,
    height: frame.height,
    signal,
    clip: opts.clip,
    background: '#fff',
    standalone: true,
  })
  return new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
}

/** Round outward to include partially covered pixels. */
export function clipToFrame(
  rect: { x: number; y: number; width: number; height: number },
  frame: { width: number; height: number },
): ClipRect | null {
  const left = Math.max(0, Math.floor(rect.x))
  const top = Math.max(0, Math.floor(rect.y))
  const right = Math.min(frame.width, Math.ceil(rect.x + rect.width))
  const bottom = Math.min(frame.height, Math.ceil(rect.y + rect.height))
  if (right <= left || bottom <= top) return null
  return { x: left, y: top, width: right - left, height: bottom - top }
}

export async function cropRaster(
  image: Blob,
  clip: ClipRect,
  opts: Pick<RasterOptions, 'scale' | 'type' | 'quality'>,
): Promise<Blob> {
  const bitmap = await createImageBitmap(image)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(clip.width * opts.scale))
  canvas.height = Math.max(1, Math.round(clip.height * opts.scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no 2d canvas')
  ctx.drawImage(bitmap, -Math.round(clip.x * opts.scale), -Math.round(clip.y * opts.scale))
  return encode(canvas, opts)
}

interface InlineOptions {
  /** Automatic previews can only fetch public Doop assets. */
  preview?: boolean
  width: number
  height: number
  signal: AbortSignal
  /** the part of the document the SVG shows, by its viewBox; all of it when unset */
  clip?: ClipRect
  /** painted under the document; transparent when unset */
  background?: string
  /** Opening the SVG as a document changes the viewport. Freeze viewport-dependent CSS at the frame size. */
  standalone?: boolean
}

/* a number glued to a viewport unit, not inside a word or a base64 run */
const VIEWPORT_UNIT = /(?<![\w+/=.-])(-?\d*\.?\d+)(s|l|d)?(vh|vw|vmin|vmax)(?![\w+/=])/gi

/** `100vh` as the frame's px, `50vw` as half its width, and so on. */
export function pinViewportUnits(css: string, size: { width: number; height: number }): string {
  return css.replace(VIEWPORT_UNIT, (_whole, amount: string, _kind: string | undefined, unit: string) => {
    const lower = unit.toLowerCase()
    const side =
      lower === 'vh'
        ? size.height
        : lower === 'vw'
          ? size.width
          : lower === 'vmin'
            ? Math.min(size.width, size.height)
            : Math.max(size.width, size.height)
    return `${Math.round(Number(amount) * side * 100) / 10_000}px`
  })
}

/* CSSRule.MEDIA_RULE: the rules come from another window, so `instanceof`
   cannot tell them apart */
const MEDIA_RULE = 4

/** Evaluate media queries against a window the size of the frame. */
class FrameViewport {
  private frame: HTMLIFrameElement | null = null
  private readonly size: { width: number; height: number }

  constructor(size: { width: number; height: number }) {
    this.size = size
  }

  /** before url()s are inlined, so no data: URL is ever rewritten */
  units(css: string): string {
    return pinViewportUnits(css, this.size)
  }

  matches(query: string): boolean {
    return !query.trim() || this.window().matchMedia(query).matches
  }

  /** `css` with each top-level `@media` rule unwrapped when the frame
   *  matches it and dropped when not; the rest is the CSSOM's own text. */
  media(css: string): string {
    if (!/@media/i.test(css)) return css
    const doc = this.window().document
    const style = doc.createElement('style')
    style.textContent = css
    doc.head.append(style)
    try {
      const rules = style.sheet?.cssRules
      return rules ? this.serialize(rules) : css
    } finally {
      style.remove()
    }
  }

  dispose(): void {
    this.frame?.remove()
    this.frame = null
  }

  private serialize(rules: CSSRuleList): string {
    return Array.from(rules, (rule) => {
      if (rule.type !== MEDIA_RULE) return rule.cssText
      const media = rule as CSSMediaRule
      return this.matches(media.media.mediaText) ? this.serialize(media.cssRules) : ''
    }).join('\n')
  }

  private window(): Window {
    if (!this.frame) {
      const frame = document.createElement('iframe')
      frame.setAttribute('aria-hidden', 'true')
      frame.tabIndex = -1
      frame.style.cssText = `position:fixed;left:-100000px;top:0;border:0;visibility:hidden;width:${this.size.width}px;height:${this.size.height}px`
      document.body.append(frame)
      /* laid out now, so its media queries see its size */
      void frame.offsetWidth
      this.frame = frame
    }
    const win = this.frame.contentWindow
    if (!win) throw new Error('no viewport to match media against')
    return win
  }
}

/* what would run once the SVG is opened as a page: inline handlers, and
   links or forms into script */
const SCRIPT_URL = /^\s*(javascript|vbscript):/i
const URL_ATTRS = ['href', 'xlink:href', 'src', 'action', 'formaction'] as const

function stripExecutable(doc: Document): void {
  for (const el of doc.querySelectorAll('*')) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.toLowerCase().startsWith('on')) el.removeAttribute(attr.name)
    }
    for (const name of URL_ATTRS) {
      if (SCRIPT_URL.test(el.getAttribute(name) ?? '')) el.removeAttribute(name)
    }
  }
}

/* an XML name without a colon (XML 1.0 NCName) */
const NAME_START =
  'A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D' +
  '\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}'
const NAME_REST = `${NAME_START}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040`
const XML_ATTR_NAME = new RegExp(`^(xml:)?[${NAME_START}][${NAME_REST}]*$`, 'u')

/* HTML can contain comments and attribute names that serialize into invalid XML. */
function dropNonXml(root: Document | DocumentFragment): void {
  const comments = (root.ownerDocument ?? (root as Document)).createTreeWalker(root, NodeFilter.SHOW_COMMENT)
  const found: Node[] = []
  while (comments.nextNode()) found.push(comments.currentNode)
  for (const comment of found) comment.parentNode?.removeChild(comment)
  for (const el of root.querySelectorAll('*')) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.namespaceURI === null && !XML_ATTR_NAME.test(attr.name)) el.removeAttributeNode(attr)
    }
    if (el instanceof HTMLTemplateElement) dropNonXml(el.content)
  }
}

export async function inlineDocument(html: string, opts: InlineOptions): Promise<string> {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const base = new URL(doc.querySelector('base[href]')?.getAttribute('href') ?? '', document.baseURI).href
  const viewport = opts.standalone ? new FrameViewport(opts) : null
  try {
    return await inlineInto(doc, base, new ResourceCache(opts.signal, viewport, opts.preview), viewport, opts)
  } finally {
    viewport?.dispose()
  }
}

async function inlineInto(
  doc: Document,
  base: string,
  resources: ResourceCache,
  viewport: FrameViewport | null,
  opts: InlineOptions,
): Promise<string> {
  const units = (css: string) => viewport?.units(css) ?? css
  const settleMedia = (css: string) => viewport?.media(css) ?? css

  /* nothing embeds inside an SVG image: a nested document would be a hole
     in the picture, so a frame holding one is for the server's browser */
  if (doc.querySelector('iframe, object, embed')) throw new Error('the frame embeds a document')
  /* nothing runs inside one either: scripts, and the <base> that has done its job */
  for (const el of doc.querySelectorAll('script, base, link:not([rel~="stylesheet"])')) el.remove()
  stripExecutable(doc)
  dropNonXml(doc)

  const work: Promise<void>[] = []
  for (const link of doc.querySelectorAll('link[rel~="stylesheet"][href]')) {
    work.push(
      (async () => {
        const href = new URL(link.getAttribute('href') ?? '', base).href
        const css = await resources.text(href)
        const style = doc.createElement('style')
        const media = link.getAttribute('media')
        if (media) style.setAttribute('media', media)
        style.textContent = settleMedia(await inlineCssUrls(units(css), href, resources))
        link.replaceWith(style)
      })(),
    )
  }
  for (const style of doc.querySelectorAll('style')) {
    work.push(
      (async () => {
        style.textContent = settleMedia(await inlineCssUrls(units(style.textContent ?? ''), base, resources))
      })(),
    )
  }
  for (const el of doc.querySelectorAll('[style]')) {
    const inline = units(el.getAttribute('style') ?? '')
    el.setAttribute('style', inline)
    if (!/url\(/i.test(inline)) continue
    work.push(
      (async () => {
        el.setAttribute('style', await inlineCssUrls(inline, base, resources))
      })(),
    )
  }
  for (const img of doc.querySelectorAll('img, input[type="image"], video[poster]')) {
    /* one source per image: the browser picked from srcset by the frame's
       own viewport, which is the width the SVG gets too, so src is right */
    img.removeAttribute('srcset')
    img.removeAttribute('sizes')
    img.removeAttribute('loading')
    const attr = img.tagName === 'VIDEO' ? 'poster' : 'src'
    work.push(inlineAttr(img, attr, base, resources))
  }
  for (const source of doc.querySelectorAll('picture > source')) source.remove()
  for (const image of doc.querySelectorAll('image')) {
    work.push(inlineAttr(image, image.hasAttribute('href') ? 'href' : 'xlink:href', base, resources))
  }
  await Promise.all(work)
  /* a sheet for one media applies or not, judged by the frame's viewport */
  if (viewport) {
    for (const style of doc.querySelectorAll('style[media]')) {
      if (viewport.matches(style.getAttribute('media') ?? '')) style.removeAttribute('media')
      else style.remove()
    }
  }

  /* the XML serializer gives an HTML document's root its xhtml namespace */
  const body = new XMLSerializer().serializeToString(doc.documentElement)
  const { width, height, clip } = opts
  const box = clip ? ` viewBox="${clip.x} ${clip.y} ${clip.width} ${clip.height}"` : ''
  const ground = opts.background ? `<rect width="${width}" height="${height}" fill="${opts.background}"/>` : ''
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${clip?.width ?? width}" height="${clip?.height ?? height}"${box}>` +
    `${ground}<foreignObject width="${width}" height="${height}">${body}</foreignObject></svg>`
  )
}

async function inlineAttr(el: Element, attr: string, base: string, resources: ResourceCache): Promise<void> {
  const raw = el.getAttribute(attr)
  if (!raw || isInlineUrl(raw)) return
  el.setAttribute(attr, await inlineUrl(raw, base, resources))
}

/** The data: URL for `ref`, keeping its fragment: `sprite.svg#icon` and
 *  `#svgView(...)` pick what an SVG shows. */
async function inlineUrl(
  ref: string,
  base: string,
  resources: ResourceCache,
  chain?: ReadonlySet<string>,
): Promise<string> {
  const url = new URL(ref, base)
  const fragment = url.hash
  url.hash = ''
  return (await resources.dataUrl(url.href, chain)) + fragment
}

const CSS_URL = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi
/* `@import "x.css"` is `@import url("x.css")` without the function */
const CSS_IMPORT_STRING = /@import\s+(['"])([^'"]+)\1/gi

async function inlineCssUrls(
  css: string,
  base: string,
  resources: ResourceCache,
  chain: ReadonlySet<string> = new Set(),
): Promise<string> {
  resources.signal.throwIfAborted()
  css = css.replace(CSS_IMPORT_STRING, '@import url("$2")')
  const refs = [...css.matchAll(CSS_URL)].map((m) => m[2]?.trim() ?? '').filter((ref) => ref && !isInlineUrl(ref))
  if (refs.length === 0) return css
  const replacements = new Map<string, string>()
  await Promise.all(
    [...new Set(refs)].map(async (ref) => {
      replacements.set(ref, await inlineUrl(ref, base, resources, chain))
    }),
  )
  return css.replace(CSS_URL, (whole, _quote: string, ref: string) => {
    const replacement = replacements.get(ref.trim())
    return replacement ? `url("${replacement}")` : whole
  })
}

/** Fetch blob URLs too because their lifetime is tied to the source document. */
function isInlineUrl(ref: string): boolean {
  return /^(data:|#|about:)/i.test(ref)
}

/** Reject incomplete renders so callers can fall back to the server. */
class ResourceCache {
  private readonly pending = new Map<string, Promise<Blob>>()
  readonly signal: AbortSignal
  /** settles each imported stylesheet as `inlineDocument` does the page's */
  private readonly viewport: FrameViewport | null
  private readonly preview: boolean

  constructor(signal: AbortSignal, viewport: FrameViewport | null, preview = false) {
    this.preview = preview
    this.signal = signal
    this.viewport = viewport
  }

  private blob(url: string): Promise<Blob> {
    let pending = this.pending.get(url)
    if (!pending) {
      // A design can name arbitrary URLs. Zooming must not issue authenticated
      // requests or contact third-party hosts on behalf of a sandboxed iframe.
      if (this.preview) {
        const asset = new URL(url)
        if (
          asset.origin !== location.origin ||
          asset.search ||
          asset.username ||
          asset.password ||
          !/^\/a\/[\w-]+\.\w+$/.test(asset.pathname)
        )
          return Promise.resolve(new Blob())
      }
      pending = fetch(url, {
        signal: this.signal,
        ...(this.preview ? { credentials: 'omit', cache: 'force-cache' } : { credentials: 'same-origin' }),
      }).then((res) => {
        if (!res.ok) throw new Error(`${res.status} fetching ${url}`)
        return res.blob()
      })
      this.pending.set(url, pending)
    }
    return pending
  }

  async text(url: string): Promise<string> {
    return (await this.blob(url)).text()
  }

  async dataUrl(url: string, chain: ReadonlySet<string> = new Set()): Promise<string> {
    const blob = await this.blob(url)
    if (blob.type.startsWith('text/css')) {
      /* a stylesheet imported by another: its own url()s resolve against
         it, and an import cycle ends where it started */
      if (chain.has(url)) return 'data:text/css,'
      const own = this.viewport ? this.viewport.units(await blob.text()) : await blob.text()
      const inlined = await inlineCssUrls(own, url, this, new Set(chain).add(url))
      const css = this.viewport ? this.viewport.media(inlined) : inlined
      return toDataUrl(new Blob([css], { type: 'text/css' }))
    }
    return toDataUrl(blob)
  }
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error ?? new Error('could not read resource'))
    reader.readAsDataURL(blob)
  })
}

interface DrawOptions extends RasterOptions {
  width: number
  height: number
}

async function drawSvg(svg: string, opts: DrawOptions): Promise<Blob> {
  return encode(await paintSvg(svg, opts), opts)
}

async function paintSvg(svg: string, opts: Omit<DrawOptions, 'type'>): Promise<HTMLCanvasElement> {
  /* a data: URL, not a blob: one — Chromium taints the canvas for a
     foreignObject SVG drawn from a blob URL, and the export needs toBlob */
  const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, opts.signal)
  const clip = opts.clip ?? { x: 0, y: 0, width: opts.width, height: opts.height }
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(clip.width * opts.scale))
  canvas.height = Math.max(1, Math.round(clip.height * opts.scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no 2d canvas')
  /* Match server exports and avoid black backgrounds in JPEGs. */
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  /* the whole frame is drawn at scale, shifted so the clip lands at the origin */
  ctx.drawImage(
    image,
    -Math.round(clip.x * opts.scale),
    -Math.round(clip.y * opts.scale),
    Math.round(opts.width * opts.scale),
    Math.round(opts.height * opts.scale),
  )
  return canvas
}

function loadImage(url: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    const abort = () => reject(signal?.reason ?? new Error('render aborted'))
    signal?.addEventListener('abort', abort, { once: true })
    image.onload = () => {
      signal?.removeEventListener('abort', abort)
      resolve(image)
    }
    image.onerror = () => {
      signal?.removeEventListener('abort', abort)
      reject(new Error('the document could not be drawn'))
    }
    image.src = url
  })
}

function encode(canvas: HTMLCanvasElement, opts: Pick<RasterOptions, 'type' | 'quality'>): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('could not encode the image'))),
        opts.type === 'jpeg' ? 'image/jpeg' : 'image/png',
        opts.type === 'jpeg' ? (opts.quality ?? 0.9) : undefined,
      )
    } catch (error) {
      /* a tainted canvas throws a SecurityError here */
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
