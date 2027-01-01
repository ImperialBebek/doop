import { useCamera } from './camera'
import { push } from './history/push'
import { beginMutation, settleSaves, trackSave } from './editorMutation'
import { editorSession } from './editorSession'
import { stackOf, type StackWrite } from '../../shared/frameStack'
import { samePages } from '../../shared/pages'
import { sectionHierarchy } from '../../shared/sectionGeometry'
import { relinkHistory } from './history/frameCommands'
import type { CanvasGuide, CanvasPageInfo, Frame, WireFrame } from '../../shared/types'
import type { Command, Entry, Patch, Recreation, Snapshot, Direction, SectionPaste } from './history/entries'
import { apply, PrerequisiteFailed, recreateFailed, recreates } from './history/replay'
import { t } from './i18n'
import { api } from './api'
import { relinkCopies } from './copiedFrames'
import { settleFrames } from './frameBridge'
import { useStore } from './store'
import { noteEditFailed, tellEditFailed } from './tellEditFailed'
import { frameHtmlReady } from './pages'
import { endOpenTextEdit } from './textToolTarget'
import { loadFramePages } from './ws'
import { posthog } from './posthog'

export { saveLayerName, saveStack } from './history/frameCommands'
export { guidesLeaving } from './history/pageCommands'

/** Record only local edits. Undo is a new write visible to collaborators. */

/* consecutive edits to the same fields land as one entry within this window
   (the Inspector autosaves every 700ms while typing) */
const COALESCE_MS = 1500

export { trackSave } from './editorMutation'

export function clearHistory() {
  editorSession().dispose()
}

function snapshot(f: WireFrame, html = f.html ?? ''): Snapshot {
  return {
    canvasId: f.canvasId,
    pageId: f.pageId,
    name: f.name,
    html,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    /* a hidden or locked frame comes back as it was when its deletion is undone */
    hidden: f.hidden,
    locked: f.locked,
    rotation: f.rotation,
    /* and back to its place in the stack */
    z: stackOf(f),
  }
}

type UpdateEntry = Extract<Entry, { type: 'update' }>

function updateEntry(frameId: string, before: Patch, after: Patch): UpdateEntry | null {
  const keys = (Object.keys(after) as (keyof Patch)[]).filter((k) => before[k] !== after[k])
  if (!keys.length) return null
  const b: Patch = {}
  const a: Patch = {}
  for (const k of keys) {
    b[k] = before[k] as never
    a[k] = after[k] as never
  }
  return { type: 'update', frameId, before: b, after: a, at: Date.now() }
}

export function recordUpdate(frameId: string, before: Patch, after: Patch, discrete = false) {
  const entry = updateEntry(frameId, before, after)
  if (!entry) return
  entry.discrete = discrete
  const keys = Object.keys(entry.after) as (keyof Patch)[]
  const { undo, redo } = editorSession().history
  const top = undo.at(-1)
  if (
    top?.type === 'update' &&
    !discrete &&
    !top.discrete &&
    top.frameId === frameId &&
    Date.now() - top.at < COALESCE_MS &&
    keys.every((k) => k in top.after)
  ) {
    /* merge a burst of saves: keep the oldest before, the newest after */
    top.after = { ...top.after, ...entry.after }
    top.at = Date.now()
    redo.length = 0
    return top
  }
  push(entry)
  return entry
}

/** One element's markup changed (a text that is typed in). Typing that goes on where it stopped is one step. */
export function recordElement(change: Omit<Command<'element'>, 'type' | 'at' | 'discrete'>, discrete: boolean) {
  const { undo, redo } = editorSession().history
  const top = undo.at(-1)
  if (
    top?.type === 'element' &&
    !discrete &&
    !top.discrete &&
    top.frameId === change.frameId &&
    top.elementId === change.elementId &&
    top.after === change.before &&
    Date.now() - top.at < COALESCE_MS
  ) {
    top.after = change.after
    top.at = Date.now()
    redo.length = 0
  } else push({ type: 'element', ...change, at: Date.now(), discrete })
}

/** Forget the steps of an element whose last ones were not saved. */
export function dropElementSteps(frameId: string, elementId: string) {
  const { history } = editorSession()
  const others = (e: Entry) => e.type !== 'element' || e.frameId !== frameId || e.elementId !== elementId
  history.undo = history.undo.filter(others)
  history.redo = history.redo.filter(others)
}

export function recordLayerName(
  frameId: string,
  selector: string,
  before: string | null,
  after: string,
  elementId?: string,
): HistoryEntry {
  const entry: Entry = { type: 'layer-name', frameId, selector, before, after, ...(elementId ? { elementId } : {}) }
  push(entry)
  return entry
}

