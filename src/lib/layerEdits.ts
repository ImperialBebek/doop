import { linkedLayers, linkedDrop, isLayerLocked, isStandalonePick, standaloneDocument } from './layerTargets'
import type { StackRoom } from './layerTransfers'
import { beginMutation } from './editorMutation'
import { editorSession } from './editorSession'
import { prepareCaptureStyles, captureLoadFailed } from './captureStyleAssets'
import type { TextFormatCommand } from './richText'
import type { Frame } from '../../shared/types'
import type { ReorderMove } from './keys'
import { elementPath } from '../../shared/elementPath'
import { restackMany, roomAt, stackOf } from '../../shared/frameStack'
import { canEditOpenCanvas, pickedSelectors, useStore } from './store'
import { t } from './i18n'
import { commitFrameEdit, commitFrameFlag } from './frameMutations'
import { api } from './api'
import { tellEditFailed } from './tellEditFailed'
import { formatElementText, nudgeElements, requestFrame } from './frameBridge'
import { isCanvasElementHtml } from '../../shared/canvasPreview'
import { copyFrames, duplicateFrames } from './frameClipboard'
import { writeCanvasClipboard } from './canvasClipboard'
import { carriedCss, joinCarriedSheets, newScope, renameInCss, scopeMarkup, withCarriedCss } from './styleCarry'
import {
  deleteFramesTracked,
  dropEntry,
  recordCreate,
  recordLayerName,
  recordStack,
  recordUpdate,
  saveStack,
  saveLayerName,
  trackSave,
} from './history'
import {
  buildLayerTree,
  duplicateElements,
  elementHtml,
  elementIdAt,
  elementName,
  freshElementId,
  htmlWithoutLayerNames,
  isElementHidden,
  isElementLocked,
  moveElement,
  moveElements,
  removeElements,
  replaceElement,
  setElementLocked,
  setElementsHidden,
  reorderElements,
  shiftElement,
  standaloneSelector,
  uniqueIdsIn,
  type DropTarget,
  type FlowPlacement,
  type MovedElement,
} from './layers'
import { DOOP_ATTR } from '../../shared/doopAttrs'

export { linkedLayers, isLayerLocked, isStandalonePick, standaloneDocument, takesLayers } from './layerTargets'
export { standaloneSelector } from './layers'
export { detachLayer, transferLayer, transferLayers, type StackRoom } from './layerTransfers'

/* Serializing renames gives each save a confirmed predecessor. A second
   failed rename must never roll back to the first failed, optimistic name. */
const pendingRenames = new Map<string, Promise<void>>()
function queueRename(frameId: string, edit: (frame: Frame) => Promise<void>) {
  const canvasId = useStore.getState().canvas?.id
  const session = editorSession()
  const run = async () => {
    const s = useStore.getState()
    if (s.canvas?.id !== canvasId || session.disposed || !canEditOpenCanvas(s)) return
    const frame = s.canvas?.frames.find((f) => f.id === frameId)
    if (frame) await edit(frame)
  }
  const prior = pendingRenames.get(frameId)
  const pending = (prior ? prior.then(run) : run()).finally(() => {
    if (pendingRenames.get(frameId) === pending) pendingRenames.delete(frameId)
  })
  pendingRenames.set(frameId, pending)
  trackSave(pending)
}

/** Skip a separate undo step when the name follows another operation. */
export function renameFrame(frameId: string, value: string, { record = true }: { record?: boolean } = {}) {
  const name = value.trim()
  if (!name) return
  queueRename(frameId, async (frame) => {
    if (isStackLocked(frame) || name === frame.name) return
    const entry = record ? recordUpdate(frame.id, { name: frame.name }, { name }, true) : undefined
    const session = editorSession()
    useStore.getState().patchFrameLocal(frame.id, { name })
    try {
      await api.updateFrame(frame.id, { name })
    } catch (err) {
      if (entry) dropEntry(entry)
      const s = useStore.getState()
      const { canvasId } = frame
      const shown = s.canvas?.id === canvasId && !session.disposed
      // A failed save must not overwrite a newer name from another edit.
      if (shown && s.canvas?.frames.find((f) => f.id === frame.id)?.name === name) {
        s.patchFrameLocal(frame.id, { name: frame.name })
      }
      tellEditFailed(t('panels.layersRenameFailed', { name: frame.name }), { error: err, frameId, canvasId, shown })
    }
  })
}

