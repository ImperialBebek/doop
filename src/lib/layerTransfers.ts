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
import { linkedLayers, linkedDrop, isLayerLocked, standaloneDocument, takesLayers } from './layerTargets'
import {
  buildLayerTree,
  elementFate,
  elementHtml,
  outermostSelectors,
  placeElement,
  removeElements,
  standaloneSelector,
  type DropTarget,
} from './layers'
import { useStore } from './store'
import { noteEditFailed, tellEditFailed } from './tellEditFailed'
import { carriedCss, newScope, renameInCss, scopeMarkup, withCarriedCss } from './styleCarry'

/** Include any saved stack renumbering in the creating operation's undo step. */
export type StackRoom = { z: number | undefined; stack: { before: StackWrite[]; after: StackWrite[] } | null }

type Source = { pressed: Frame; selectors: string[] }
type Removal = { before: Frame; members: string[]; shell: boolean; emptied: string | null }

export function transferLayer(pressed: Frame, selector: string, over: Frame, target: DropTarget): boolean {
  return move([{ pressed, selectors: [selector] }], over, target, 'single')
}

/**
 * Save the destination first. If a concurrent edit wins at the source, the destination may hold the only
 * surviving copy.
 */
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
    if (linkedLayers(source, selectors) === 'internal') return false
    const members = outermostSelectors(source.html, selectors)
    if (!members?.length || members.some((sel) => isLayerLocked(source, sel))) return false
    const shell = members.length === 1 && members[0] === standaloneSelector(source)
    const emptied = shell ? null : removeElements(source.html, members)
    if (!shell && emptied === null) return false
    srcs.push({ before: source, members, shell, emptied })
  }
  if (!srcs.length) return false
  let html = dest.html
  const placedSelectors: string[] = []
  for (const src of srcs) {
    for (const sel of src.members) {
      const scope = newScope()
      const raw = elementHtml(src.before.html, sel)
      /* Resolve shell-relative dimensions before percentages start referring to the destination frame. */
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
    if (!live || live.updatedAt <= remote.updatedAt) state.upsertFrame(remote, { theirs: true })
  } else if (expected === null) state.upsertFrame(before)
  else state.patchFrameLocal(before.id, { html: before.html })
}

function changedDuringMove(source: Frame): string {
  return `“${source.name}” changed while the layer moved; check it for a second copy`
}

function sizedToShell(outerHtml: string, shell: Frame): string {
  const tpl = document.createElement('template')
  tpl.innerHTML = outerHtml
  const el = tpl.content.firstElementChild as HTMLElement | SVGElement | null
  if (!el) return outerHtml
  if (el.style.width === '100%') el.style.width = `${shell.width}px`
  if (el.style.height === '100%') el.style.height = `${shell.height}px`
  return tpl.innerHTML
}

/**
 * Create the standalone frame before removing the source. If the move fails, any saved renumbering remains
 * independently undoable.
 */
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
      /* The active page may have changed since the drag began. */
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
  /* Preserve edits made during frame creation. */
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
  /* Roll back the copy only when the source still holds the layer. Another save may already have removed it. */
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
      /* The stack change still needs an undo step even though the move failed. */
      if (room?.stack) recordStack(source.canvasId, room.stack.before, room.stack.after)
      restore(source, emptied, remote)
      tellEditFailed(what, failed)
      s.removeFrame(created.id)
      await dropCreated(created, mutation.current)
    }),
  )
  return true
}

/* Conditional deletion protects edits that collaborators made to the new frame. */
function dropCreated(created: Frame, current: () => boolean): Promise<void> {
  return api.deleteFrame(created.id, created.updatedAt).then(
    () => undefined,
    (err: unknown) => {
      const remote = frameConflict(err)
      if (current()) useStore.getState().upsertFrame(remote?.id === created.id ? remote : created, { theirs: true })
    },
  )
}
