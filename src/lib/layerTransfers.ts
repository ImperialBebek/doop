import type { Frame } from '../../shared/types'
import type { StackWrite } from '../../shared/frameStack'
import { api } from './api'
import { captureLoadFailed, prepareCaptureStyles } from './captureStyleAssets'
import { beginMutation } from './editorMutation'
import { inspectElement } from './frameBridge'
import { frameConflict } from './frameMutations'
import {
  dropEntry,
  dropTransferSource,
  keepTransferDestination,
  recordDrawingTransfer,
  recordLayersTransfer,
  recordStack,
} from './history'
import {
  linkedLayers,
  linkedDrop,
  isLayerLocked,
  standaloneDocument,
  standaloneSelector,
  takesLayers,
} from './layerTargets'
import {
  buildLayerTree,
  elementFate,
  elementHtml,
  outermostSelectors,
  placeElement,
  removeElements,
  type DropTarget,
} from './layers'
import { useStore } from './store'
import { noteEditFailed, tellEditFailed } from './tellEditFailed'
import { carriedCss, newScope, renameInCss, scopeMarkup, withCarriedCss } from './styleCarry'

/** Room for a new frame at `index` of a page's back-to-front order: the
 *  `z` that puts it there (undefined on an empty page, where the server
 *  puts it in front), and the renumbering the page needed first when its
 *  neighbours left none, which is saved already and belongs in the undo
 *  step of whatever the room was made for. */
export type StackRoom = { z: number | undefined; stack: { before: StackWrite[]; after: StackWrite[] } | null }

type Source = { pressed: Frame; selectors: string[] }
type Removal = { before: Frame; members: string[]; shell: boolean; emptied: string | null }

/** Move the element out of `source` and next to, or into, a layer of
 *  `dest`: one undo step over both frames. The destination is saved first
 *  and the source emptied only once that landed, so a failed save can leave
 *  the element where it was but never nowhere. A standalone element that
 *  moves into a frame takes its shell with it (the shell was only ever that
 *  layer). False when the element is locked, the destination refuses layers
 *  (`takesLayers`), the target cannot take it, or either frame changed
 *  during the gesture. */
export function transferLayer(pressed: Frame, selector: string, over: Frame, target: DropTarget): boolean {
  return move([{ pressed, selectors: [selector] }], over, target, 'single')
}

/** Move several elements — a frame's picked set, or whole standalone
 *  shells — next to, or into, a layer of `dest`: one undo step over every
 *  frame. As transferLayer does for one element, the destination is saved
 *  first and the sources emptied only once that landed, so a failed save
 *  can leave an element where it was but never nowhere; a source write
 *  another save won leaves the destination's copy standing — a copy too
 *  many can be deleted, an element rolled back into nothing cannot.
 *  `selectors` are placed in the order given, as one contiguous run.
 *  False when a frame changed during the gesture, the destination is one
 *  of the sources or refuses layers (`takesLayers`), a member is locked,
 *  or the markup cannot take the run. */
export function transferLayers(sources: Source[], over: Frame, target: DropTarget): boolean {
  return move(sources, over, target, 'group')
}

