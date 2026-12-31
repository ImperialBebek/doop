import { elementIdSelector } from '../../../shared/elementId'
import type { StackWrite } from '../../../shared/frameStack'
import { canvasPages } from '../../../shared/pages'
import type { Frame } from '../../../shared/types'
import { api, ApiError } from '../api'
import { remapFrameTargets } from '../../../shared/prototype'
import { discardCopies, relinkCopies } from '../copiedFrames'
import { t } from '../i18n'
import { editorSession } from '../editorSession'
import { saveElement, type FrameElement } from '../elementSaves'
import { requestFrame } from '../frameBridge'
import { copyFrameGuides } from '../guides'
import {
  clearElementId,
  elementIdAt,
  elementName,
  rewriteElement,
  sameBody,
  sameText,
  setElementName,
  stampElement,
} from '../layers'
import { useStore } from '../store'
import { tellEditFailed } from '../tellEditFailed'
import { loadFramePages, rereadFrame } from '../ws'
import {
  isConflict,
  type Command,
  type Direction,
  type Entry,
  type Patch,
  type Replacement,
  type Snapshot,
} from './entries'

/** A name is metadata, not an HTML snapshot. Undo and rollback must update
 *  the live attribute even while the frame is being text-edited.
 *  `stamp` is the `data-doop-id` the first rename gives the element it
 *  reaches by position; undo and redo pass the id's own selector and no
 *  stamp, so a layer whose id is gone is refused, never a neighbour renamed. */
export async function saveLayerName(frameId: string, selector: string, name: string | null, stamp?: string) {
  const store = useStore.getState()
  const frame = store.canvas?.frames.find((f) => f.id === frameId)
  if (!frame) throw new Error('Frame removed')
  const before = elementName(frame.html, selector)
  const stamping = !!stamp && elementIdAt(frame.html, selector) === null
  const html = setElementName(frame.html, selector, name, stamp)
  if (html === null) throw new Error('Layer removed')
  const session = editorSession()
  store.patchFrameLocal(frameId, { html })
  const mirrored = requestFrame(frameId, 'doop:rename', { selector, name, ...(stamping ? { elementId: stamp } : {}) })
  try {
    await api.updateFrame(frameId, { html })
    await mirrored
  } catch (err) {
    const s = useStore.getState()
    const current = s.canvas?.frames.find((f) => f.id === frameId)
    if (
      s.canvas?.id === frame.canvasId &&
      !session.disposed &&
      current &&
      elementName(current.html, selector) === name
    ) {
      /* a stamp this write made goes with it, in the saved and the live document */
      const named = setElementName(current.html, selector, before)
      const rollback = named !== null && stamping ? clearElementId(named, selector) : named
      if (rollback !== null) {
        s.patchFrameLocal(frameId, { html: rollback })
        await requestFrame(frameId, 'doop:rename', { selector, name: before, ...(stamping ? { elementId: null } : {}) })
      }
    }
    throw err
  }
}

/** Write a stacking order: locally at once, then to the server as one
 *  request; a refusal puts every frame back, so the order is never half
 *  changed. Rejects with the server's error after rolling back. */
export async function saveStack(canvasId: string, before: StackWrite[], after: StackWrite[]) {
  const session = editorSession()
  const set = (writes: StackWrite[]) => {
    const s = useStore.getState()
    if (session.disposed || s.canvas?.id !== canvasId) return
    for (const { id, z } of writes) s.patchFrameLocal(id, { z })
  }
  set(after)
  try {
    await api.restackFrames(canvasId, after)
  } catch (err) {
    set(before)
    throw err
  }
}

/* undoing a delete recreates the frame under a fresh server id — every
   other entry that pointed at the old id must follow it */
function remapId(oldId: string, newId: string) {
  const visit = (e: Entry) => {
    if (e.type === 'group' || e.type === 'transfer') e.entries.forEach(visit)
    else if (e.type === 'sections') {
      for (const frame of e.frames) if (frame.id === oldId) frame.id = newId
    } else if (e.type === 'stack') {
      for (const w of [...e.before, ...e.after]) if (w.id === oldId) w.id = newId
    } else if (e.type === 'guide') {
      if (e.before?.frameId === oldId) e.before = { ...e.before, frameId: newId }
      if (e.after?.frameId === oldId) e.after = { ...e.after, frameId: newId }
    } else if (e.type !== 'pages' && e.type !== 'page-background' && e.frameId === oldId) e.frameId = newId
  }
  const { undo, redo } = editorSession().history
  for (const e of [...undo, ...redo]) visit(e)
}

