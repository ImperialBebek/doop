import type { Frame } from '../../shared/types'
import { canvasPages } from '../../shared/pages'
import {
  interactionAttributes,
  parseInteractions,
  readInteractionAttrs,
  type Interaction,
  type SectionDestination,
} from '../../shared/prototype'
import { api } from './api'
import { saveFrameHtml, isLayerLocked } from './layerEdits'
import { useStore } from './store'
import { posthog } from './posthog'
import { beginMutation } from './editorMutation'

/* ---- reading and writing an element's interactions in frame HTML ---- */

function findElement(doc: Document, selector: string): Element | null {
  try {
    return doc.querySelector(selector)
  } catch {
    return null
  }
}

function readInteractions(el: Element): Interaction[] {
  return parseInteractions(readInteractionAttrs((name) => el.getAttribute(name)))
}

/** The element's interactions; null when the selector no longer resolves. */
export function elementInteractions(html: string, selector: string): Interaction[] | null {
  const el = findElement(new DOMParser().parseFromString(html, 'text/html'), selector)
  return el ? readInteractions(el) : null
}

/** The frame's HTML with the element's interactions replaced by `list`, in
 *  the canonical form; null when the selector no longer resolves. */
export function withElementInteractions(html: string, selector: string, list: Interaction[]): string | null {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const el = findElement(doc, selector)
  if (!el) return null
  for (const [name, value] of Object.entries(interactionAttributes(list))) {
    if (value === null) el.removeAttribute(name)
    else el.setAttribute(name, value)
  }
  return '<!doctype html>\n' + doc.documentElement.outerHTML
}

/** Save the element's interactions through the frame save path, as one
 *  undo step. False when the layer is locked or no longer exists. */
export function saveInteractions(frame: Frame, selector: string, list: Interaction[]): boolean {
  if (isLayerLocked(frame, selector)) return false
  const html = withElementInteractions(frame.html, selector, list)
  if (html === null || html === frame.html) return html !== null
  saveFrameHtml(frame, html)
  posthog.capture('prototype_interactions_saved', { count: list.length })
  return true
}

/* ---- flows ---- */

/** Make `frameId` the start of its page's flow, or clear the page's start. */
export function setFlowStart(canvasId: string, pageId: string, frameId: string | null) {
  const s = useStore.getState()
  if (s.canvas?.id !== canvasId) return
  const before = canvasPages(s.canvas)
  const previous = before.find((page) => page.id === pageId)
  if (!previous) return
  const optimistic = frameId ?? undefined
  function apply(pages: typeof before, startFrameId?: string) {
    s.setPages(
      pages.map((page) => {
        if (page.id !== pageId) return page
        const { startFrameId: _previous, ...rest } = page
        return startFrameId ? { ...rest, startFrameId } : rest
      }),
      canvasId,
    )
  }
  // Background changes and renames can replace the list while the flow is pending.
  function reconcile(startFrameId?: string) {
    const pages = useStore.getState().canvas?.pages
    const live = pages?.find((page) => page.id === pageId)
    if (pages && live && live.startFrameId === optimistic && startFrameId !== optimistic) apply(pages, startFrameId)
  }
  const mutation = beginMutation(canvasId)
  apply(before, optimistic)
  mutation.submit(api.setFlowStart(canvasId, pageId, frameId), {
    saved(pages) {
      const saved = pages.find((page) => page.id === pageId)
      if (saved) reconcile(saved.startFrameId)
    },
    rollback: () => reconcile(previous.startFrameId),
    failure: { what: 'Couldn’t set the flow start', ...(frameId ? { frameId } : {}) },
  })
}

export function prototypePath(canvasId: string, target?: string | SectionDestination): string {
  const base = '/c/' + encodeURIComponent(canvasId) + '/proto'
  if (!target) return base
  return (
    base +
    '?' +
    (typeof target === 'string'
      ? 'frame=' + encodeURIComponent(target)
      : new URLSearchParams({ page: target.pageId, section: target.sectionId }).toString())
  )
}