/** Frames restacked together: one undo step, saved as one request. */
export function recordStack(canvasId: string, before: StackWrite[], after: StackWrite[]) {
  if (after.length) push({ type: 'stack', canvasId, before, after })
}

export type FrameUpdate = { frameId: string; before: Patch; after: Patch }

/** Several frames moved together (a group drag): one undo step. */
export function recordUpdates(items: FrameUpdate[]) {
  const entries = items.map((i) => updateEntry(i.frameId, i.before, i.after)).filter((e): e is UpdateEntry => !!e)
  const [first, ...rest] = entries
  if (!first) return
  const entry: Entry = rest.length ? { type: 'group', entries } : first
  push(entry)
  return entry
}

/** A rejected toggle was reverted locally. Keep its successful siblings in
   place so undo and redo only write the frames the command actually changed. */
export function dropFrameUpdate(entry: ReturnType<typeof recordUpdates>, frameId: string) {
  if (!entry) return
  if (entry.type === 'group') {
    entry.entries = entry.entries.filter((e) => e.type !== 'update' || e.frameId !== frameId)
    if (!entry.entries.length) dropEntry(entry)
  } else if (entry.frameId === frameId) dropEntry(entry)
}

export function recordPages(
  canvasId: string,
  before: CanvasPageInfo[],
  after: CanvasPageInfo[],
  activeBefore: string | null,
  activeAfter: string | null,
  guides: CanvasGuide[] = [],
) {
  if (samePages(before, after)) return
  push({
    type: 'pages',
    canvasId,
    before: before.map((p) => ({ ...p })),
    after: after.map((p) => ({ ...p })),
    activeBefore,
    activeAfter,
    ...(guides.length ? { guides: guides.map((g) => ({ ...g })) } : {}),
  })
}

export function recordGuide(canvasId: string, before: CanvasGuide | null, after: CanvasGuide | null) {
  if (!before && !after) return
  push({ type: 'guide', canvasId, before, after })
}

export function recordPageBackground(canvasId: string, pageId: string, before: string | null, after: string | null) {
  if (before === after) return
  push({ type: 'page-background', canvasId, pageId, before, after })
}

export type HistoryEntry = Entry

export function recordCreate(frame: Frame): HistoryEntry {
  const entry: Entry = { type: 'create', frameId: frame.id, snapshot: snapshot(frame) }
  push(entry)
  return entry
}

/** Rolled-back actions must not consume an undo step. */
export function dropEntry(entry: HistoryEntry) {
  const { history } = editorSession()
  history.undo = history.undo.filter((e) => e !== entry)
  history.redo = history.redo.filter((e) => e !== entry)
}

/** If another save won at the source, undo only the destination. */
export function keepTransferDestination(entry: HistoryEntry) {
  if (entry.type === 'transfer') entry.entries = entry.entries.slice(0, -1)
}

/* one side of a transfer: the frame's new html, its creation, or — after
   null — its deletion */
function movedEntry(before: Frame | null, after: Frame | null): Entry {
  if (after)
    return before
      ? updateEntry(after.id, { html: before.html }, { html: after.html })!
      : { type: 'create', frameId: after.id, snapshot: snapshot(after) }
  return { type: 'delete', frameId: before!.id, snapshot: snapshot(before!) }
}

export function recordDrawingTransfer(
  destination: { before: Frame | null; after: Frame },
  source: { before: Frame; after: Frame | null },
  /** Undo the prerequisite restack last. */
  stack?: { before: StackWrite[]; after: StackWrite[] },
): HistoryEntry {
  const canvasId = source.before.canvasId
  const entries: Entry[] = [movedEntry(destination.before, destination.after), movedEntry(source.before, source.after)]
  if (stack?.after.length) entries.unshift({ type: 'stack', canvasId, before: stack.before, after: stack.after })
  const entry: Entry = { type: 'transfer', canvasId, entries }
  push(entry)
  return entry
}

/** Restore sources before removing the copies at the destination. */
export function recordLayersTransfer(
  destination: { before: Frame; after: Frame },
  sources: { before: Frame; after: Frame | null }[],
): HistoryEntry {
  const entry: Entry = {
    type: 'transfer',
    canvasId: destination.before.canvasId,
    entries: [
      movedEntry(destination.before, destination.after),
      ...sources.map((source) => movedEntry(source.before, source.after)),
    ],
  }
  push(entry)
  return entry
}

