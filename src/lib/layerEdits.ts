import {
  linkedLayers,
  linkedDrop,
  isLayerLocked,
  isStandalonePick,
  standaloneDocument,
  standaloneSelector,
} from './layerTargets'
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
  uniqueIdsIn,
  type DropTarget,
  type FlowPlacement,
  type MovedElement,
} from './layers'
import { DOOP_ATTR } from '../../shared/doopAttrs'

export {
  linkedLayers,
  isLayerLocked,
  isStandalonePick,
  standaloneDocument,
  standaloneSelector,
  takesLayers,
} from './layerTargets'
export { detachLayer, transferLayer, transferLayers, type StackRoom } from './layerTransfers'

/* ---- element edits shared by the Layers rail and the element panel ---- */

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

/** `record: false` saves without an undo step, for a name that follows another
 *  change that has none of its own (a component's rename). */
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
    /* the element's identity for undo and redo: the id it wears, else one
       stamped with the name, so a sibling added later cannot shift the target */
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

/* ---- locks ---- */

/** Set or clear the element's own lock; false when the selector no longer
 *  resolves. The live document gets the attribute at once: a save made
 *  before the new html is shown there serializes that document — without the
 *  attribute in it, the save would silently drop the lock. */
export function setLayerLocked(frame: Frame, selector: string, locked: boolean): boolean {
  return setLayersLocked(frame, [selector], locked)
}

/** Lock or unlock frames together, as one undo step. Frames already in the
 *  wanted state are left alone. */
export function setFramesLocked(frames: Frame[], locked: boolean) {
  commitFrameFlag(frames, 'locked', locked, (frame) => `Couldn’t ${locked ? 'lock' : 'unlock'} “${frame.name}”`)
}

/** Set or clear the own lock of every element as one undo step; false when
 *  any selector no longer resolves. */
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

/** ⌘⇧L: picked layers toggle their own locks — together, unlocking only
 *  once every one is locked; otherwise the selected frames lock together the
 *  same way (a mixed selection locks the rest first, as Figma does). False
 *  when nothing is selected. */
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

/** Remove one element; false when the selector no longer resolves (a
 *  collaborator rewrote the frame under the pick), in which case the stale
 *  pick is dropped so it cannot stand in for a frame selection. A locked
 *  element stays, and stays picked, so it can be unlocked. */
export function deleteLayer(frame: Frame, selector: string): boolean {
  return deleteLayers(frame, [selector])
}

/** Remove the elements together, as one undo step; as for one element, a
 *  locked one keeps the whole set (and the pick) in place. A standalone
 *  element's shell was only ever that one layer: deleting the layer deletes
 *  the shell frame with it, whichever surface asked (the canvas's ⌫, the
 *  element's context menu, the Layers rail), rather than leaving an empty,
 *  invisible frame on the canvas. */