export function renameLayer(frameId: string, selector: string, value: string) {
  const name = value.trim()
  const original = useStore.getState().canvas?.frames.find((f) => f.id === frameId)
  if (!name || !original) return
  const expected = htmlWithoutLayerNames(original.html)
  queueRename(frameId, async (frame) => {
    // A positional selector can now name a different sibling. Fail closed
    // when anything except another rename changed while this edit waited.
    if (htmlWithoutLayerNames(frame.html) !== expected) {
      tellEditFailed(t('panels.layersRenameChanged'), { frameId })
      return
    }
    if (isLayerLocked(frame, selector) || linkedLayers(frame, [selector]) === 'internal') return
    const before = elementName(frame.html, selector)
    if (before === name) return
    /* Use a stable ID for undo because positional paths can change. */
    const elementId = elementIdAt(frame.html, selector) ?? freshElementId(frame.html)
    const entry = recordLayerName(frame.id, selector, before, name, elementId)
    const session = editorSession()
    try {
      await saveLayerName(frame.id, selector, name, elementId)
    } catch (err) {
      dropEntry(entry)
      const { canvasId } = frame
      const shown = useStore.getState().canvas?.id === canvasId && !session.disposed
      tellEditFailed(t('panels.layersRenameFailed', { name }), { error: err, frameId, canvasId, shown })
    }
  })
}

export function saveFrameHtml(frame: Frame, html: string) {
  // Layer commands each need their own undo step, even when invoked rapidly.
  commitFrameEdit(frame.id, { html: frame.html }, { html }, true)
}

export function setLayerLocked(frame: Frame, selector: string, locked: boolean): boolean {
  return setLayersLocked(frame, [selector], locked)
}

export function setFramesLocked(frames: Frame[], locked: boolean) {
  commitFrameFlag(frames, 'locked', locked, (frame) => `Couldn’t ${locked ? 'lock' : 'unlock'} “${frame.name}”`)
}

function setLayersLocked(frame: Frame, selectors: string[], locked: boolean): boolean {
  // A saved child lock prevents reset and detach. Allow clearing it.
  if (locked && linkedLayers(frame, selectors) === 'internal') return false
  let html = frame.html
  // A lock is an attribute, so the positional paths hold between steps.
  for (const selector of selectors) {
    const next = setElementLocked(html, selector, locked)
    if (next === null) return false
    html = next
  }
  saveFrameHtml(frame, html)
  for (const selector of selectors) void requestFrame(frame.id, 'doop:lock', { selector, locked })
  return true
}

/** A mixed selection locks together. Unlock only when every layer is locked. */
export function toggleLockSelection(): boolean {
  const s = useStore.getState()
  const frames = s.canvas?.frames ?? []
  const picked = s.selectedElement
  if (picked) {
    const frame = frames.find((f) => f.id === picked.frameId)
    if (!frame) return false
    const selectors = pickedSelectors(s)
    const allLocked = selectors.every((selector) => isElementLocked(frame.html, selector, true))
    return setLayersLocked(frame, selectors, !allLocked)
  }
  const selected = frames.filter((f) => s.selectedIds.includes(f.id))
  if (!selected.length) return false
  setFramesLocked(selected, !selected.every((f) => f.locked))
  return true
}

export function deleteLayer(frame: Frame, selector: string): boolean {
  return deleteLayers(frame, [selector])
}

/** A locked member blocks the whole deletion. Deleting a standalone shape must also remove its shell frame. */
export function deleteLayers(frame: Frame, selectors: string[]): boolean {
  if (linkedLayers(frame, selectors) === 'internal') return false
  if (selectors.some((selector) => isLayerLocked(frame, selector))) return false
  const store = useStore.getState()
  const standalone = standaloneSelector(frame)
  if (standalone && selectors.includes(standalone)) {
    store.setSelectedElement(null)
    store.setElementPanelOpen(false)
    /* Capture the current frame for undo because the selection can predate another edit. */
    deleteFramesTracked([store.canvas?.frames.find((f) => f.id === frame.id) ?? frame])
    return true
  }
  const html = removeElements(frame.html, selectors)
  store.setSelectedElement(null)
  store.setElementPanelOpen(false)
  if (html === null) return false
  saveFrameHtml(frame, html)
  return true
}