function move(sources: Source[], over: Frame, target: DropTarget, mode: 'single' | 'group'): boolean {
  const mutation = beginMutation(over.canvasId)
  if (!mutation.current()) return false
  const ready = prepareCaptureStyles(...sources.map((source) => source.pressed.html))
  if (ready) {
    void mutation.track(
      ready.then(
        () => mutation.current() && move(sources, over, target, mode),
        (error: unknown) => captureLoadFailed(error, over.canvasId, mutation.current()),
      ),
    )
    return true
  }
  const frames = useStore.getState().canvas?.frames ?? []
  const dest = frames.find((f) => f.id === over.id)
  if (!dest || dest.html !== over.html || !takesLayers(dest, buildLayerTree(dest.html).length > 0)) return false
  if (linkedDrop(dest, target)) return false
  const srcs: Removal[] = []
  for (const { pressed, selectors } of sources) {
    const source = frames.find((f) => f.id === pressed.id)
    if (!source || source.id === dest.id || source.html !== pressed.html) return false
    /* a picked element inside another picked one goes with it, not on its own */
    if (linkedLayers(source, selectors) === 'internal') return false
    const members = outermostSelectors(source.html, selectors)
    if (!members?.length || members.some((sel) => isLayerLocked(source, sel))) return false
    const shell = members.length === 1 && members[0] === standaloneSelector(source)
    const emptied = shell ? null : removeElements(source.html, members)
    if (!shell && emptied === null) return false
    srcs.push({ before: source, members, shell, emptied })
  }
  if (!srcs.length) return false
  /* each member lands in order as one contiguous run: the first at the
     target, each next right after the last, carrying the CSS it relies on */
  let html = dest.html
  const placedSelectors: string[] = []
  for (const src of srcs) {
    for (const sel of src.members) {
      const scope = newScope()
      const raw = elementHtml(src.before.html, sel)
      /* a standalone's shape fills its shell (100% of it); in a frame those
         percentages would mean the frame, so it takes the shell's size along */
      const markup = raw === null ? null : scopeMarkup(src.shell ? sizedToShell(raw, src.before) : raw, scope)
      const at = placedSelectors.length
        ? { selector: placedSelectors[placedSelectors.length - 1]!, place: 'after' as const }
        : target
      const placed = markup === null ? null : placeElement(html, at, markup)
      if (!placed) return false
      html = withCarriedCss(placed.html, renameInCss(carriedCss(src.before.html, sel, scope), placed.renamed), scope)
      placedSelectors.push(placed.selector)
    }
  }
  const destAfter = { ...dest, html }
  const store = useStore.getState()
  store.patchFrameLocal(dest.id, { html })
  for (const src of srcs) {
    if (src.shell) store.removeFrame(src.before.id)
    else store.patchFrameLocal(src.before.id, { html: src.emptied! })
  }
  store.select(dest.id)
  if (mode === 'single') store.setSelectedElement({ frameId: dest.id, selector: placedSelectors[0]! })
  else store.pickElements(dest.id, placedSelectors)
  const entry = recordLayersTransfer(
    { before: dest, after: destAfter },
    srcs.map((src) => ({ before: src.before, after: src.shell ? null : { ...src.before, html: src.emptied! } })),
  )
  // A submitted move finishes on the server even if the editor closes.
  // Only the visit that began it may change local frames or history.
  void mutation.track(save())
  return true

  async function save() {
    let saved: Frame
    try {
      saved = await api.updateFrame(destAfter.id, { html }, destAfter.updatedAt)
    } catch (error) {
      const shown = mutation.current()
      if (shown) {
        dropEntry(entry)
        restore(over, html, frameConflict(error))
        for (const src of srcs) restore(src.before, src.emptied)
      }
      const what = mode === 'single' ? 'the layer' : 'the layers'
      tellEditFailed(`Couldn’t move ${what} to “${over.name}”`, {
        error,
        frameId: over.id,
        canvasId: over.canvasId,
        shown,
      })
      return
    }
    await Promise.allSettled(srcs.map((src) => removeSource(src, saved)))
  }

  async function removeSource(src: Removal, saved: Frame) {
    const source = src.before
    try {
      if (src.shell) await api.deleteFrame(source.id, source.updatedAt)
      else await api.updateFrame(source.id, { html: src.emptied! }, source.updatedAt)
    } catch (error) {
      const shown = mutation.current()
      const failed = { error, frameId: source.id, canvasId: source.canvasId, shown }
      const remote = frameConflict(error)
      // Another save may already include the removal. Keep the only copy,
      // and never undo the other editor's version of the source.
      const fates =
        remote?.id === source.id && !src.shell
          ? src.members.map((selector) => elementFate(source.html, remote.html, selector))
          : []
      const moved = fates.length > 0 && !fates.includes('kept')
      if (mode === 'group' || moved) {
        if (shown) {
          dropTransferSource(entry, source.id)
          restore(source, src.emptied, remote)
        }
        if (moved && !fates.includes('unsure')) return
        const says =
          mode === 'single'
            ? changedDuringMove(source)
            : `“${source.name}” changed while the layers moved; check it for a second copy`
        return tellEditFailed(says, { ...failed, says })
      }

      // For one layer the destination can be rolled back whole. Guard the
      // compensating write so a later edit to the destination wins.
      if (shown) {
        dropEntry(entry)
        restore(source, src.emptied, remote)
        restore(over, html)
      }
      tellEditFailed(`Couldn’t move the layer to “${over.name}”`, failed)
      try {
        await api.updateFrame(over.id, { html: over.html }, saved.updatedAt)
      } catch (restoreError) {
        if (!mutation.current()) return
        const theirs = frameConflict(restoreError)
        restore(destAfter, over.html, theirs)
      }
    }
  }
}