/** Drop only the conflicting source. The first entry belongs to the destination. */
export function dropTransferSource(entry: HistoryEntry, frameId: string) {
  if (entry.type !== 'transfer') return
  entry.entries = entry.entries.filter(
    (e, i) => i === 0 || !((e.type === 'update' || e.type === 'delete') && e.frameId === frameId),
  )
}

/** Undo in reverse order so a shape exists in its shell before losing its place in the group, or vice versa. */
export function recordShellRewrite(
  host: { before: Frame; after: Frame },
  created: Frame[],
  removed: Frame[],
): HistoryEntry {
  const pick = (f: Frame): Patch => ({
    html: f.html,
    name: f.name,
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    hidden: f.hidden,
  })
  const update = updateEntry(host.before.id, pick(host.before), pick(host.after))
  const entry: Entry = {
    type: 'transfer',
    canvasId: host.before.canvasId,
    guarded: true,
    entries: [
      ...created.map((f): Entry => ({ type: 'create', frameId: f.id, snapshot: snapshot(f), version: f.updatedAt })),
      ...(update ? [update] : []),
      ...removed.map((f): Entry => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) })),
    ],
  }
  push(entry)
  return entry
}

/** The frame as a step's own save left it: what a guarded step expects to
 *  find before undo or redo writes over it. */
export function noteSaved(entry: HistoryEntry, frame: Frame) {
  for (const e of entry.type === 'transfer' ? entry.entries : [entry]) {
    if ((e.type === 'update' || e.type === 'create') && e.frameId === frame.id) e.version = frame.updatedAt
  }
}

export function recordFrameAround(frame: Frame, removed: Frame[]): HistoryEntry {
  const entry: Entry = {
    type: 'transfer',
    canvasId: frame.canvasId,
    guarded: true,
    entries: [
      { type: 'create', frameId: frame.id, snapshot: snapshot(frame), version: frame.updatedAt },
      ...removed.map((f): Entry => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) })),
    ],
  }
  push(entry)
  return entry
}

/** Preserve a concurrently saved shell and keep it out of the host on redo. */
export function keepShell(entry: HistoryEntry, frameId: string, hostAfter: Patch) {
  if (entry.type !== 'transfer') return
  entry.entries = entry.entries.filter((e) => e.type !== 'delete' || e.frameId !== frameId)
  const update = entry.entries.find((e) => e.type === 'update')
  if (update?.type === 'update') update.after = { ...update.after, ...hostAfter }
  else {
    const created = entry.entries.find((e) => e.type === 'create')
    if (created?.type === 'create') created.snapshot = { ...created.snapshot, ...hostAfter }
  }
}

/** A page cannot be deleted until its frames are gone. */
export function recordPageCopy(
  canvasId: string,
  before: CanvasPageInfo[],
  after: CanvasPageInfo[],
  activeBefore: string | null,
  activeAfter: string | null,
  frames: WireFrame[],
) {
  if (samePages(before, after)) return
  push({
    type: 'group',
    ordered: true,
    entries: [
      {
        type: 'pages',
        canvasId,
        before: before.map((p) => ({ ...p })),
        after: after.map((p) => ({ ...p })),
        activeBefore,
        activeAfter,
      },
      ...frames.map((f): Entry => ({
        type: 'create',
        frameId: f.id,
        snapshot: snapshot(f),
        ...(f.html === undefined ? { unread: true } : {}),
      })),
    ],
  })
}

export function recordSectionCopy(section: Command<'sections'>, frames: Frame[], paste?: SectionPaste): Entry {
  const entry: Entry = {
    type: 'transfer',
    canvasId: section.canvasId,
    guarded: true,
    replacement: { cleanup: [], paste },
    entries: [
      ...frames.map((f): Entry => ({ type: 'create', frameId: f.id, snapshot: snapshot(f), version: f.updatedAt })),
      ...(section.changes.length ? [section] : []),
    ],
  }
  push(entry)
  return entry
}

/** Several frames created together (a multi-frame paste): one undo step. */
export function recordCreates(frames: Frame[], retryHtml?: ReadonlyMap<string, string>) {
  if (!frames.length) return
  const entries: Entry[] = frames.map((f) => ({
    type: 'create',
    frameId: f.id,
    snapshot: snapshot(f, retryHtml?.get(f.id)),
  }))
  const [first] = entries
  push(entries.length === 1 && first ? first : { type: 'group', entries })
}

/**
 * Restore originals before removing replacements. Keep unfinished steps for retry and never restore over a newer
 * edit.
 */