/** Deleting a selection inside a frame must never delete the frame itself. */
export function deleteSelection(): boolean {
  const s = useStore.getState()
  const frames = s.canvas?.frames ?? []
  const picked = s.selectedElement
  if (picked) {
    const pickedFrame = frames.find((f) => f.id === picked.frameId)
    if (pickedFrame) deleteLayers(pickedFrame, pickedSelectors(s))
    else s.pickElement(null)
    return true
  }
  const selected = frames.filter((f) => s.selectedIds.includes(f.id) && !isStackLocked(f))
  if (!selected.length) return false
  deleteFramesTracked(selected)
  return true
}

/** Only delete frames after a successful copy, using the same snapshot. */
export function cutFrames(frames: Frame[]) {
  const ids = new Set(frames.map((f) => f.id))
  if (!ids.size) return
  let live: Frame[] = []
  writeCanvasClipboard(
    () => {
      live = (useStore.getState().canvas?.frames ?? []).filter((f) => ids.has(f.id))
      if (!live.length) return false
      return copyFrames(live)
    },
    undefined,
    () => {
      const cut = live.filter((f) => !isStackLocked(f))
      if (cut.length) deleteFramesTracked(cut)
    },
  )
}

export function nudgeSelection(dx: number, dy: number): boolean {
  const s = useStore.getState()
  const picked = s.selectedElement
  if (!picked) return false
  const frame = s.canvas?.frames.find((f) => f.id === picked.frameId)
  if (!frame || isCanvasElementHtml(frame.html)) return false
  if (frame.locked || linkedLayers(frame, pickedSelectors(s))) return true
  void nudgeElements(frame.id, pickedSelectors(s), dx, dy)
  return true
}

/** Select the copies because insertion can shift the original selectors. */
export function duplicateLayers(frame: Frame, selectors: string[]) {
  if (linkedLayers(frame, selectors) === 'internal') return
  if (frame.locked || selectors.some((selector) => isLayerLocked(frame, selector))) return
  /* A standalone shape needs its own frame when duplicated. */
  if (isStandalonePick(frame, selectors)) {
    duplicateFrames([frame])
    return
  }
  const duplicated = duplicateElements(frame.html, selectors)
  if (!duplicated) return
  saveFrameHtml(frame, duplicated.html)
  const store = useStore.getState()
  const picked = store.selectedElement?.frameId === frame.id ? pickedSelectors(store) : []
  if (!picked.some((selector) => selectors.includes(selector))) return
  store.pickElement(null)
  for (const selector of duplicated.selectors) store.toggleElement({ frameId: frame.id, selector })
}

export function isStackLocked(frame: Frame): boolean {
  const shape = standaloneSelector(frame)
  return !!frame.locked || (!!shape && isElementLocked(frame.html, shape))
}

export function restackFrame(frames: Frame[], frameId: string, index: number) {
  restackFrames(frames, [frameId], index)
}

/** The target index refers to the stack after removing the moving group. */
export function restackFrames(frames: Frame[], ids: readonly string[], index: number) {
  const movable = ids.filter((id) => {
    const frame = frames.find((f) => f.id === id)
    return !!frame && !isStackLocked(frame)
  })
  if (!movable.length) return
  const after = restackMany(frames, movable, index)
  if (!after.length) return
  const canvasId = frames.find((f) => f.id === movable[0])!.canvasId
  const before = after.map(({ id }) => ({ id, z: stackOf(frames.find((f) => f.id === id)!) }))
  recordStack(canvasId, before, after)
  trackSave(
    saveStack(canvasId, before, after).catch((err: unknown) => {
      tellEditFailed('Couldn’t change the layer order', { error: err, canvasId })
    }),
  )
}

/** When neighbors leave no gap, renumber first. A refused renumber cancels the insertion. */
export async function stackRoom(frames: Frame[], index: number): Promise<StackRoom | null> {
  const { z, renumber } = roomAt(frames, index)
  if (!renumber.length) return { z, stack: null }
  const before = renumber.map(({ id }) => ({ id, z: stackOf(frames.find((f) => f.id === id)!) }))
  try {
    await saveStack(frames[0]!.canvasId, before, renumber)
    return { z, stack: { before, after: renumber } }
  } catch (err) {
    tellEditFailed('Couldn’t change the layer order', { error: err, canvasId: frames[0]!.canvasId })
    return null
  }
}