export function deleteLayers(frame: Frame, selectors: string[]): boolean {
  if (linkedLayers(frame, selectors) === 'internal') return false
  if (selectors.some((selector) => isLayerLocked(frame, selector))) return false
  const store = useStore.getState()
  const standalone = standaloneSelector(frame)
  if (standalone && selectors.includes(standalone)) {
    store.setSelectedElement(null)
    store.setElementPanelOpen(false)
    /* undo brings back what goes here: the frame as the store holds it, not
       the caller's copy, which can be from before a move (a Layers row's) */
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

/** ⌫ on the canvas: a picked element is always what goes, never the frame
 *  around it — a pick whose frame or selector no longer exists (deleted or
 *  rewritten by a collaborator) is dropped rather than falling through to
 *  the frames. Frames only go when nothing is picked, and locked frames
 *  never go from here. Returns false when the key had nothing to act on. */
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
  /* a shape locked on its own layer is as locked as a locked frame */
  const selected = frames.filter((f) => s.selectedIds.includes(f.id) && !isStackLocked(f))
  if (!selected.length) return false
  deleteFramesTracked(selected)
  return true
}

/** Cut copies the frames, then removes what Delete would once the clipboard took
 *  them. The clipboard is written asynchronously, so the frames are read again by
 *  id when it lands, and that one read is both what is copied and what is deleted:
 *  an edit made meanwhile rides along in the copy, a frame deleted meanwhile is not
 *  deleted twice, and a locked frame or a shape locked on its own layer stays, as on ⌫. */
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

/** Copy each element in place, right after itself, as one undo step. When
 *  the copies were made from the pick, the copies become the pick: the
 *  originals' positional paths would now point at shifted elements. */
export function duplicateLayers(frame: Frame, selectors: string[]) {
  if (linkedLayers(frame, selectors) === 'internal') return
  if (frame.locked || selectors.some((selector) => isLayerLocked(frame, selector))) return
  /* a standalone element's shape is the element: its copy is a second
     element on the canvas, not a second shape inside its shell */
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

/* ---- stacking: which frame or shape is in front ---- */

/** A frame, or a standalone element, locked against moving in the stack:
 *  the frame's lock, or the shape's own (⌘⇧L sets that one). */
export function isStackLocked(frame: Frame): boolean {
  const shape = standaloneSelector(frame)
  return !!frame.locked || (!!shape && isElementLocked(frame.html, shape))
}

/** Move a frame (or a standalone element, which is one) to `index` of its
 *  page's back-to-front order, `frames` — the page's frames as the stage
 *  paints them. One undo step and one request, however many frames had to
 *  be renumbered to make room; a refused save puts every frame back. A
 *  locked frame or shape stays where it is. */
export function restackFrame(frames: Frame[], frameId: string, index: number) {
  restackFrames(frames, [frameId], index)
}

/** Move `ids` — a group drag's frames — to `index` of the back-to-front
 *  order without them, landing as one run in their current stack order.
 *  The same undo step and request as one frame's move; locked members stay
 *  where they are while the rest go. */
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

/** Make room for a new frame at `index` of the page's back-to-front order
 *  (`frames`): when its neighbours leave none, the page is renumbered
 *  first, keeping its order, so the frame lands where it was dropped
 *  rather than in front. Null when the renumbering was refused. */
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

/** ⌥↑ / ⌥↓ on a frame row: one step toward the front (-1, up the list) or
 *  the back (1, down it). */
export function shiftFrame(frames: Frame[], frameId: string, dir: 1 | -1) {
  const index = frames.findIndex((f) => f.id === frameId)
  if (index !== -1) restackFrame(frames, frameId, index - dir)
}

/* ---- the eye: hiding and showing, frames and elements alike ---- */

/** Hide the frames from the stage, or bring them back, as one undo step.
 *  A hidden frame keeps its row, its HTML and its exports — only the canvas
 *  stops drawing it. Frames already in the asked-for state are left alone. */
export function setFramesHidden(frames: Frame[], hidden: boolean) {
  commitFrameFlag(frames, 'hidden', hidden, (frame) => `Couldn’t ${hidden ? 'hide' : 'show'} “${frame.name}”`)
}

export function setFrameHidden(frame: Frame, hidden: boolean) {
  setFramesHidden([frame], hidden)
}

/** Hide one element inside the frame, or show it again; false when the
 *  selector no longer resolves. The mark lives in the frame's HTML, so it
 *  rides the same save as any other layer edit. */
export function setLayerHidden(frame: Frame, selector: string, hidden: boolean): boolean {
  return setLayersHidden(frame, [selector], hidden)
}

/** Hide or show every element as one undo step; false when any selector no
 *  longer resolves. */
export function setLayersHidden(frame: Frame, selectors: string[], hidden: boolean): boolean {
  if (linkedLayers(frame, selectors) === 'internal') return false
  const html = setElementsHidden(frame.html, selectors, hidden)
  if (html === null) return false
  if (html !== frame.html) saveFrameHtml(frame, html)
  // A save the iframe makes before the new HTML is shown there serializes it as it is.
  for (const selector of selectors) void requestFrame(frame.id, 'doop:visibility', { selector, hidden })
  return true
}

/** ⌘⇧H: picked elements move together — all shown when every one is
 *  hidden, hidden otherwise; with nothing picked the selected frames do the
 *  same. False when the key had nothing to act on. */
/** ⌘B, ⌘I, ⌘U, ⌘⇧X and ⌘⇧7 / ⌘⇧8 on picked text layers: the format toggles
 *  over each whole layer. True when an element was picked, whether or not it
 *  held text; the selection follows a layer whose tag changed. */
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
      /* the frame focused its layer for the command; the canvas's shortcuts listen on this window */
      const active = document.activeElement
      if (active instanceof HTMLIFrameElement) active.blur()
      const primary = after?.[selectors.indexOf(picked.selector)]
      const now = useStore.getState()
      const unchanged =
        now.selectedElement?.frameId === picked.frameId && pickedSelectors(now).join() === selectors.join()
      if (!after || !primary || after.join() === selectors.join() || !unchanged) return
      /* the whole picked set follows its layers' new selectors, the primary staying primary */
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

/** Swap one element's markup; false when the selector no longer resolves or the element is locked. */
export function replaceLayerHtml(frame: Frame, selector: string, outerHtml: string): boolean {
  if (isLayerLocked(frame, selector)) return false
  const html = replaceElement(frame.html, selector, outerHtml)
  if (html === null) return false
  saveFrameHtml(frame, html)
  return true
}

/* a moved element keeps the selection: its selector changes with its
   position, so the rail and the frame outline have to be pointed at the new one */
function commitMove(frame: Frame, moved: MovedElement | null): boolean {
  if (!moved) return false
  saveFrameHtml(frame, moved.html)
  const store = useStore.getState()
  store.select(frame.id)
  store.setSelectedElement({ frameId: frame.id, selector: moved.selector })
  return true
}

/** Drop the element next to, or into, another; false when nothing moved. */
function moveLayer(frame: Frame, selector: string, target: DropTarget, flow?: FlowPlacement): boolean {
  if (isLayerLocked(frame, selector) || linkedLayers(frame, [selector]) === 'internal') return false
  if (linkedDrop(frame, target)) return false
  return commitMove(frame, moveElement(frame.html, selector, target, flow))
}

/** Finish a drag that began on `pressed`: the element is moved in the frame
 *  as the store holds it now, unless its HTML changed during the gesture.
 *  A path selector can survive a collaborator's edit while pointing at a
 *  different element (a same-tag sibling inserted above shifts every
 *  nth-of-type below it), so a changed frame drops nothing. False when
 *  nothing moved. */
export function dropLayer(pressed: Frame, selector: string, target: DropTarget, flow?: FlowPlacement): boolean {
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === pressed.id)
  if (!frame || frame.html !== pressed.html) return false
  return moveLayer(frame, selector, target, flow)
}

/** Finish a group drag that began on `pressed`: the picked elements move
 *  together, as one run in document order, the pick following them with
 *  its primary (the last of `selectors`, as pickedSelectors gives them)
 *  last. The same changed-frame guard as dropLayer, and — as reorderLayers
 *  refuses — a locked member drops the whole move. False when nothing
 *  moved. */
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

/** Finish an ⌥ drag that began on `pressed`: a copy of the element lands
 *  next to, or into, the target and the original stays, one undo step. The
 *  target was found in the document holding the copy right after the
 *  original, which is the one the copy is moved in. */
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
  /* the copy takes room in the flow right after the original, so a drag
     that ends on that room is no move: the copy stays there */
  const moved =
    moveElement(duplicated.html, copy, target, flow) ??
    (inOwnSlot(duplicated.html, copy, target) ? { html: duplicated.html, selector: copy } : null)
  return commitMove(frame, moved)
}