export function replaceFramesTracked(replacements: { target: Frame; created: Frame[] }[], leftovers: Frame[] = []) {
  const created = [...leftovers, ...replacements.flatMap((r) => r.created)]
  const removed = replacements.map((r) => r.target)
  const first = removed[0] ?? created[0]
  if (!first) return
  const entry: Entry & { type: 'transfer' } = {
    type: 'transfer',
    canvasId: first.canvasId,
    replacement: { cleanup: [] },
    entries: [
      ...created.map((f): Entry => ({ type: 'create', frameId: f.id, snapshot: snapshot(f) })),
      ...removed.map((f): Entry => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) })),
    ],
  }
  submitDeletes(entry, removed)
}

/** Reserve the command's position immediately. Undo waits for every answer,
 *  so it can only recreate originals that the server actually removed. */
function submitDeletes(entry: Extract<Entry, { type: 'group' | 'transfer' }>, frames: Frame[]) {
  const mutation = beginMutation(frames[0]?.canvasId)
  push(entry)
  for (const frame of frames) {
    const request = entry.type === 'transfer' ? api.deleteFrame(frame.id, frame.updatedAt) : api.deleteFrame(frame.id)
    mutation.submit(request, {
      rollback() {
        entry.entries = entry.entries.filter((e) => e.type !== 'delete' || e.frameId !== frame.id)
        if (!entry.entries.length) dropEntry(entry)
      },
      failure: { what: t('inspector.deleteFailed'), says: t('inspector.deleteFailed'), frameId: frame.id },
    })
  }
}

/** Delete a frame through the API, remembering enough to bring it back. */
export function deleteFrameTracked(frame: Frame) {
  deleteFramesTracked([frame])
}

/** Load missing HTML before recording snapshots or undo can restore blank frames. */
export function deleteFramesTracked(frames: Frame[]) {
  const session = editorSession()
  if (!frames.every((frame) => frameHtmlReady(useStore.getState(), frame.id))) {
    const ids = new Set(frames.map((frame) => frame.id))
    trackSave(
      loadFramePages([...ids])
        .then(() => {
          if (session.disposed) return
          const current = (useStore.getState().canvas?.frames ?? []).filter((frame) => ids.has(frame.id))
          if (current.length) deleteFramesTracked(current)
        })
        .catch(console.error),
    )
    return
  }
  const entries: Entry[] = frames.map((f) => ({ type: 'delete', frameId: f.id, snapshot: snapshot(f) }))
  if (entries.length) submitDeletes({ type: 'group', entries }, frames)
}

/* Recreated frames and frames moved between pages become the selection,
   so undo/redo displays the page where the affected designs now live. */
function selectionIds(e: Entry, direction: Direction): string[] {
  if (e.type === 'group' || e.type === 'transfer') return e.entries.flatMap((child) => selectionIds(child, direction))
  if (
    e.type === 'sections' ||
    e.type === 'pages' ||
    e.type === 'guide' ||
    e.type === 'page-background' ||
    e.type === 'stack'
  )
    return []
  if (e.type === 'update' && 'pageId' in (direction === 'redo' ? e.after : e.before)) return [e.frameId]
  return recreates(e, direction) ? [e.frameId] : []
}

/* The canvas a page change belongs to: a pages entry's own, or the one its
   ordered group leads with. */
function pagesCanvasId(e: Entry): string | undefined {
  if (e.type === 'pages') return e.canvasId
  const [first] = e.type === 'group' ? e.entries : []
  return first ? pagesCanvasId(first) : undefined
}

function recreations(e: Entry, direction: Direction): Recreation[] {
  if (e.type === 'transfer' && e.replacement) return []
  if (e.type === 'group' || e.type === 'transfer') return e.entries.flatMap((child) => recreations(child, direction))
  return recreates(e, direction) ? [{ entry: e, sourceId: e.frameId }] : []
}

const madeAgain = ({ entry, sourceId }: Recreation) => entry.frameId !== sourceId

/* The frames of the group that an earlier try made, as they are now. One whose page can't be read goes
   without its HTML, so it is not written over: the others are still pointed at it. */
async function cameBackEarlier(earlier: Recreation[]) {
  const session = editorSession()
  const live = () => {
    const state = useStore.getState()
    const frames = new Map(state.canvas?.frames.map((frame) => [frame.id, frame]))
    return earlier.flatMap(({ entry, sourceId }) => {
      const frame = frames.get(entry.frameId)
      return frame ? [{ sourceId, frame: { ...frame, html: frameHtmlReady(state, frame.id) ? frame.html : '' } }] : []
    })
  }
  try {
    await loadFramePages(live().map(({ frame }) => frame.id))
  } catch (error) {
    console.error('Reading the frames to link failed', error)
    const what = t('inspector.saveFailed')
    tellEditFailed(what, { error, canvasId: session.canvasId, says: what, shown: !session.disposed })
  }
  return live()
}