export function shiftFrame(frames: Frame[], frameId: string, dir: 1 | -1) {
  const index = frames.findIndex((f) => f.id === frameId)
  if (index !== -1) restackFrame(frames, frameId, index - dir)
}

export function setFramesHidden(frames: Frame[], hidden: boolean) {
  commitFrameFlag(frames, 'hidden', hidden, (frame) => `Couldn’t ${hidden ? 'hide' : 'show'} “${frame.name}”`)
}

export function setFrameHidden(frame: Frame, hidden: boolean) {
  setFramesHidden([frame], hidden)
}

export function setLayerHidden(frame: Frame, selector: string, hidden: boolean): boolean {
  return setLayersHidden(frame, [selector], hidden)
}

export function setLayersHidden(frame: Frame, selectors: string[], hidden: boolean): boolean {
  if (linkedLayers(frame, selectors) === 'internal') return false
  const html = setElementsHidden(frame.html, selectors, hidden)
  if (html === null) return false
  if (html !== frame.html) saveFrameHtml(frame, html)
  // Keep the live DOM in sync so an intervening iframe save cannot restore the old visibility.
  for (const selector of selectors) void requestFrame(frame.id, 'doop:visibility', { selector, hidden })
  return true
}

/** A selected layer consumes the shortcut even if it contains no text. */
export function formatSelectionText(command: TextFormatCommand): boolean {
  const s = useStore.getState()
  const picked = s.selectedElement
  if (!picked) return false
  const frame = s.canvas?.frames.find((f) => f.id === picked.frameId)
  if (!frame) return false
  if (frame.locked || linkedLayers(frame, pickedSelectors(s))) return true
  const selectors = pickedSelectors(s)
  formatElementText(picked.frameId, selectors, command)
    .then((after) => {
      /* Return focus to the canvas for subsequent shortcuts. */
      const active = document.activeElement
      if (active instanceof HTMLIFrameElement) active.blur()
      const primary = after?.[selectors.indexOf(picked.selector)]
      const now = useStore.getState()
      const unchanged =
        now.selectedElement?.frameId === picked.frameId && pickedSelectors(now).join() === selectors.join()
      if (!after || !primary || after.join() === selectors.join() || !unchanged) return
      useStore.setState({ selectedElement: { frameId: picked.frameId, selector: primary }, selectedElements: after })
    })
    .catch(console.error)
  return true
}

export function toggleSelectionHidden(): boolean {
  const s = useStore.getState()
  const frames = s.canvas?.frames ?? []
  const picked = s.selectedElement
  if (picked) {
    const frame = frames.find((f) => f.id === picked.frameId)
    const selectors = pickedSelectors(s)
    const states = frame ? selectors.map((selector) => isElementHidden(frame.html, selector)) : []
    if (frame && states.length && !states.includes(null)) setLayersHidden(frame, selectors, !states.every(Boolean))
    return true
  }
  const selected = frames.filter((f) => s.selectedIds.includes(f.id))
  if (!selected.length) return false
  setFramesHidden(selected, !selected.every((f) => f.hidden))
  return true
}

export function replaceLayerHtml(frame: Frame, selector: string, outerHtml: string): boolean {
  if (isLayerLocked(frame, selector)) return false
  const html = replaceElement(frame.html, selector, outerHtml)
  if (html === null) return false
  saveFrameHtml(frame, html)
  return true
}

function commitMove(frame: Frame, moved: MovedElement | null): boolean {
  if (!moved) return false
  saveFrameHtml(frame, moved.html)
  const store = useStore.getState()
  store.select(frame.id)
  store.setSelectedElement({ frameId: frame.id, selector: moved.selector })
  return true
}

function moveLayer(frame: Frame, selector: string, target: DropTarget, flow?: FlowPlacement): boolean {
  if (isLayerLocked(frame, selector) || linkedLayers(frame, [selector]) === 'internal') return false
  if (linkedDrop(frame, target)) return false
  return commitMove(frame, moveElement(frame.html, selector, target, flow))
}

