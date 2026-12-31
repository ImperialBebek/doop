import type { Frame } from '../../shared/types'
import { isCanvasElementHtml } from '../../shared/canvasPreview'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { isElementLocked, readDocument, standaloneSelector, type DropTarget } from './layers'
import { useStore } from './store'

/** A placement can move or be deleted as a whole. A layer inside one,
 * including a nested instance root, belongs to its enclosing component.
 * Check every member before applying any part of a mixed selection. */
export function linkedLayers(frame: Pick<Frame, 'html'>, selectors: readonly string[]) {
  if (!useStore.getState().canvas?.propertyWriter || !frame.html.includes(DOOP_ATTR.instance)) return
  const doc = readDocument(frame.html)
  const marker = '[' + DOOP_ATTR.instance + ']'
  let root = false
  for (const selector of selectors) {
    try {
      const el = doc.querySelector(selector)
      if (!el || el.parentElement?.closest(marker)) return 'internal'
      if (el.matches(marker)) root = true
    } catch {
      // A transient live selector may not resolve in the saved document.
      return 'internal'
    }
  }
  return root ? 'root' : undefined
}

export function linkedDrop(frame: Pick<Frame, 'html'>, target: DropTarget): boolean {
  const scope = linkedLayers(frame, [target.selector])
  return scope === 'internal' || (scope === 'root' && target.place === 'inside')
}

/** A locked layer, or one inside a locked box, takes no edits from the stage
 *  or the rail: it can be selected in the Layers panel (so it can be
 *  unlocked) and nothing else. */
export function isLayerLocked(frame: Frame, selector: string): boolean {
  return !!frame.locked || isElementLocked(frame.html, selector)
}

/** Whether a layer from another frame may be dropped into `frame`: not a
 *  locked one, and not a standalone drawing that still holds its shape (it
 *  is that one shape, not a box for others). A standalone whose shape was
 *  dragged out is left behind empty, and takes a layer back. */
export function takesLayers(frame: Frame, hasLayers: boolean): boolean {
  return !frame.locked && !(hasLayers && isCanvasElementHtml(frame.html))
}

/** The pick is a standalone element's one shape, and nothing else. */
export function isStandalonePick(frame: Frame, selectors: string[]): boolean {
  const shape = standaloneSelector(frame)
  return !!shape && selectors.length === 1 && selectors[0] === shape
}

/** A transparent document the size of its one element: the markup fills the
 *  frame, so resizing the frame resizes the element as it does a drawing.
 *  `measured`: the frame is the element's rendered box, transforms included,
 *  so only its flip stays. Otherwise the frame is its layout
 *  box and the transform stays. */
export function standaloneDocument(markup: string, { measured = true }: { measured?: boolean } = {}): string {
  const doc = new DOMParser().parseFromString('<!doctype html><html><head></head><body></body></html>', 'text/html')
  doc.documentElement.style.cssText = 'width:100%;height:100%;margin:0;'
  doc.body.style.cssText = 'width:100%;height:100%;margin:0;'
  doc.body.setAttribute(DOOP_ATTR.canvasElement, 'true')
  doc.body.innerHTML = markup
  const el = doc.body.firstElementChild as HTMLElement | SVGElement | null
  if (!el || doc.body.children.length !== 1) return ''
  if (measured) {
    /* The rendered box already includes the scale's magnitude. Keep only
       the signs written by Flip, so a mirrored layer still faces the same way. */
    const [x = 1, y = x] = el.style.getPropertyValue('scale').split(/\s+/).map(parseFloat)
    const flip = x < 0 || y < 0 ? `${x < 0 ? -1 : 1} ${y < 0 ? -1 : 1}` : 'none'
    el.style.setProperty('scale', flip, 'important')
    for (const name of ['transform', 'translate', 'rotate']) el.style.setProperty(name, 'none', 'important')
  }
  for (const [name, value] of [
    ['position', 'absolute'],
    ['left', '0'],
    ['top', '0'],
    ['width', '100%'],
    ['height', '100%'],
    ['margin', '0'],
    ['box-sizing', 'border-box'],
  ] as const)
    el.style.setProperty(name, value)
  return '<!doctype html>\n' + doc.documentElement.outerHTML
}
