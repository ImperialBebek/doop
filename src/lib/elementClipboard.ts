import { writeCanvasClipboard } from './canvasClipboard'
import { prepareCaptureStyles } from './captureStyleAssets'
import type { Frame } from '../../shared/types'
import { buildLayerTree, elementsHtml, insertElements, isElementLocked, replaceElementsWith } from './layers'
import { isStandalonePick, linkedLayers, saveFrameHtml, standaloneDocument, standaloneSelector } from './layerEdits'
import {
  clipBounds,
  copyFrames,
  pasteFrameAtScreen,
  pasteFrameCentered,
  readFrameClip,
  relativeFrames,
} from './frameClipboard'
import { placeDrawing } from './drawingMove'
import { beginMutation } from './editorMutation'
import { imageShellBox } from './imageCrop'
import { frameHtmlReady } from './pages'
import { isCanvasElementHtml } from '../../shared/canvasPreview'
import { bodyPlacementOrigin, requestFrame, type PlacementOrigin } from './frameBridge'
import type { Bounds } from './elementRotate'
import { canEditOpenCanvas, useStore } from './store'
import { ELEMENT_CLIP_KEY, ELEMENT_CLIP_STYLE_KEY, FRAME_CLIP_KEY, SECTION_CLIP_KEY } from './clipboardKeys'
import { carriedCss, newScope, renameInCss, withCarriedCss } from './styleCarry'
import { DOOP_ATTR } from '../../shared/doopAttrs'

type LayerBox = Bounds & { rotation?: number }

export function writePickedClipboard(
  frame: Frame,
  selectors: string[],
  data?: DataTransfer,
  onWritten?: (token: string) => void,
): boolean {
  const boxes = new Map<string, LayerBox>()
  return writeCanvasClipboard(
    () => copyPicked(frame, selectors, boxes),
    data,
    onWritten,
    () => {
      if (isStandalonePick(frame, selectors)) return
      // Measure before a cut removes the originals. An immediate paste waits on this same copy.
      const measure = selectors.map(async (selector) => {
        const hit = await requestFrame(frame.id, 'doop:locate', { selector }).catch(() => null)
        if (!hit?.rect) return
        const { rect, rotation } = hit
        const { width, height } = rotation && hit.box ? hit.box : rect
        if (!width || !height) return
        boxes.set(selector, {
          x: rect.x + (rect.width - width) / 2,
          y: rect.y + (rect.height - height) / 2,
          width,
          height,
          rotation,
        })
      })
      return Promise.all([prepareCaptureStyles(frame.html), ...measure]).then(() => undefined)
    },
  )
}

export function copyLayer(frame: Frame, selector: string): boolean {
  return copyLayers(frame, [selector])
}

/** Keep a standalone shape's whole frame on the clipboard. The paste
 *  destination decides whether the copy needs that frame. */
export function copyPicked(frame: Frame, selectors: string[], boxes?: Map<string, LayerBox>): boolean {
  if (isStandalonePick(frame, selectors)) {
    return copyFrames([frame])
  }
  return copyLayers(frame, selectors, boxes)
}

/** Copy the elements in document order; a paste lands them together. */
export function copyLayers(frame: Frame, selectors: string[], boxes?: Map<string, LayerBox>): boolean {
  const raw = elementsHtml(frame.html, selectors)
  if (!raw) return false
  /* each copied root wears a scope of its own, with the CSS collected for
     it alone, so two roots from differently themed places keep their own
     values once pasted side by side */
  const roots = outermostInOrder(frame.html, selectors)
  const tpl = document.createElement('template')
  tpl.innerHTML = raw
  const children = [...tpl.content.children]
  if (children.length !== roots.length) return false
  const scopes: string[] = []
  const sheets: string[] = []
  children.forEach((child, i) => {
    const scope = newScope()
    child.setAttribute(DOOP_ATTR.carriedScope, scope)
    scopes.push(scope)
    sheets.push(carriedCss(frame.html, roots[i]!, scope))
  })
  localStorage.setItem(ELEMENT_CLIP_KEY, tpl.innerHTML)
  const styles = { frameId: frame.id, css: sheets, scopes, boxes: roots.map((selector) => boxes?.get(selector)) }
  localStorage.setItem(ELEMENT_CLIP_STYLE_KEY, JSON.stringify(styles))
  localStorage.removeItem(FRAME_CLIP_KEY)
  localStorage.removeItem(SECTION_CLIP_KEY)
  return true
}

/* the selectors of the outermost picked elements, in document order — the
   order elementsHtml lists them in */