/** Cancel if the frame changed during the drag. A positional path could now resolve to another sibling. */
export function dropLayer(pressed: Frame, selector: string, target: DropTarget, flow?: FlowPlacement): boolean {
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === pressed.id)
  if (!frame || frame.html !== pressed.html) return false
  return moveLayer(frame, selector, target, flow)
}

export function dropLayers(
  pressed: Frame,
  selectors: string[],
  target: DropTarget,
  flows?: ReadonlyMap<string, FlowPlacement | undefined>,
): boolean {
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === pressed.id)
  if (!frame || frame.html !== pressed.html) return false
  if (linkedLayers(frame, selectors) === 'internal') return false
  if (selectors.some((selector) => isLayerLocked(frame, selector))) return false
  if (linkedDrop(frame, target)) return false
  const moved = moveElements(frame.html, selectors, target, flows)
  if (!moved) return false
  saveFrameHtml(frame, moved.html)
  const store = useStore.getState()
  store.select(frame.id)
  store.pickElements(frame.id, moved.selectors)
  return true
}

export function dropLayerCopy(pressed: Frame, selector: string, target: DropTarget, flow?: FlowPlacement): boolean {
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === pressed.id)
  if (
    !frame ||
    frame.html !== pressed.html ||
    isLayerLocked(frame, selector) ||
    linkedLayers(frame, [selector]) === 'internal'
  )
    return false
  const duplicated = styledCopy(frame.html, selector)
  const copy = duplicated?.selector
  if (!duplicated || !copy || linkedDrop({ html: duplicated.html }, target)) return false
  /* A drop in the space already occupied by the new copy needs no further move. */
  const moved =
    moveElement(duplicated.html, copy, target, flow) ??
    (inOwnSlot(duplicated.html, copy, target) ? { html: duplicated.html, selector: copy } : null)
  return commitMove(frame, moved)
}

export function styledCopy(html: string, selector: string): { html: string; selector: string } | null {
  const duplicated = styledCopies(html, [selector])
  const copy = duplicated?.selectors[0]
  return duplicated && copy ? { html: duplicated.html, selector: copy } : null
}

export function styledCopies(html: string, selectors: string[]): { html: string; selectors: string[] } | null {
  const scopes = selectors.map(() => newScope())
  const duplicated = duplicateElements(html, selectors, { name: DOOP_ATTR.carriedScope, value: scopes })
  if (!duplicated || duplicated.selectors.length !== selectors.length) return null
  const css = Object.keys(duplicated.renamed).length
    ? renameInCss(
        joinCarriedSheets(selectors.map((selector, i) => carriedCss(html, selector, scopes[i]!))),
        duplicated.renamed,
      )
    : ''
  if (css.trim()) return { html: withCarriedCss(duplicated.html, css, scopes), selectors: duplicated.selectors }
  const plain = duplicateElements(html, selectors)
  return plain && plain.selectors.length === selectors.length ? { html: plain.html, selectors: plain.selectors } : null
}

function inOwnSlot(html: string, selector: string, target: DropTarget): boolean {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  let el: Element | null
  let at: Element | null
  try {
    el = doc.querySelector(selector)
    at = doc.querySelector(target.selector)
  } catch {
    return false
  }
  if (!el || !at) return false
  if (target.place === 'before') return at === el || el.nextElementSibling === at
  if (target.place === 'after') return at === el || el.previousElementSibling === at
  return false
}

export interface WorldRect {
  x: number
  y: number
  width: number
  height: number
}

/** A standalone copy needs the source layer's CSS. */
export function layerCopyDocument(html: string, selector: string): string | null {
  const markup = elementHtml(html, selector)
  if (!markup) return null
  const scope = newScope()
  const doc = standaloneDocument(scopeMarkup(withoutElementIds(markup), scope))
  return doc ? withCarriedCss(doc, carriedCss(html, selector, scope), scope) : null
}