export function relinkHistory(ids: ReadonlyMap<string, string>) {
  const recreated = new Set(ids.values())
  function visit(e: Entry) {
    if (e.type === 'group' || e.type === 'transfer') e.entries.forEach(visit)
    else if (e.type === 'update' && recreated.has(e.frameId)) {
      for (const patch of [e.before, e.after]) {
        if (patch.html) patch.html = remapFrameTargets(patch.html, ids)
      }
    } else if (e.type === 'element' && recreated.has(e.frameId)) {
      e.before = remapFrameTargets(e.before, ids)
      e.after = remapFrameTargets(e.after, ids)
      if (e.named) e.named = { ...e.named, html: remapFrameTargets(e.named.html, ids) }
    } else if ((e.type === 'create' || e.type === 'delete') && recreated.has(e.frameId)) {
      e.snapshot.html = remapFrameTargets(e.snapshot.html, ids)
    }
  }
  const { undo, redo } = editorSession().history
  for (const entry of [...undo, ...redo]) visit(entry)
}

function createFromSnapshot(e: { snapshot: Snapshot }, requiredPage?: string) {
  const { canvasId, ...rest } = e.snapshot
  const canvas = useStore.getState().canvas
  if (!canvas || canvas.id !== canvasId) throw new Error('ClientCanvas changed')
  const pages = canvasPages(canvas)
  if (requiredPage) {
    if (!pages.some((p) => p.id === requiredPage)) throw new ApiError(409, t('stage.sectionConflict'))
    rest.pageId = requiredPage
  } else if (!rest.pageId || !pages.some((p) => p.id === rest.pageId)) rest.pageId = pages[0]!.id
  return api.createFrame(canvasId, rest)
}

async function acceptFrame(e: Command<'create' | 'delete'>, f: Frame) {
  const store = useStore.getState()
  const live = store.canvas?.frames.find((frame) => frame.id === f.id)
  if (!live || live.updatedAt <= f.updatedAt) store.upsertFrame(f)
  const copied = copyFrameGuides(f.canvasId, e.frameId, f.id, true)
  remapId(e.frameId, f.id)
  e.frameId = f.id
  e.version = f.updatedAt
  await copied
}

export async function recreateReplacements(
  entries: Command<'create' | 'delete'>[],
  replacement: Replacement,
  beforeAccept: (created: Frame[]) => Promise<void>,
) {
  const session = editorSession()
  const copies: { sourceId: string; frame: Frame; entry: Command<'create' | 'delete'> }[] = []
  try {
    for (const entry of entries) {
      const frame = await createFromSnapshot(entry, replacement.paste?.pageId)
      copies.push({ entry, sourceId: entry.frameId, frame })
      if (session.disposed) throw new Error('ClientCanvas changed')
    }
    const { ids, saved, failed } = await relinkCopies(copies)
    for (const copy of copies) copy.frame = saved.get(copy.frame.id) ?? copy.frame
    if (failed || session.disposed) throw new Error(t('inspector.saveFailed'))
    await beforeAccept(copies.map((copy) => copy.frame))
    if (session.disposed) return
    for (const { entry, frame } of copies) {
      await acceptFrame(entry, frame)
      entry.snapshot.html = frame.html
    }
    relinkHistory(ids)
  } catch (error) {
    replacement.cleanup = await discardCopies(copies.map(({ frame }) => ({ id: frame.id, updatedAt: frame.updatedAt })))
    throw error
  }
}

/* The version a guarded write expects the server to hold: the newest this
   browser knows of, its own saves included, so a save by someone else that
   lands meanwhile makes the write a conflict rather than overwrite it. */
function expectedVersion(e: { frameId: string; version?: number }, guarded: boolean): number | undefined {
  if (!guarded || e.version === undefined) return undefined
  const frame = useStore.getState().canvas?.frames.find((f) => f.id === e.frameId)
  return Math.max(e.version, frame?.updatedAt ?? 0)
}

export async function applyStack(e: Command<'stack'>, direction: Direction) {
  const forward = direction === 'redo'
  if (useStore.getState().canvas?.id !== e.canvasId) throw new Error('ClientCanvas changed')
  await saveStack(e.canvasId, forward ? e.before : e.after, forward ? e.after : e.before)
}

/** One element says again what it said before the step, or after it. Only while it says what the step left there: where
 *  somebody has changed or removed it since, nothing is written and the step is over. */