function outermostInOrder(html: string, selectors: string[]): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const found = selectors
    .map((selector) => {
      try {
        return { selector, el: doc.querySelector(selector) }
      } catch {
        return { selector, el: null }
      }
    })
    .filter((x): x is { selector: string; el: Element } => !!x.el)
  return found
    .filter(({ el }) => !found.some((other) => other.el !== el && other.el.contains(el)))
    .sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    .map(({ selector }) => selector)
}

type ClipStyles = { css: string; sheets?: string[]; scopes?: string[]; boxes?: (LayerBox | null)[] }

function clipStyles(): ClipStyles | null {
  try {
    const raw = localStorage.getItem(ELEMENT_CLIP_STYLE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object' && 'css' in parsed) {
      if (typeof parsed.css === 'string') return parsed as ClipStyles
      if (Array.isArray(parsed.css)) return { ...parsed, sheets: parsed.css, css: parsed.css.join('\n') }
    }
  } catch {
    /* an older clip, or a value this code did not write */
  }
  return null
}

export function hasElementClip(): boolean {
  return !!localStorage.getItem(ELEMENT_CLIP_KEY)
}

/** Give each outermost layer its own transparent frame, just like dragging it out. */
export function pasteLayersOnCanvas(canvasId: string, at?: { x: number; y: number }) {
  const tpl = document.createElement('template')
  tpl.innerHTML = localStorage.getItem(ELEMENT_CLIP_KEY) ?? ''
  for (const el of tpl.content.querySelectorAll(`[${DOOP_ATTR.id}]`)) el.removeAttribute(DOOP_ATTR.id)
  const styles = clipStyles()
  // If the source couldn't measure a layer, put it after the others in the row.
  const measured = styles?.boxes?.filter((b) => b !== null) ?? []
  const top = measured.length ? Math.min(...measured.map((b) => b.y)) : 0
  let next = measured.length ? Math.max(...measured.map((b) => b.x + b.width)) + 40 : 0
  const { frames } = relativeFrames(
    [...tpl.content.children].flatMap((root, i) => {
      // The HTML parser drops a row or cell outside a table.
      const doc = standaloneDocument(
        root.matches('caption,colgroup,col,thead,tbody,tfoot,tr,th,td')
          ? `<table style="border-spacing:0">${root.outerHTML}</table>`
          : root.outerHTML,
      )
      if (!doc) return []
      const css = styles?.sheets?.[i] ?? styles?.css ?? ''
      const html = withCarriedCss(doc, css, styles?.scopes?.[i])
      const name = buildLayerTree(html)[0]?.label ?? 'Layer'
      const box = styles?.boxes?.[i] ?? { x: next, y: top, width: 120, height: 120 }
      if (!styles?.boxes?.[i]) next += box.width + 40
      return [
        { html, name, ...box, width: Math.max(1, Math.round(box.width)), height: Math.max(1, Math.round(box.height)) },
      ]
    }),
  )
  if (!frames.length) return false
  if (at) pasteFrameAtScreen(canvasId, at.x, at.y, frames)
  else pasteFrameCentered(canvasId, frames)
  return true
}

/** Only a selection made entirely of standalone shapes can go inside a
 *  frame. Keep a mixed selection together on the canvas. */
export function pasteFrameClip(canvasId: string, target?: Frame, at?: { x: number; y: number }) {
  const frames = readFrameClip()
  const onCanvas = () => {
    if (at) pasteFrameAtScreen(canvasId, at.x, at.y, frames)
    else pasteFrameCentered(canvasId, frames)
  }
  if (!target || !frames.length || isCanvasElementHtml(target.html)) return onCanvas()
  if (target.locked || target.hidden || !frameHtmlReady(useStore.getState(), target.id)) return onCanvas()
  const selectors = frames.map(standaloneSelector)
  if (selectors.includes(null)) return onCanvas()

  const mutation = beginMutation(canvasId)
  const page = useStore.getState().activePageId
  const place = (origin: PlacementOrigin) => {
    const state = useStore.getState()
    if (!mutation.current() || state.activePageId !== page || !canEditOpenCanvas(state)) return
    const live = state.canvas?.frames.find((f) => f.id === target.id)
    if (!live || live.pageId !== target.pageId) return
    if (live.locked || live.hidden || !frameHtmlReady(state, live.id) || isCanvasElementHtml(live.html))
      return onCanvas()
    // Centre the set once, then convert each offset to the body's coordinates.
    const bounds = clipBounds(frames)
    const left = (live.width - bounds.width) / 2 - origin.x
    const top = (live.height - bounds.height) / 2 - origin.y
    const sources = []
    for (const [i, shape] of frames.entries()) {
      const selector = selectors[i]!
      const el = new DOMParser().parseFromString(shape.html, 'text/html').querySelector(selector)
      if (!(el instanceof HTMLElement || el instanceof SVGSVGElement)) return onCanvas()
      const scope = newScope()
      el.setAttribute(DOOP_ATTR.carriedScope, scope)
      const layer = el instanceof HTMLImageElement ? clippedPicture(el, shape) : el
      const x = live.x + (left + shape.x) / origin.scale.x
      const y = live.y + (top + shape.y) / origin.scale.y
      const width = shape.width / origin.scale.x
      const height = shape.height / origin.scale.y
      placeDrawing(layer, { x, y, width, height }, live)
      if (shape.rotation) layer.style.setProperty('rotate', `${shape.rotation}deg`, 'important')
      sources.push({ html: layer.outerHTML, css: carriedCss(shape.html, selector, scope), scopes: [scope] })
    }
    if (!insertPastedLayers(live, null, sources)) onCanvas()
  }
  const origin = bodyPlacementOrigin(target.id)
  if (origin instanceof Promise) void mutation.track(origin.then(place))
  else place(origin)
}