export function copyLayerOut(pressed: Frame, selector: string, rect: WorldRect, into?: Frame): Promise<boolean> {
  const mutation = beginMutation(pressed.canvasId)
  const ready = prepareCaptureStyles(pressed.html)
  if (ready)
    return mutation.track(
      ready.then(
        () => mutation.current() && copyLayerOut(pressed, selector, rect, into),
        (error: unknown) => captureLoadFailed(error, pressed.canvasId, mutation.current()),
      ),
    )
  const frames = useStore.getState().canvas?.frames ?? []
  const source = frames.find((f) => f.id === pressed.id)
  if (!source || source.html !== pressed.html || isLayerLocked(source, selector)) return Promise.resolve(false)
  const box = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  }
  if (into) {
    const dest = frames.find((f) => f.id === into.id)
    if (!dest || dest.html !== into.html || dest.locked) return Promise.resolve(false)
    const placed = placedCopy(source.html, selector, dest, box)
    if (!placed) return Promise.resolve(false)
    saveFrameHtml(dest, placed.html)
    const store = useStore.getState()
    store.select(dest.id)
    store.setSelectedElement({ frameId: dest.id, selector: placed.selector })
    return Promise.resolve(true)
  }
  const html = layerCopyDocument(source.html, selector)
  if (!html) return Promise.resolve(false)
  const [node] = buildLayerTree(`<body>${elementHtml(source.html, selector) ?? ''}</body>`)
  /* Register the pending copy so an immediate undo waits for it. */
  const landed = (async () => {
    let created: Frame
    try {
      created = await api.createFrame(source.canvasId, {
        name: node?.label ?? 'Layer',
        pageId: source.pageId,
        ...box,
        html,
      })
    } catch (err) {
      tellEditFailed('Couldn’t copy the layer onto the canvas', {
        error: err,
        frameId: source.id,
        canvasId: source.canvasId,
        shown: mutation.current(),
      })
      return false
    }
    const store = useStore.getState()
    if (!mutation.current()) return true
    store.upsertFrame(created)
    recordCreate(created)
    store.select(created.id)
    const [shape] = buildLayerTree(created.html)
    if (shape) store.setSelectedElement({ frameId: created.id, selector: shape.selector })
    return true
  })()
  return mutation.track(landed)
}

function placedCopy(
  sourceHtml: string,
  selector: string,
  dest: Frame,
  box: WorldRect,
): { html: string; selector: string } | null {
  const markup = elementHtml(sourceHtml, selector)
  if (!markup) return null
  const scope = newScope()
  const doc = new DOMParser().parseFromString(dest.html, 'text/html')
  const tpl = doc.createElement('template')
  tpl.innerHTML = scopeMarkup(withoutElementIds(markup), scope)
  const el = tpl.content.firstElementChild as HTMLElement | SVGElement | null
  if (!el) return null
  for (const name of ['transform', 'translate', 'scale', 'rotate']) el.style.setProperty(name, 'none', 'important')
  for (const [name, value] of [
    ['position', 'fixed'],
    ['inset', 'auto'],
    ['left', `${box.x - dest.x}px`],
    ['top', `${box.y - dest.y}px`],
    ['width', `${box.width}px`],
    ['height', `${box.height}px`],
    ['margin', '0'],
    ['box-sizing', 'border-box'],
  ] as const)
    el.style.setProperty(name, value, 'important')
  const css = renameInCss(carriedCss(sourceHtml, selector, scope), uniqueIdsIn(doc, el))
  doc.body.append(el)
  const html = withCarriedCss('<!doctype html>\n' + doc.documentElement.outerHTML, css, scope)
  return html ? { html, selector: elementPath(el) } : null
}

/* Copies leave comments and links on the original. */
function withoutElementIds(markup: string): string {
  const tpl = document.createElement('template')
  tpl.innerHTML = markup
  for (const el of tpl.content.querySelectorAll(`[${DOOP_ATTR.id}]`)) el.removeAttribute(DOOP_ATTR.id)
  return tpl.innerHTML
}

export function shiftLayer(frame: Frame, selector: string, dir: -1 | 1): boolean {
  if (isLayerLocked(frame, selector) || linkedLayers(frame, [selector]) === 'internal') return false
  return commitMove(frame, shiftElement(frame.html, selector, dir))
}

export function reorderLayers(frame: Frame, selectors: string[], move: ReorderMove): boolean {
  if (linkedLayers(frame, selectors) === 'internal') return false
  if (!selectors.length || selectors.some((sel) => isLayerLocked(frame, sel))) return false
  const moved = reorderElements(frame.html, selectors, move)
  if (!moved) return false
  saveFrameHtml(frame, moved.html)
  const store = useStore.getState()
  store.select(frame.id)
  store.pickElements(frame.id, moved.selectors)
  return true
}