// A later edit can land during either the initial write or its rollback.
// Only replace the optimistic HTML that this command still owns.
function restore(before: Frame, expected: string | null, remote?: Frame) {
  const state = useStore.getState()
  const live = state.canvas?.frames.find((frame) => frame.id === before.id)
  if (expected === null ? !!live : live?.html !== expected) return
  if (remote?.id === before.id) {
    if (!live || live.updatedAt <= remote.updatedAt) state.upsertFrame(remote)
  } else if (expected === null) state.upsertFrame(before)
  else state.patchFrameLocal(before.id, { html: before.html })
}

function changedDuringMove(source: Frame): string {
  return `“${source.name}” changed while the layer moved; check it for a second copy`
}

/* the standalone's root with its shell-relative size made absolute */
function sizedToShell(outerHtml: string, shell: Frame): string {
  const tpl = document.createElement('template')
  tpl.innerHTML = outerHtml
  const el = tpl.content.firstElementChild as HTMLElement | SVGElement | null
  if (!el) return outerHtml
  if (el.style.width === '100%') el.style.width = `${shell.width}px`
  if (el.style.height === '100%') el.style.height = `${shell.height}px`
  return tpl.innerHTML
}

/** Lift the element out of its frame onto the canvas, as a standalone
 *  element of its own at the spot it was rendered (the frame's live
 *  document measures it; a frame not rendered yet places it at the frame's
 *  corner). The new frame is created first and the source emptied only
 *  once that landed; one undo step removes the element and puts the source
 *  back, and takes back the renumbering `room` (where it was dropped in the
 *  Layers list; in front when unset) may have saved first. False when the
 *  element is locked, already standalone, or its frame changed since the
 *  press; a renumbering already saved then stands as an undo step of its
 *  own. */
export async function detachLayer(pressed: Frame, selector: string, room?: StackRoom): Promise<boolean> {
  const mutation = beginMutation(pressed.canvasId)
  const lifted = await mutation.track(start())
  if (!lifted && room?.stack && mutation.current()) recordStack(pressed.canvasId, room.stack.before, room.stack.after)
  return lifted

  async function start() {
    try {
      await prepareCaptureStyles(pressed.html)
    } catch (error) {
      return captureLoadFailed(error, pressed.canvasId, mutation.current())
    }
    return mutation.current() && lift(pressed, selector, mutation, room)
  }
}