/** The frame's HTML with a copy of the element right after it, and the
 *  copy's path. A copy takes fresh HTML ids, so the rules that styled the
 *  original by its ids would miss it: when any id was renamed, the rules
 *  the original relies on come along, scoped to the copy and renamed with
 *  it, as they would for a copy into another frame. */
export function styledCopy(html: string, selector: string): { html: string; selector: string } | null {
  const duplicated = styledCopies(html, [selector])
  const copy = duplicated?.selectors[0]
  return duplicated && copy ? { html: duplicated.html, selector: copy } : null
}

/** styledCopy for several elements at once, each copy right after its
 *  original, with one id renaming between them. `selectors` are outermost
 *  and in document order (outermostSelectors gives them so): the copies'
 *  paths come back in the same order. Each copy wears a scope of its own,
 *  so the rules carried for one never reach another (a copy taken from a
 *  dark section keeps its colors to itself), as a paste of several does. */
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
  /* nothing to carry: the copies need no scope mark either */
  const plain = duplicateElements(html, selectors)
  return plain && plain.selectors.length === selectors.length ? { html: plain.html, selectors: plain.selectors } : null
}

/* a drop that would put the element where it already is */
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

/** A box on the canvas, in world px. */
export interface WorldRect {
  x: number
  y: number
  width: number
  height: number
}

/** The page a copy of the layer shows on by itself: a standalone element's
 *  document, the layer filling it with the CSS it relies on in its frame.
 *  Null when the selector no longer resolves. */
export function layerCopyDocument(html: string, selector: string): string | null {
  const markup = elementHtml(html, selector)
  if (!markup) return null
  const scope = newScope()
  const doc = standaloneDocument(scopeMarkup(withoutElementIds(markup), scope))
  return doc ? withCarriedCss(doc, carriedCss(html, selector, scope), scope) : null
}

/** Finish an ⌥ drag let go off its frame: a copy of the layer lands at
 *  `rect`, inside `into` when it was let go over a frame, else on the canvas
 *  as a standalone element of its own. One undo step; the source keeps its
 *  layer. False when the source or destination changed during the gesture,
 *  either is locked, or the copy could not be made. */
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
  /* an undo pressed while the copy is on its way waits for it, so it takes
     the copy back rather than the edit before it */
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

/* the destination's HTML with a copy of the layer placed at `box`, the
   rendered box the drag measured (transforms are baked into it), and the
   copy's selector there. It is placed against the document's viewport, as
   a drawing dropped into a frame is, so a positioned or margined body does
   not shift it, and its placement outranks the rules it carries */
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

/* a copy is a new element: comments and links stay on the original */
function withoutElementIds(markup: string): string {
  const tpl = document.createElement('template')
  tpl.innerHTML = markup
  for (const el of tpl.content.querySelectorAll(`[${DOOP_ATTR.id}]`)) el.removeAttribute(DOOP_ATTR.id)
  return tpl.innerHTML
}

/** Step the element one layer up (-1) or down (1) among its siblings. */
export function shiftLayer(frame: Frame, selector: string, dir: -1 | 1): boolean {
  if (isLayerLocked(frame, selector) || linkedLayers(frame, [selector]) === 'internal') return false
  return commitMove(frame, shiftElement(frame.html, selector, dir))
}

/** ⌘] / ⌘[ / ⌘⌥] / ⌘⌥[: restack the picked elements together among their
 *  siblings, one undo step; the pick follows them. False when any is
 *  locked or nothing could move. */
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