export async function applyElement(e: Command<'element'>, direction: Direction) {
  const session = editorSession()
  const { frameId, elementId, named } = e
  const [was, html] = direction === 'redo' ? [e.before, e.after] : [e.after, e.before]
  await loadFramePages([frameId])
  const frame = useStore.getState().canvas?.frames.find(({ id }) => id === frameId)
  if (session.disposed || !frame) return null

  const element: FrameElement = { frameId, id: elementId }
  let source = frame.html
  if (named && elementIdAt(source, elementIdSelector(elementId)) === null && sameBody(source, named.html)) {
    source = stampElement(source, named.selector, elementId) ?? source
    element.unnamed = { selector: named.selector, version: frame.updatedAt }
  }
  const change = rewriteElement(source, elementId, html)
  if (typeof change === 'string' || !sameText(change.before, was)) return changedSince(direction, frameId)
  useStore.getState().patchFrameLocal(frameId, { html: change.html })
  try {
    await saveElement(element, { html, was })
  } catch (error) {
    if (session.disposed) return null
    rereadFrame(frameId)
    if (!isConflict(error)) throw error
    return changedSince(direction, frameId)
  }
  return e
}

function changedSince(direction: Direction, frameId: string) {
  tellEditFailed(t(direction === 'undo' ? 'stage.undoTextChanged' : 'stage.redoTextChanged'), { frameId })
  return null
}

export async function applyLayerName(e: Command<'layer-name'>, direction: Direction) {
  const session = editorSession()
  const forward = direction === 'redo'
  /* the name is written into the frame's HTML: its page is read first if this browser has not */
  await loadFramePages([e.frameId])
  if (session.disposed) return null
  await saveLayerName(
    e.frameId,
    e.elementId ? elementIdSelector(e.elementId) : e.selector,
    forward ? e.after : e.before,
  )
  return e
}

export async function applyUpdate(e: Command<'update'>, direction: Direction, guarded: boolean) {
  const session = editorSession()
  const forward = direction === 'redo'
  const patch = { ...(forward ? e.after : e.before) }
  /* an HTML step on a frame whose page this browser has not read: read it
       first, so the save is not refused and the page shows the result */
  if ('html' in patch) await loadFramePages([e.frameId])
  if (session.disposed) return null
  /* a frame that was straight has no rotation to go back to: JSON drops
       an undefined field, so the server is told 0 to clear the turn */
  if ('rotation' in patch && patch.rotation === undefined) patch.rotation = 0
  const canvas = useStore.getState().canvas
  if (patch.pageId !== undefined && canvas) {
    const pages = canvasPages(canvas)
    if (!pages.some((page) => page.id === patch.pageId)) patch.pageId = pages[0]!.id
  }
  const frame = canvas?.frames.find((frame) => frame.id === e.frameId)
  const rollback = frame
    ? (Object.fromEntries(Object.keys(patch).map((key) => [key, frame[key as keyof Frame]])) as Patch)
    : forward
      ? e.before
      : e.after
  useStore.getState().patchFrameLocal(e.frameId, patch)
  try {
    /* a save that answers with no frame leaves the step unguarded */
    const expected = expectedVersion(e, guarded)
    const saved: Frame | undefined = await (expected === undefined
      ? api.updateFrame(e.frameId, patch)
      : api.updateFrame(e.frameId, patch, expected))
    e.version = saved?.updatedAt
    // Remember the actual fallback so the opposite operation stays reversible.
    if (forward) e.after = patch
    else e.before = patch
  } catch (err) {
    if (session.disposed) return null
    /* the server kept the old value — put the local copy back in step
         with it rather than leave a client-only position behind. A
         conflict brings the server's frame; a newer one already here (the
         save that caused it) stays as it is. */
    const s = useStore.getState()
    const remote = isConflict(err) ? ((err as { body?: { frame?: Frame } }).body?.frame ?? null) : null
    const current = s.canvas?.frames.find((f) => f.id === e.frameId)
    const newer = (than: Frame | undefined) => !!current && !!than && current.updatedAt > than.updatedAt
    if (remote?.id === e.frameId) {
      if (!newer(remote)) s.upsertFrame(remote, { theirs: true })
    } else if (!newer(frame)) s.patchFrameLocal(e.frameId, rollback)
    throw err
  }
  return e
}

export async function applyExistence(e: Command<'create' | 'delete'>, direction: Direction, guarded: boolean) {
  const session = editorSession()
  if ((e.type === 'create') === (direction === 'redo')) {
    /* deleted by someone else before undo could read it: there is nothing to make again */
    if (e.type === 'create' && e.unread) return e
    const frame = await createFromSnapshot(e)
    if (!session.disposed) await acceptFrame(e, frame)
  } else {
    if (e.type === 'create' && e.unread) {
      await loadFramePages([e.frameId])
      if (session.disposed) return e
      const frame = useStore.getState().canvas?.frames.find((f) => f.id === e.frameId)
      if (frame) {
        e.snapshot = { ...e.snapshot, html: frame.html }
        e.unread = false
      }
    }
    const expected = expectedVersion(e, guarded)
    await (expected === undefined ? api.deleteFrame(e.frameId) : api.deleteFrame(e.frameId, expected))
    if (!session.disposed) useStore.getState().removeFrame(e.frameId)
  }
  return e
}