async function lift(
  pressed: Frame,
  selector: string,
  mutation: ReturnType<typeof beginMutation>,
  room?: StackRoom,
): Promise<boolean> {
  const source = useStore.getState().canvas?.frames.find((f) => f.id === pressed.id)
  if (!source || source.html !== pressed.html) return false
  if (
    linkedLayers(source, [selector]) === 'internal' ||
    isLayerLocked(source, selector) ||
    standaloneSelector(source) === selector
  )
    return false
  const markup = elementHtml(source.html, selector)
  const emptied = markup === null ? null : removeElements(source.html, [selector])
  if (!markup || !emptied) return false
  const [node] = buildLayerTree(`<body>${markup}</body>`)
  const info = await inspectElement(source.id, selector).catch(() => null)
  const rect = info?.rect ?? { x: 0, y: 0, width: 120, height: 120 }
  const scope = newScope()
  const html = withCarriedCss(
    standaloneDocument(scopeMarkup(markup, scope)),
    carriedCss(source.html, selector, scope),
    scope,
  )
  if (!html) return false
  const unchanged = () =>
    mutation.current() && useStore.getState().canvas?.frames.find((f) => f.id === source.id)?.html === source.html
  if (!unchanged()) return false
  let created: Frame
  try {
    created = await api.createFrame(source.canvasId, {
      name: node?.label ?? 'Layer',
      /* on the source's page, not whichever page is active or first */
      pageId: source.pageId,
      x: Math.round(source.x + rect.x),
      y: Math.round(source.y + rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
      html,
      z: room?.z,
    })
  } catch (err) {
    tellEditFailed('Couldn’t move the layer onto the canvas', {
      error: err,
      frameId: source.id,
      canvasId: source.canvasId,
      shown: mutation.current(),
    })
    return false
  }
  const store = useStore.getState()
  if (!mutation.current()) {
    // We never submitted a source removal. Discard just the copy we made.
    await dropCreated(created, mutation.current)
    return false
  }
  /* the source may have been edited while the frame was created: that
     edit wins, and the copy just made goes away again */
  if (!unchanged()) {
    tellEditFailed(`“${source.name}” changed during the move; the layer stayed where it was`, { frameId: source.id })
    void mutation.track(dropCreated(created, mutation.current))
    return false
  }
  store.upsertFrame(created)
  store.patchFrameLocal(source.id, { html: emptied })
  store.select(created.id)
  const [placed] = buildLayerTree(created.html)
  if (placed) store.setSelectedElement({ frameId: created.id, selector: placed.selector })
  /* the entry goes in now, in its place; the source write is conditional
     on the version the press saw: an edit that landed since wins, the
     element stays there, the entry comes out and the copy just made goes
     away — unless that edit already carried the element's removal, in
     which case the copy is the element's only home and the lift stands. A
     saved source that cannot show either keeps the copy, with a word */
  const entry = recordDrawingTransfer(
    { before: null, after: created },
    { before: source, after: { ...source, html: emptied } },
    room?.stack ?? undefined,
  )
  void mutation.track(
    api.updateFrame(source.id, { html: emptied }, source.updatedAt).catch(async (err: unknown) => {
      const s = useStore.getState()
      const remote = frameConflict(err)
      const fate = remote?.id === source.id ? elementFate(source.html, remote.html, selector) : null
      const what = `Couldn’t take the layer out of “${source.name}”`
      const failed = { error: err, frameId: source.id, canvasId: source.canvasId }
      if (!mutation.current()) {
        if (fate && fate !== 'kept') return
        noteEditFailed(what, failed)
        return dropCreated(created, mutation.current)
      }
      if (remote && fate && fate !== 'kept') {
        keepTransferDestination(entry)
        restore(source, emptied, remote)
        if (fate === 'unsure') tellEditFailed(changedDuringMove(source), { frameId: source.id })
        return
      }
      dropEntry(entry)
      /* the lift is off, but the room made for it was saved: undoable alone */
      if (room?.stack) recordStack(source.canvasId, room.stack.before, room.stack.after)
      restore(source, emptied, remote)
      tellEditFailed(what, failed)
      s.removeFrame(created.id)
      await dropCreated(created, mutation.current)
    }),
  )
  return true
}

/* Take back a frame a lift created: conditional on its version, so an
   edit a collaborator already made to it stays and is shown; a copy the
   server keeps for any other reason is shown rather than hidden. */
function dropCreated(created: Frame, current: () => boolean): Promise<void> {
  return api.deleteFrame(created.id, created.updatedAt).then(
    () => undefined,
    (err: unknown) => {
      const remote = frameConflict(err)
      if (current()) useStore.getState().upsertFrame(remote?.id === created.id ? remote : created)
    },
  )
}