/** Point the links between frames made again at their new ids. */
async function relinkRecreations(pending: Recreation[]) {
  const session = editorSession()
  const earlier = [...new Set(pending.filter(madeAgain).flatMap(({ entry }) => entry.cameBack ?? []))]
  const copies = pending.flatMap(({ entry, sourceId }) =>
    madeAgain({ entry, sourceId }) && entry.version !== undefined
      ? [{ sourceId, frame: { id: entry.frameId, html: entry.snapshot.html, updatedAt: entry.version } }]
      : [],
  )
  if (earlier.length) copies.push(...(await cameBackEarlier(earlier)))
  if (session.disposed) return
  const { ids, saved, retryHtml } = await relinkCopies(copies)
  if (session.disposed) return
  relinkHistory(ids)
  for (const { entry } of [...pending, ...earlier]) {
    const frame = saved.get(entry.frameId)
    entry.snapshot.html = frame?.html ?? retryHtml.get(entry.frameId) ?? entry.snapshot.html
    if (frame) entry.version = frame.updatedAt
  }
  const made = pending.filter(madeAgain)
  for (const recreation of pending) {
    if (madeAgain(recreation)) delete recreation.entry.cameBack
    else recreation.entry.cameBack = [...(recreation.entry.cameBack ?? []), ...made]
  }
}

async function step(direction: Direction) {
  const session = editorSession()
  const { history } = session
  if (history.busy) return
  history.busy = true
  let entry: Entry | undefined
  let pending: Recreation[] = []
  try {
    await settleFrames()
    await settleSaves(session)
    if (session.disposed) return
    const from = direction === 'undo' ? history.undo : history.redo
    entry = from.pop()
    if (!entry) return
    /* what is typed in an open text is saved, and part of what is undone; a layer's name is not in the text */
    if (entry.type !== 'layer-name') endOpenTextEdit()
    pending = recreations(entry, direction)
    const applied = await apply(entry, direction)
    if (applied && !session.disposed && pending.length) await relinkRecreations(pending)
    if (applied && !session.disposed) {
      const to = direction === 'undo' ? history.redo : history.undo
      to.push(applied)
      const branch = applied.type === 'transfer' && applied.entries.find((child) => child.type === 'sections')
      if (branch && branch.reveal && branch.pageId === useStore.getState().activePageId) {
        const { before, after } = branch.reveal
        const undoing = direction === 'undo'
        if (useCamera.getState().viewport === (undoing ? after : before))
          useStore.getState().setViewport(undoing ? before : after)
      }
      if (direction === 'redo' && branch) {
        const sections = branch.changes.flatMap(({ after }) => (after ? [after] : []))
        useStore.getState().setActivePage(branch.pageId)
        useStore.getState().selectSections(sectionHierarchy(sections).roots.map((s) => s.id))
      } else {
        const ids = selectionIds(applied, direction)
        if (ids.length) useStore.getState().selectMany(ids)
      }
      posthog.capture(direction === 'undo' ? 'canvas_undo' : 'canvas_redo')
    }
  } catch (err) {
    const what = direction === 'undo' ? 'Couldn’t undo' : 'Couldn’t redo'
    const failed = { error: err, canvasId: session.canvasId }
    if (session.disposed) return noteEditFailed(what, failed)
    /* a page change that did not land, or a frame that was not made again, stays on its stack for another try */
    const retry =
      err instanceof PrerequisiteFailed
        ? err
        : entry?.type === 'pages'
          ? new PrerequisiteFailed(entry, null, err)
          : entry && recreates(entry, direction)
            ? recreateFailed(entry, null, err, entry.snapshot.canvasId)
            : null
    if (retry && (retry.canvasId ?? pagesCanvasId(retry.remaining)) === useStore.getState().canvas?.id) {
      if (retry.applied && entry?.type === 'group') await relinkRecreations(pending)
      if (session.disposed) return noteEditFailed(what, failed)
      const from = direction === 'undo' ? history.undo : history.redo
      from.push(retry.remaining)
      if (retry.applied) (direction === 'undo' ? history.redo : history.undo).push(retry.applied)
      tellEditFailed(what, { ...failed, says: retry.message })
    } else noteEditFailed(what, failed)
    /* the frame is gone or the canvas moved on — drop the entry */
    console.error(`${direction} failed`, err)
  } finally {
    history.busy = false
  }
}

export function undo() {
  return step('undo')
}

export function redo() {
  return step('redo')
}