/** A cropped picture extends past its standalone frame. Keep the same
 *  clipping box around it, leaving the image's own percentages intact. */
function clippedPicture(img: HTMLImageElement, shape: Pick<Frame, 'html' | 'width' | 'height' | 'name'>) {
  const box = imageShellBox(shape.html, shape)
  if (!box || (box.left === 0 && box.top === 0 && box.width === 1 && box.height === 1)) return img
  const clip = img.ownerDocument.createElement('div')
  clip.style.overflow = 'hidden'
  clip.setAttribute('data-name', shape.name)
  clip.append(img)
  return clip
}

/** Paste after the picked layer, or at the end of a frame's empty surface;
 *  every pasted layer ends up picked. */
export function pasteLayer(frame: Frame, selector: string | null): boolean {
  const live = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
  const html = localStorage.getItem(ELEMENT_CLIP_KEY)
  if (!live || live.locked || !html || (selector && isElementLocked(live.html, selector))) return false
  if (selector && linkedLayers(live, [selector]) === 'internal') return false
  const standalone = standaloneSelector(live)
  if (standalone && (!selector || selector === standalone)) return pasteLayersOnCanvas(live.canvasId)
  /* each paste wears scopes of its own, so two pastes of one copy never
     share rules or animations */
  const styles = clipStyles()
  const fresh = new Map((styles?.scopes ?? []).map((old) => [old, newScope()]))
  const rescope = (text: string) => [...fresh].reduce((t, [old, next]) => t.split(old).join(next), text)
  return insertPastedLayers(live, selector, [
    { html: rescope(html), css: styles && rescope(styles.css), scopes: [...fresh.values()] },
  ])
}

/** Separate documents may reuse the same ids. Rename each source with its
 *  own CSS and SVG references, then commit the whole paste in one undo step. */
function insertPastedLayers(
  frame: Frame,
  selector: string | null,
  sources: { html: string; css: string | null; scopes: string[] }[],
) {
  let pasted = frame.html
  const selectors: string[] = []
  for (const { html, css, scopes } of sources) {
    const inserted = insertElements(pasted, selector, html)
    if (!inserted) return false
    pasted = css ? withCarriedCss(inserted.html, renameInCss(css, inserted.renamed), scopes) : inserted.html
    selectors.push(...inserted.selectors)
  }
  saveFrameHtml(frame, pasted)
  useStore.getState().pickElements(frame.id, selectors)
  return true
}

/** ⇧⌘R on layers: the picked layers give way to the copied ones, which
 *  land where the first of them was and end up picked. */
export function replaceWithClip(frame: Frame, selectors: string[]): boolean {
  const live = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
  const html = localStorage.getItem(ELEMENT_CLIP_KEY)
  if (!live || live.locked || !html || !selectors.length || linkedLayers(live, selectors) === 'internal') return false
  const styles = clipStyles()
  const fresh = new Map((styles?.scopes ?? []).map((old) => [old, newScope()]))
  const rescope = (text: string) => [...fresh].reduce((t, [old, next]) => t.split(old).join(next), text)
  const replaced = replaceElementsWith(live.html, selectors, rescope(html))
  if (!replaced) return false
  const pasted = styles
    ? withCarriedCss(replaced.html, renameInCss(rescope(styles.css), replaced.renamed), [...fresh.values()])
    : replaced.html
  saveFrameHtml(live, pasted)
  useStore.getState().pickElements(frame.id, replaced.selectors)
  return true
}
